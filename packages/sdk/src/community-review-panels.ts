/**
 * Community Review Panels for Campaign Milestone Evidence (#343)
 *
 * Allows a bounded, accountable set of community reviewers to provide
 * structured advisory input before authorized milestone decisions.
 * Community feedback is strictly advisory and can never directly trigger
 * fund release.
 */

export const COMMUNITY_REVIEW_PANEL_SCHEMA_VERSION = "1.0.0" as const;

export type CommunityReviewErrorCode =
  | "INVALID_PANEL"
  | "PANEL_EXISTS"
  | "PANEL_NOT_FOUND"
  | "PANEL_CAPACITY_EXCEEDED"
  | "REVIEWER_NOT_ELIGIBLE"
  | "CONFLICT_DISCLOSURE_REQUIRED"
  | "REVIEWER_RECUSED"
  | "SUBMISSION_WINDOW_CLOSED"
  | "DUPLICATE_REVIEW"
  | "REVIEW_NOT_FOUND"
  | "INVALID_REVIEW"
  | "FUND_RELEASE_FORBIDDEN";

export class CommunityReviewError extends Error {
  public readonly code: CommunityReviewErrorCode;

  constructor(code: CommunityReviewErrorCode, message: string) {
    super(message);
    this.name = "CommunityReviewError";
    this.code = code;
  }
}

export type ReviewRecommendation =
  | "approve"
  | "request_changes"
  | "reject"
  | "abstain";

export type PanelAdvisoryOutcome =
  | "recommended_approve"
  | "recommended_changes"
  | "recommended_reject"
  | "no_quorum"
  | "tied";

export interface ReviewerConflictDisclosure {
  hasConflict: boolean;
  details?: string;
  disclosedAt: string;
}

export interface PanelReviewerMember {
  reviewerId: string;
  eligible: boolean;
  conflictDisclosure?: ReviewerConflictDisclosure;
}

export interface ReviewModerationAnnotation {
  moderatorId: string;
  action: "flagged" | "excluded_from_tally";
  reason: string;
  moderatedAt: string;
}

export interface ImmutableMilestoneReview {
  readonly reviewId: string;
  readonly panelId: string;
  readonly reviewerId: string;
  readonly recommendation: ReviewRecommendation;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly submittedAt: string;
  readonly moderationAnnotations: readonly ReviewModerationAnnotation[];
}

export interface CreateReviewPanelInput {
  panelId: string;
  campaignId: string;
  milestoneId: string;
  maxReviewers: number;
  quorumCount: number;
  submissionOpensAt: string;
  submissionClosesAt: string;
  reviewerIds: readonly string[];
}

export interface SubmitMilestoneReviewInput {
  reviewId: string;
  panelId: string;
  reviewerId: string;
  recommendation: ReviewRecommendation;
  rationale: string;
  evidenceRefs: readonly string[];
}

export interface ReviewPanelSummary {
  schemaVersion: typeof COMMUNITY_REVIEW_PANEL_SCHEMA_VERSION;
  panelId: string;
  campaignId: string;
  milestoneId: string;
  advisoryOnly: true;
  canTriggerFundRelease: false;
  quorumCount: number;
  activeParticipatingCount: number;
  quorumMet: boolean;
  counts: {
    approve: number;
    request_changes: number;
    reject: number;
    abstain: number;
    excludedByModeration: number;
  };
  advisoryOutcome: PanelAdvisoryOutcome;
}

interface InternalPanelState {
  panelId: string;
  campaignId: string;
  milestoneId: string;
  maxReviewers: number;
  quorumCount: number;
  submissionOpensAt: string;
  submissionClosesAt: string;
  members: Map<string, PanelReviewerMember>;
  reviews: Map<string, ImmutableMilestoneReview>;
}

