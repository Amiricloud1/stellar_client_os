/**
 * Reusable Campaign Application and Due-Diligence Workflow (Issue #337).
 *
 * Separates application review from public campaign publication so eligibility
 * decisions are consistent, evidence-backed, and traceable. Pending, rejected,
 * and appealed applications are strictly gated from appearing as active
 * fundraise campaigns in both API and UI projections.
 */

export const CAMPAIGN_APPLICATION_SCHEMA_VERSION = "1.0.0";

export type ApplicationStatus =
  | "submitted"
  | "in_review"
  | "approved"
  | "rejected"
  | "appealed"
  | "published";

export type CampaignApplicationErrorCode =
  | "TEMPLATE_NOT_FOUND"
  | "TEMPLATE_ALREADY_EXISTS"
  | "APPLICATION_NOT_FOUND"
  | "APPLICATION_ALREADY_EXISTS"
  | "INVALID_TRANSITION"
  | "MISSING_REQUIREMENTS"
  | "UNAUTHORIZED_REVIEWER"
  | "REVIEWER_CONFLICT"
  | "APPLICATION_NOT_APPROVED"
  | "INVALID_INPUT";

export class CampaignApplicationError extends Error {
  readonly code: CampaignApplicationErrorCode;

  constructor(code: CampaignApplicationErrorCode, message: string) {
    super(message);
    this.name = "CampaignApplicationError";
    this.code = code;
  }
}

export interface ApplicationRequirement {
  requirementId: string;
  label: string;
  required: boolean;
  evidenceKind: string;
}

export interface ApplicationTemplate {
  templateId: string;
  name: string;
  requirements: ApplicationRequirement[];
  createdAt: string;
}

export interface EvidenceReference {
  evidenceId: string;
  requirementId: string;
  uri: string;
  sha256: string;
  submittedAt: string;
}

export interface ReviewDecisionRecord {
  decisionId: string;
  reviewerWallet: string;
  outcome: "approved" | "rejected";
  rationale: string;
  isAppealResolution: boolean;
  decidedAt: string;
}

export interface AppealRecord {
  appealId: string;
  submittedBy: string;
  reason: string;
  submittedAt: string;
}

export interface CampaignApplication {
  schemaVersion: string;
  applicationId: string;
  templateId: string;
  applicantWallet: string;
  title: string;
  summary: string;
  targetAmount: bigint;
  status: ApplicationStatus;
  assignedReviewers: string[];
  evidence: EvidenceReference[];
  decisions: ReviewDecisionRecord[];
  appeals: AppealRecord[];
  createdAt: string;
  updatedAt: string;
  publishedCampaignId?: string;
  publishedAt?: string;
}

export interface ActiveFundraiseCampaignCard {
  campaignId: string;
  applicationId: string;
  title: string;
  summary: string;
  targetAmount: bigint;
  applicantWallet: string;
  publishedAt: string;
}

export interface CreateTemplateInput {
  templateId: string;
  name: string;
  requirements: ApplicationRequirement[];
}

export interface SubmitApplicationInput {
  applicationId: string;
  templateId: string;
  applicantWallet: string;
  title: string;
  summary: string;
  targetAmount: bigint;
  evidence: Array<{
    evidenceId: string;
    requirementId: string;
    uri: string;
    sha256: string;
  }>;
}

export interface RecordDecisionInput {
  applicationId: string;
  reviewerWallet: string;
  outcome: "approved" | "rejected";
  rationale: string;
}

export interface SubmitAppealInput {
  applicationId: string;
  applicantWallet: string;
  reason: string;
  additionalEvidence?: Array<{
    evidenceId: string;
    requirementId: string;
    uri: string;
    sha256: string;
  }>;
}

function assertNonEmpty(value: string, field: string): void {
  if (!value || value.trim().length === 0) {
    throw new CampaignApplicationError("INVALID_INPUT", `${field} must be non-empty`);
  }
}

/**
 * Pure UI selector that projects only published applications into public
 * fundraise campaign cards. Pending, rejected, appealed, and un-published
 * approved applications are never exposed.
 */
export function selectPublicCampaignCards(
  applications: readonly CampaignApplication[],
): ActiveFundraiseCampaignCard[] {
  return applications
    .filter(
      (app): app is CampaignApplication & { publishedCampaignId: string; publishedAt: string } =>
        app.status === "published" &&
        typeof app.publishedCampaignId === "string" &&
        typeof app.publishedAt === "string",
    )
    .map((app) => ({
      campaignId: app.publishedCampaignId,
      applicationId: app.applicationId,
      title: app.title,
      summary: app.summary,
      targetAmount: app.targetAmount,
      applicantWallet: app.applicantWallet,
      publishedAt: app.publishedAt,
    }));
}

