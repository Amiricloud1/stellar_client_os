import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_COMPARISON_SCHEMA_VERSION,
  compareCampaigns,
  type ComparableCampaignInput,
} from "../campaign-comparison.js";

describe("compareCampaigns (#368)", () => {
  const PERIOD = {
    start: "2025-01-01T00:00:00.000Z",
    end: "2025-12-31T23:59:59.000Z",
  };

  it("compares compatible metrics and applies explicit currency conversion", () => {
    const campaigns: ComparableCampaignInput[] = [
      {
        campaignId: "camp-a",
        title: "Campaign A",
        metrics: [
          {
            metricKey: "funding_raised",
            category: "financial",
            value: 10000,
            unit: "USD",
            reportingPeriod: PERIOD,
            methodologyId: "ledger-sum",
            methodologyVersion: "1.0.0",
            verificationState: "verified",
          },
          {
            metricKey: "carbon_sequestered",
            category: "ecological",
            value: 120,
            unit: "tCO2e",
            reportingPeriod: PERIOD,
            methodologyId: "ipcc-tier2",
            methodologyVersion: "2.0.0",
            verificationState: "verified",
          },
        ],
      },
      {
        campaignId: "camp-b",
        title: "Campaign B",
        metrics: [
          {
            metricKey: "funding_raised",
            category: "financial",
            value: 10000,
            unit: "EUR",
            reportingPeriod: PERIOD,
            methodologyId: "ledger-sum",
            methodologyVersion: "1.0.0",
            verificationState: "verified",
          },
          {
            metricKey: "carbon_sequestered",
            category: "ecological",
            value: 150,
            unit: "tCO2e",
            reportingPeriod: PERIOD,
            methodologyId: "ipcc-tier2",
            methodologyVersion: "2.0.0",
            verificationState: "verified",
          },
        ],
      },
    ];

    const report = compareCampaigns(campaigns, {
      targetCurrency: "USD",
      fxRates: [
        {
          from: "EUR",
          to: "USD",
          rate: 1.1,
          asOf: "2026-01-01T00:00:00.000Z",
          source: "ecb-reference",
        },
      ],
    });

    expect(report.schemaVersion).toBe(CAMPAIGN_COMPARISON_SCHEMA_VERSION);
    const fundingRow = report.rows.find((r) => r.metricKey === "funding_raised")!;
    expect(fundingRow.comparable).toBe(true);
    expect(fundingRow.summary?.unit).toBe("USD");
    expect(fundingRow.summary?.max).toBe(11000);
    expect(fundingRow.summary?.leaderCampaignId).toBe("camp-b");
    expect(fundingRow.cells[1].conversionApplied?.source).toBe("ecb-reference");

    const carbonRow = report.rows.find(
      (r) => r.metricKey === "carbon_sequestered",
    )!;
    expect(carbonRow.comparable).toBe(true);
    expect(carbonRow.summary?.spread).toBe(30);
  });

  it("suppresses comparisons for mixed units, missing values, methodology mismatch, and disputed data", () => {
    const campaigns: ComparableCampaignInput[] = [
      {
        campaignId: "camp-a",
        title: "Campaign A",
        metrics: [
          {
            metricKey: "carbon_sequestered",
            category: "ecological",
            value: 100,
            unit: "tCO2e",
            reportingPeriod: PERIOD,
            methodologyId: "ipcc",
            methodologyVersion: "1.0.0",
            verificationState: "verified",
          },
          {
            metricKey: "trees_planted",
            category: "ecological",
            value: 5000,
            unit: "trees",
            reportingPeriod: PERIOD,
            methodologyId: "field-count",
            methodologyVersion: "1.0.0",
            verificationState: "disputed",
            disputeReason: "Satellite imagery discrepancy",
          },
          {
            metricKey: "habitat_restored",
            category: "ecological",
            value: 25,
            unit: "hectares",
            reportingPeriod: PERIOD,
            methodologyId: "gis-polygon",
            methodologyVersion: "1.0.0",
            verificationState: "verified",
          },
        ],
      },
      {
        campaignId: "camp-b",
        title: "Campaign B",
        metrics: [
          {
            metricKey: "carbon_sequestered",
            category: "ecological",
            value: 100000,
            unit: "kgCO2e",
            reportingPeriod: PERIOD,
            methodologyId: "ipcc",
            methodologyVersion: "2.0.0",
            verificationState: "verified",
          },
          {
            metricKey: "trees_planted",
            category: "ecological",
            value: 4500,
            unit: "trees",
            reportingPeriod: PERIOD,
            methodologyId: "field-count",
            methodologyVersion: "1.0.0",
            verificationState: "verified",
          },
          // habitat_restored intentionally missing
        ],
      },
    ];

    const report = compareCampaigns(campaigns);

    const carbonRow = report.rows.find(
      (r) => r.metricKey === "carbon_sequestered",
    )!;
    expect(carbonRow.comparable).toBe(false);
    expect(carbonRow.summary).toBeNull();
    expect(carbonRow.suppressionReasons).toContain("UNIT_MISMATCH");
    expect(carbonRow.suppressionReasons).toContain("METHODOLOGY_MISMATCH");

    const treesRow = report.rows.find((r) => r.metricKey === "trees_planted")!;
    expect(treesRow.comparable).toBe(false);
    expect(treesRow.summary).toBeNull();
    expect(treesRow.suppressionReasons).toContain("DISPUTED_DATA");

    const habitatRow = report.rows.find(
      (r) => r.metricKey === "habitat_restored",
    )!;
    expect(habitatRow.comparable).toBe(false);
    expect(habitatRow.summary).toBeNull();
    expect(habitatRow.suppressionReasons).toContain("MISSING_VALUE");
  });
});