export class CommunityReviewPanelManager {
  private readonly clock: () => Date;
  private readonly panels = new Map<string, InternalPanelState>();

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  public createPanel(input: CreateReviewPanelInput): void {
    if (!input.panelId.trim() || !input.campaignId.trim() || !input.milestoneId.trim()) {
      throw new CommunityReviewError(
        "INVALID_PANEL",
        "panelId, campaignId, and milestoneId must be non-empty",
      );
    }
    if (this.panels.has(input.panelId)) {
      throw new CommunityReviewError(
        "PANEL_EXISTS",
        `Panel '${input.panelId}' already exists`,
      );
    }
    if (!Number.isInteger(input.maxReviewers) || input.maxReviewers <= 0) {
      throw new CommunityReviewError(
        "INVALID_PANEL",
        "maxReviewers must be a positive integer",
      );
    }
    if (
      !Number.isInteger(input.quorumCount) ||
      input.quorumCount <= 0 ||
      input.quorumCount > input.maxReviewers
    ) {
      throw new CommunityReviewError(
        "INVALID_PANEL",
        "quorumCount must be between 1 and maxReviewers",
      );
    }
    if (Date.parse(input.submissionClosesAt) <= Date.parse(input.submissionOpensAt)) {
      throw new CommunityReviewError(
        "INVALID_PANEL",
        "submissionClosesAt must be after submissionOpensAt",
      );
    }

    const uniqueReviewers = Array.from(new Set(input.reviewerIds));
    if (uniqueReviewers.length > input.maxReviewers) {
      throw new CommunityReviewError(
        "PANEL_CAPACITY_EXCEEDED",
        `Assigned reviewers (${uniqueReviewers.length}) exceed maxReviewers (${input.maxReviewers})`,
      );
    }

    const members = new Map<string, PanelReviewerMember>();
    for (const reviewerId of uniqueReviewers) {
      if (!reviewerId.trim()) {
        throw new CommunityReviewError(
          "INVALID_PANEL",
          "reviewerId must be non-empty",
        );
      }
      members.set(reviewerId, { reviewerId, eligible: true });
    }

    this.panels.set(input.panelId, {
      panelId: input.panelId,
      campaignId: input.campaignId,
      milestoneId: input.milestoneId,
      maxReviewers: input.maxReviewers,
      quorumCount: input.quorumCount,
      submissionOpensAt: input.submissionOpensAt,
      submissionClosesAt: input.submissionClosesAt,
      members,
      reviews: new Map(),
    });
  }

  public recordConflictDisclosure(
    panelId: string,
    reviewerId: string,
    hasConflict: boolean,
    details?: string,
  ): PanelReviewerMember {
    const panel = this.requirePanel(panelId);
    const member = panel.members.get(reviewerId);
    if (!member || !member.eligible) {
      throw new CommunityReviewError(
        "REVIEWER_NOT_ELIGIBLE",
        `Reviewer '${reviewerId}' is not an eligible member of panel '${panelId}'`,
      );
    }
    if (hasConflict && (!details || !details.trim())) {
      throw new CommunityReviewError(
        "CONFLICT_DISCLOSURE_REQUIRED",
        "Conflict details are required when disclosing a conflict of interest",
      );
    }

    member.conflictDisclosure = {
      hasConflict,
      details,
      disclosedAt: this.clock().toISOString(),
    };
    return {
      ...member,
      conflictDisclosure: { ...member.conflictDisclosure },
    };
  }

  public submitReview(
    input: SubmitMilestoneReviewInput,
  ): ImmutableMilestoneReview {
    const panel = this.requirePanel(input.panelId);
    const member = panel.members.get(input.reviewerId);
    if (!member || !member.eligible) {
      throw new CommunityReviewError(
        "REVIEWER_NOT_ELIGIBLE",
        `Reviewer '${input.reviewerId}' is not eligible for panel '${input.panelId}'`,
      );
    }
    if (!member.conflictDisclosure) {
      throw new CommunityReviewError(
        "CONFLICT_DISCLOSURE_REQUIRED",
        `Reviewer '${input.reviewerId}' must submit a conflict disclosure before reviewing`,
      );
    }
    if (member.conflictDisclosure.hasConflict) {
      throw new CommunityReviewError(
        "REVIEWER_RECUSED",
        `Reviewer '${input.reviewerId}' is recused due to a disclosed conflict of interest`,
      );
    }

    const nowMs = this.clock().getTime();
    if (
      nowMs < Date.parse(panel.submissionOpensAt) ||
      nowMs >= Date.parse(panel.submissionClosesAt)
    ) {
      throw new CommunityReviewError(
        "SUBMISSION_WINDOW_CLOSED",
        `Submission window for panel '${input.panelId}' is closed`,
      );
    }

    for (const existing of panel.reviews.values()) {
      if (existing.reviewerId === input.reviewerId) {
        throw new CommunityReviewError(
          "DUPLICATE_REVIEW",
          `Reviewer '${input.reviewerId}' has already submitted an immutable review`,
        );
      }
    }

    if (!input.reviewId.trim() || !input.rationale.trim()) {
      throw new CommunityReviewError(
        "INVALID_REVIEW",
        "reviewId and rationale must be non-empty",
      );
    }

    const record: ImmutableMilestoneReview = Object.freeze({
      reviewId: input.reviewId,
      panelId: input.panelId,
      reviewerId: input.reviewerId,
      recommendation: input.recommendation,
      rationale: input.rationale,
      evidenceRefs: Object.freeze([...input.evidenceRefs]),
      submittedAt: new Date(nowMs).toISOString(),
      moderationAnnotations: Object.freeze([]),
    });

    panel.reviews.set(input.reviewId, record);
    return this.cloneReview(record);
  }