export class CampaignApplicationWorkflow {
  private readonly clock: () => Date;
  private readonly templates = new Map<string, ApplicationTemplate>();
  private readonly applications = new Map<string, CampaignApplication>();
  private idCounter = 0;

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  private nextId(prefix: string): string {
    this.idCounter += 1;
    return `${prefix}-${this.idCounter}`;
  }

  private getAppOrThrow(applicationId: string): CampaignApplication {
    const app = this.applications.get(applicationId);
    if (!app) {
      throw new CampaignApplicationError(
        "APPLICATION_NOT_FOUND",
        `Application "${applicationId}" not found`,
      );
    }
    return app;
  }

  private cloneApp(app: CampaignApplication): CampaignApplication {
    return {
      ...app,
      assignedReviewers: [...app.assignedReviewers],
      evidence: app.evidence.map((e) => ({ ...e })),
      decisions: app.decisions.map((d) => ({ ...d })),
      appeals: app.appeals.map((a) => ({ ...a })),
    };
  }

  createTemplate(input: CreateTemplateInput): ApplicationTemplate {
    assertNonEmpty(input.templateId, "templateId");
    assertNonEmpty(input.name, "name");
    if (this.templates.has(input.templateId)) {
      throw new CampaignApplicationError(
        "TEMPLATE_ALREADY_EXISTS",
        `Template "${input.templateId}" already exists`,
      );
    }
    if (input.requirements.length === 0) {
      throw new CampaignApplicationError(
        "INVALID_INPUT",
        "Template must define at least one requirement",
      );
    }

    const template: ApplicationTemplate = {
      templateId: input.templateId,
      name: input.name,
      requirements: input.requirements.map((r) => ({ ...r })),
      createdAt: this.clock().toISOString(),
    };
    this.templates.set(input.templateId, template);
    return { ...template, requirements: template.requirements.map((r) => ({ ...r })) };
  }

