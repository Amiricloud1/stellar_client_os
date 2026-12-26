import { describe, expect, it } from "vitest";
import {
  CommunityReviewPanelManager,
  CommunityReviewError,
  COMMUNITY_REVIEW_PANEL_SCHEMA_VERSION,
} from "../community-review-panels.js";

describe("CommunityReviewPanelManager (#343)", () => {
  it("enforces conflict disclosure, quorum, abstention, immutability, moderation, and advisory-only fund-release guard", () => {
    let nowMs = Date.parse("2026-07-01T10:00:00.000Z");
    const manager = new CommunityReviewPanelManager(() => new Date(nowMs));

    manager.createPanel({
      panelId: "panel-1",
      campaignId: "camp-1",
      milestoneId: "ms-1",
      maxReviewers: 5,
      quorumCount: 3,
      submissionOpensAt: "2026-07-01T09:00:00.000Z",
      submissionClosesAt: "2026-07-02T09:00:00.000Z",
      reviewerIds: ["rev-1", "rev-2", "rev-3", "rev-4"],
    });

    // Submitting without conflict disclosure is rejected
    expect(() =>
      manager.submitReview({
        reviewId: "r-0",
        panelId: "panel-1",
        reviewerId: "rev-1",
        recommendation: "approve",
        rationale: "Looks good",
        evidenceRefs: ["ev-1"],
      }),
    ).toThrowError(/conflict disclosure/i);

    // rev-4 discloses a conflict and is recused
    manager.recordConflictDisclosure(
      "panel-1",
      "rev-4",
      true,
      "Employed by campaign partner",
    );
    expect(() =>
      manager.submitReview({
        reviewId: "r-recused",
        panelId: "panel-1",
        reviewerId: "rev-4",
        recommendation: "approve",
        rationale: "Biased approval",
        evidenceRefs: ["ev-1"],
      }),
    ).toThrowError(/recused/i);

    // rev-1, rev-2, rev-3 disclose no conflict and submit
    manager.recordConflictDisclosure("panel-1", "rev-1", false);
    manager.recordConflictDisclosure("panel-1", "rev-2", false);
    manager.recordConflictDisclosure("panel-1", "rev-3", false);

    manager.submitReview({
      reviewId: "r-1",
      panelId: "panel-1",
      reviewerId: "rev-1",
      recommendation: "approve",
      rationale: "Satellite imagery matches milestone targets",
      evidenceRefs: ["ev-1"],
    });
    manager.submitReview({
      reviewId: "r-2",
      panelId: "panel-1",
      reviewerId: "rev-2",
      recommendation: "abstain",
      rationale: "Insufficient local context to judge",
      evidenceRefs: [],
    });

    // Only 2 of 3 quorum met so far
    const beforeQuorum = manager.getPanelSummary("panel-1");
    expect(beforeQuorum.quorumMet).toBe(false);
    expect(beforeQuorum.advisoryOutcome).toBe("no_quorum");
    expect(beforeQuorum.advisoryOnly).toBe(true);
    expect(beforeQuorum.canTriggerFundRelease).toBe(false);

    // 3rd review meets quorum (approve=2, abstain=1)
    manager.submitReview({
      reviewId: "r-3",
      panelId: "panel-1",
      reviewerId: "rev-3",
      recommendation: "approve",
      rationale: "Field photos verified",
      evidenceRefs: ["ev-2"],
    });

    const summary = manager.getPanelSummary("panel-1");
    expect(summary.schemaVersion).toBe(COMMUNITY_REVIEW_PANEL_SCHEMA_VERSION);
    expect(summary.quorumMet).toBe(true);
    expect(summary.advisoryOutcome).toBe("recommended_approve");
    expect(summary.counts.abstain).toBe(1);

    // Moderation excludes r-3 from tally without deleting original immutable record
    const moderated = manager.moderateReview(
      "panel-1",
      "r-3",
      "mod-1",
      "excluded_from_tally",
      "Undisclosed conflict discovered post-submission",
    );
    expect(moderated.rationale).toBe("Field photos verified");
    expect(moderated.moderationAnnotations).toHaveLength(1);

    const afterModeration = manager.getPanelSummary("panel-1");
    expect(afterModeration.counts.excludedByModeration).toBe(1);
    expect(afterModeration.quorumMet).toBe(false);
    expect(afterModeration.advisoryOutcome).toBe("no_quorum");

    // Community panel can never directly trigger fund release
    expect(() => manager.assertCannotTriggerFundRelease("panel-1")).toThrowError(
      CommunityReviewError,
    );

    // Closing window prevents late submissions
    nowMs = Date.parse("2026-07-02T10:00:00.000Z");
    expect(() =>
      manager.submitReview({
        reviewId: "r-late",
        panelId: "panel-1",
        reviewerId: "rev-1",
        recommendation: "reject",
        rationale: "Late",
        evidenceRefs: [],
      }),
    ).toThrowError(/window.*closed/i);
  });
});