  /**
   * Appends a moderation annotation without mutating or deleting the original
   * immutable review content.
   */
  public moderateReview(
    panelId: string,
    reviewId: string,
    moderatorId: string,
    action: "flagged" | "excluded_from_tally",
    reason: string,
  ): ImmutableMilestoneReview {
    const panel = this.requirePanel(panelId);
    const existing = panel.reviews.get(reviewId);
    if (!existing) {
      throw new CommunityReviewError(
        "REVIEW_NOT_FOUND",
        `Review '${reviewId}' not found in panel '${panelId}'`,
      );
    }
    if (!moderatorId.trim() || !reason.trim()) {
      throw new CommunityReviewError(
        "INVALID_REVIEW",
        "moderatorId and reason must be non-empty",
      );
    }

    const annotation: ReviewModerationAnnotation = Object.freeze({
      moderatorId,
      action,
      reason,
      moderatedAt: this.clock().toISOString(),
    });

    const updated: ImmutableMilestoneReview = Object.freeze({
      ...existing,
      moderationAnnotations: Object.freeze([
        ...existing.moderationAnnotations,
        annotation,
      ]),
    });

    panel.reviews.set(reviewId, updated);
    return this.cloneReview(updated);
  }

  public getPanelSummary(panelId: string): ReviewPanelSummary {
    const panel = this.requirePanel(panelId);
    const counts = {
      approve: 0,
      request_changes: 0,
      reject: 0,
      abstain: 0,
      excludedByModeration: 0,
    };

    for (const review of panel.reviews.values()) {
      const isExcluded = review.moderationAnnotations.some(
        (m) => m.action === "excluded_from_tally",
      );
      if (isExcluded) {
        counts.excludedByModeration += 1;
        continue;
      }
      counts[review.recommendation] += 1;
    }

    const activeParticipatingCount =
      counts.approve + counts.request_changes + counts.reject + counts.abstain;
    const quorumMet = activeParticipatingCount >= panel.quorumCount;

    let advisoryOutcome: PanelAdvisoryOutcome;
    if (!quorumMet) {
      advisoryOutcome = "no_quorum";
    } else {
      const decisive = [
        { key: "recommended_approve" as const, count: counts.approve },
        { key: "recommended_changes" as const, count: counts.request_changes },
        { key: "recommended_reject" as const, count: counts.reject },
      ].sort((a, b) => b.count - a.count);

      if (decisive[0].count === 0 || decisive[0].count === decisive[1].count) {
        advisoryOutcome = "tied";
      } else {
        advisoryOutcome = decisive[0].key;
      }
    }

    return {
      schemaVersion: COMMUNITY_REVIEW_PANEL_SCHEMA_VERSION,
      panelId: panel.panelId,
      campaignId: panel.campaignId,
      milestoneId: panel.milestoneId,
      advisoryOnly: true,
      canTriggerFundRelease: false,
      quorumCount: panel.quorumCount,
      activeParticipatingCount,
      quorumMet,
      counts,
      advisoryOutcome,
    };
  }

  public listReviews(panelId: string): readonly ImmutableMilestoneReview[] {
    const panel = this.requirePanel(panelId);
    return Array.from(panel.reviews.values()).map((r) => this.cloneReview(r));
  }

  /**
   * Explicit invariant guard: community review panels can never directly
   * authorize or trigger milestone fund release.
   */
  public assertCannotTriggerFundRelease(panelId: string): never {
    this.requirePanel(panelId);
    throw new CommunityReviewError(
      "FUND_RELEASE_FORBIDDEN",
      `Community review panel '${panelId}' is advisory-only and cannot trigger fund release`,
    );
  }

  private requirePanel(panelId: string): InternalPanelState {
    const panel = this.panels.get(panelId);
    if (!panel) {
      throw new CommunityReviewError(
        "PANEL_NOT_FOUND",
        `Panel '${panelId}' not found`,
      );
    }
    return panel;
  }

  private cloneReview(r: ImmutableMilestoneReview): ImmutableMilestoneReview {
    return {
      ...r,
      evidenceRefs: [...r.evidenceRefs],
      moderationAnnotations: r.moderationAnnotations.map((m) => ({ ...m })),
    };
  }
}