  submitApplication(input: SubmitApplicationInput): CampaignApplication {
    assertNonEmpty(input.applicationId, "applicationId");
    assertNonEmpty(input.applicantWallet, "applicantWallet");
    assertNonEmpty(input.title, "title");
    assertNonEmpty(input.summary, "summary");
    if (input.targetAmount <= 0n) {
      throw new CampaignApplicationError(
        "INVALID_INPUT",
        "targetAmount must be positive",
      );
    }
    if (this.applications.has(input.applicationId)) {
      throw new CampaignApplicationError(
        "APPLICATION_ALREADY_EXISTS",
        `Application "${input.applicationId}" already exists`,
      );
    }
    if (!this.templates.has(input.templateId)) {
      throw new CampaignApplicationError(
        "TEMPLATE_NOT_FOUND",
        `Template "${input.templateId}" not found`,
      );
    }

    const nowIso = this.clock().toISOString();
    const app: CampaignApplication = {
      schemaVersion: CAMPAIGN_APPLICATION_SCHEMA_VERSION,
      applicationId: input.applicationId,
      templateId: input.templateId,
      applicantWallet: input.applicantWallet,
      title: input.title,
      summary: input.summary,
      targetAmount: input.targetAmount,
      status: "submitted",
      assignedReviewers: [],
      evidence: input.evidence.map((e) => ({
        ...e,
        submittedAt: nowIso,
      })),
      decisions: [],
      appeals: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.applications.set(input.applicationId, app);
    return this.cloneApp(app);
  }

  assignReviewer(applicationId: string, reviewerWallet: string): CampaignApplication {
    assertNonEmpty(reviewerWallet, "reviewerWallet");
    const app = this.getAppOrThrow(applicationId);

    if (reviewerWallet === app.applicantWallet) {
      throw new CampaignApplicationError(
        "REVIEWER_CONFLICT",
        "Applicant cannot be assigned as a reviewer for their own application",
      );
    }
    if (app.status !== "submitted" && app.status !== "in_review" && app.status !== "appealed") {
      throw new CampaignApplicationError(
        "INVALID_TRANSITION",
        `Cannot assign reviewer while application is "${app.status}"`,
      );
    }

    if (!app.assignedReviewers.includes(reviewerWallet)) {
      app.assignedReviewers.push(reviewerWallet);
    }
    if (app.status === "submitted") {
      app.status = "in_review";
    }
    app.updatedAt = this.clock().toISOString();
    return this.cloneApp(app);
  }

  recordDecision(input: RecordDecisionInput): CampaignApplication {
    assertNonEmpty(input.reviewerWallet, "reviewerWallet");
    assertNonEmpty(input.rationale, "rationale");

    const app = this.getAppOrThrow(input.applicationId);
    if (app.status !== "in_review" && app.status !== "appealed") {
      throw new CampaignApplicationError(
        "INVALID_TRANSITION",
        `Cannot record decision while application is "${app.status}"`,
      );
    }
    if (!app.assignedReviewers.includes(input.reviewerWallet)) {
      throw new CampaignApplicationError(
        "UNAUTHORIZED_REVIEWER",
        `Wallet "${input.reviewerWallet}" is not an assigned reviewer`,
      );
    }

    if (input.outcome === "approved") {
      const template = this.templates.get(app.templateId)!;
      const providedReqIds = new Set(app.evidence.map((e) => e.requirementId));
      const missing = template.requirements
        .filter((r) => r.required && !providedReqIds.has(r.requirementId))
        .map((r) => r.requirementId);
      if (missing.length > 0) {
        throw new CampaignApplicationError(
          "MISSING_REQUIREMENTS",
          `Cannot approve application; missing required evidence for: ${missing.join(", ")}`,
        );
      }
    }

    const nowIso = this.clock().toISOString();
    app.decisions.push({
      decisionId: this.nextId("dec"),
      reviewerWallet: input.reviewerWallet,
      outcome: input.outcome,
      rationale: input.rationale,
      isAppealResolution: app.status === "appealed",
      decidedAt: nowIso,
    });
    app.status = input.outcome;
    app.updatedAt = nowIso;

    return this.cloneApp(app);
  }

  submitAppeal(input: SubmitAppealInput): CampaignApplication {
    assertNonEmpty(input.applicantWallet, "applicantWallet");
    assertNonEmpty(input.reason, "reason");

    const app = this.getAppOrThrow(input.applicationId);
    if (app.applicantWallet !== input.applicantWallet) {
      throw new CampaignApplicationError(
        "UNAUTHORIZED_REVIEWER",
        "Only the original applicant may submit an appeal",
      );
    }
    if (app.status !== "rejected") {
      throw new CampaignApplicationError(
        "INVALID_TRANSITION",
        `Only rejected applications can be appealed (current status: "${app.status}")`,
      );
    }

    const nowIso = this.clock().toISOString();
    if (input.additionalEvidence) {
      for (const item of input.additionalEvidence) {
        app.evidence.push({ ...item, submittedAt: nowIso });
      }
    }
    app.appeals.push({
      appealId: this.nextId("appeal"),
      submittedBy: input.applicantWallet,
      reason: input.reason,
      submittedAt: nowIso,
    });
    app.status = "appealed";
    app.updatedAt = nowIso;
    return this.cloneApp(app);
  }

  /**
   * API publication gate: only approved applications can be published as active
   * fundraise campaigns.
   */
  publishCampaign(applicationId: string, campaignId: string): CampaignApplication {
    assertNonEmpty(campaignId, "campaignId");
    const app = this.getAppOrThrow(applicationId);
    if (app.status !== "approved") {
      throw new CampaignApplicationError(
        "APPLICATION_NOT_APPROVED",
        `Application "${applicationId}" cannot be published from status "${app.status}"`,
      );
    }
    const nowIso = this.clock().toISOString();
    app.status = "published";
    app.publishedCampaignId = campaignId;
    app.publishedAt = nowIso;
    app.updatedAt = nowIso;
    return this.cloneApp(app);
  }

  getApplication(applicationId: string): CampaignApplication {
    return this.cloneApp(this.getAppOrThrow(applicationId));
  }

  listAllApplications(): CampaignApplication[] {
    return Array.from(this.applications.values()).map((a) => this.cloneApp(a));
  }

  /**
   * API query for active fundraise campaigns; strictly excludes pending,
   * rejected, appealed, and un-published applications.
   */
  listActiveFundraiseCampaigns(): ActiveFundraiseCampaignCard[] {
    return selectPublicCampaignCards(this.listAllApplications());
  }
}
