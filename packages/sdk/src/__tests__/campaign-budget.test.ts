import { describe, expect, it } from "vitest";
import {
  CampaignBudgetManager,
  CampaignBudgetError,
  allocateProRata,
  CAMPAIGN_BUDGET_SCHEMA_VERSION,
} from "../campaign-budget.js";

describe("CampaignBudgetManager (#339)", () => {
  it("tracks planned, committed, released, and evidenced amounts separately", () => {
    const manager = new CampaignBudgetManager(
      () => new Date("2026-01-01T00:00:00.000Z"),
    );

    const plan = manager.createBudgetPlan({
      planId: "plan-1",
      campaignId: "camp-1",
      currency: "USDC",
      unit: "stroops",
      source: "sponsor_approved",
      approval: {
        status: "approved",
        approvedBy: "GSPONSOR",
        approvedAt: "2026-01-01T00:00:00.000Z",
      },
      categories: [
        { categoryId: "seedlings", name: "Seedlings", plannedAmount: 1000n },
        { categoryId: "labor", name: "Field Labor", plannedAmount: 500n },
      ],
      milestoneAllocations: [
        { milestoneId: "m1", categoryId: "seedlings", plannedAmount: 600n },
        { milestoneId: "m2", categoryId: "seedlings", plannedAmount: 400n },
        { milestoneId: "m1", categoryId: "labor", plannedAmount: 500n },
      ],
    });

    expect(plan.schemaVersion).toBe(CAMPAIGN_BUDGET_SCHEMA_VERSION);
    expect(plan.version).toBe(1);

    manager.recordCommitment("plan-1", "m1", "seedlings", 550n);
    manager.recordRelease("plan-1", "m1", "seedlings", 500n);
    manager.recordEvidence("plan-1", "m1", "seedlings", 450n, "ipfs://receipt-1");

    const report = manager.getVarianceReport("plan-1");
    expect(report.totals.planned).toBe(1500n);
    expect(report.totals.committed).toBe(550n);
    expect(report.totals.released).toBe(500n);
    expect(report.totals.evidenced).toBe(450n);
    expect(report.totals.plannedVsCommittedVariance).toBe(950n);
    expect(report.totals.plannedVsReleasedVariance).toBe(1000n);
    expect(report.totals.releasedVsEvidencedVariance).toBe(50n);
    expect(report.totals.releaseUtilizationBps).toBe(3333);
  });

  it("preserves full revision history and carries forward actuals on revision", () => {
    const manager = new CampaignBudgetManager(
      () => new Date("2026-01-01T00:00:00.000Z"),
    );

    manager.createBudgetPlan({
      planId: "plan-2",
      campaignId: "camp-2",
      currency: "USDC",
      unit: "cents",
      source: "creator_estimate",
      approval: { status: "draft" },
      categories: [
        { categoryId: "ops", name: "Operations", plannedAmount: 1000n },
      ],
      milestoneAllocations: [
        { milestoneId: "m1", categoryId: "ops", plannedAmount: 1000n },
      ],
    });

    manager.recordRelease("plan-2", "m1", "ops", 200n);

    const revised = manager.reviseBudgetPlan({
      planId: "plan-2",
      revisedBy: "GCREATOR",
      reason: "Adjusted nursery quotes",
      source: "audited_revision",
      approval: { status: "approved", approvedBy: "GAUDITOR" },
      categories: [
        { categoryId: "ops", name: "Operations", plannedAmount: 1200n },
      ],
      milestoneAllocations: [
        { milestoneId: "m1", categoryId: "ops", plannedAmount: 1200n },
      ],
    });

    expect(revised.version).toBe(2);
    expect(revised.revisionHistory).toHaveLength(1);
    expect(revised.revisionHistory[0]?.categories[0]?.plannedAmount).toBe(1000n);
    expect(revised.milestoneAllocations[0]?.releasedAmount).toBe(200n);
  });

  it("enforces evidence <= released and exact largest-remainder pro-rata rounding", () => {
    const manager = new CampaignBudgetManager();
    manager.createBudgetPlan({
      planId: "plan-3",
      campaignId: "camp-3",
      currency: "USDC",
      unit: "cents",
      source: "creator_estimate",
      approval: { status: "draft" },
      categories: [{ categoryId: "c1", name: "Cat 1", plannedAmount: 100n }],
      milestoneAllocations: [
        { milestoneId: "m1", categoryId: "c1", plannedAmount: 100n },
      ],
    });

    expect(() =>
      manager.recordEvidence("plan-3", "m1", "c1", 10n, "ref-1"),
    ).toThrow(CampaignBudgetError);

    const shares = allocateProRata(100n, [1n, 1n, 1n]);
    expect(shares).toEqual([34n, 33n, 33n]);
    expect(shares.reduce((a, b) => a + b, 0n)).toBe(100n);
  });
});
