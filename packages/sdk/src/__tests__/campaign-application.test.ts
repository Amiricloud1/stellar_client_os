import { describe, expect, it } from "vitest";
import {
  CampaignApplicationWorkflow,
  CampaignApplicationError,
  selectPublicCampaignCards,
  CAMPAIGN_APPLICATION_SCHEMA_VERSION,
} from "../campaign-application.js";

describe("CampaignApplicationWorkflow (#337)", () => {
  const APPLICANT = "GAPPLICANT1";
  const REVIEWER = "GREVIEWER1";
  const OUTSIDER = "GOUTSIDER1";

  function createWorkflowWithTemplate() {
    const wf = new CampaignApplicationWorkflow(
      () => new Date("2026-02-01T00:00:00.000Z"),
    );
    wf.createTemplate({
      templateId: "tpl-reforest",
      name: "Reforestation Due Diligence",
      requirements: [
        {
          requirementId: "land_title",
          label: "Land Tenure Proof",
          required: true,
          evidenceKind: "document",
        },
        {
          requirementId: "budget_sheet",
          label: "Itemized Budget",
          required: true,
          evidenceKind: "spreadsheet",
        },
        {
          requirementId: "community_letter",
          label: "Community Support Letter",
          required: false,
          evidenceKind: "document",
        },
      ],
    });
    return wf;
  }

  it("blocks pending, rejected, and appealed applications from API and UI active campaign listings", () => {
    const wf = createWorkflowWithTemplate();

    const app1 = wf.submitApplication({
      applicationId: "app-1",
      templateId: "tpl-reforest",
      applicantWallet: APPLICANT,
      title: "Mangrove Belt",
      summary: "Restore 50ha of coastal mangroves",
      targetAmount: 100_000n,
      evidence: [
        {
          evidenceId: "ev-1",
          requirementId: "land_title",
          uri: "ipfs://land-1",
          sha256: "a".repeat(64),
        },
      ],
    });
    expect(app1.schemaVersion).toBe(CAMPAIGN_APPLICATION_SCHEMA_VERSION);

    // Pending (submitted) cannot be published or shown in API/UI listings.
    expect(() => wf.publishCampaign("app-1", "camp-1")).toThrow(CampaignApplicationError);
    expect(wf.listActiveFundraiseCampaigns()).toHaveLength(0);
    expect(selectPublicCampaignCards(wf.listAllApplications())).toHaveLength(0);

    // Assign reviewer; cannot approve while required budget_sheet evidence is missing.
    wf.assignReviewer("app-1", REVIEWER);
    expect(() =>
      wf.recordDecision({
        applicationId: "app-1",
        reviewerWallet: REVIEWER,
        outcome: "approved",
        rationale: "Looks good",
      }),
    ).toThrow(/missing required evidence/i);

    // Reject with rationale.
    const rejected = wf.recordDecision({
      applicationId: "app-1",
      reviewerWallet: REVIEWER,
      outcome: "rejected",
      rationale: "Missing itemized budget sheet",
    });
    expect(rejected.status).toBe("rejected");
    expect(() => wf.publishCampaign("app-1", "camp-1")).toThrow(CampaignApplicationError);
    expect(wf.listActiveFundraiseCampaigns()).toHaveLength(0);

    // Appeal with missing evidence attached.
    const appealed = wf.submitAppeal({
      applicationId: "app-1",
      applicantWallet: APPLICANT,
      reason: "Attached itemized budget sheet",
      additionalEvidence: [
        {
          evidenceId: "ev-2",
          requirementId: "budget_sheet",
          uri: "ipfs://budget-1",
          sha256: "b".repeat(64),
        },
      ],
    });
    expect(appealed.status).toBe("appealed");
    expect(wf.listActiveFundraiseCampaigns()).toHaveLength(0);
    expect(selectPublicCampaignCards(wf.listAllApplications())).toHaveLength(0);

    // Approve on appeal, then publish.
    const approved = wf.recordDecision({
      applicationId: "app-1",
      reviewerWallet: REVIEWER,
      outcome: "approved",
      rationale: "Budget verified on appeal",
    });
    expect(approved.status).toBe("approved");
    expect(approved.decisions[1].isAppealResolution).toBe(true);

    // Approved but not yet published still excluded from active listings.
    expect(wf.listActiveFundraiseCampaigns()).toHaveLength(0);

    const published = wf.publishCampaign("app-1", "camp-1");
    expect(published.status).toBe("published");

    const apiCampaigns = wf.listActiveFundraiseCampaigns();
    const uiCards = selectPublicCampaignCards(wf.listAllApplications());
    expect(apiCampaigns).toHaveLength(1);
    expect(uiCards).toHaveLength(1);
    expect(uiCards[0].campaignId).toBe("camp-1");
  });

  it("rejects self-review and unassigned reviewers", () => {
    const wf = createWorkflowWithTemplate();
    wf.submitApplication({
      applicationId: "app-2",
      templateId: "tpl-reforest",
      applicantWallet: APPLICANT,
      title: "Highland Pines",
      summary: "Plant native pines",
      targetAmount: 50_000n,
      evidence: [],
    });

    expect(() => wf.assignReviewer("app-2", APPLICANT)).toThrow(/cannot be assigned/i);

    wf.assignReviewer("app-2", REVIEWER);
    expect(() =>
      wf.recordDecision({
        applicationId: "app-2",
        reviewerWallet: OUTSIDER,
        outcome: "rejected",
        rationale: "Unauthorized",
      }),
    ).toThrow(/not an assigned reviewer/i);
  });
});
