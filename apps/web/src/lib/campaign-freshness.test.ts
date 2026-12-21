import { describe, expect, it } from "vitest";
import {
  buildCampaignFreshnessReport,
  CAMPAIGN_FIELD_SOURCES,
  CAMPAIGN_FRESHNESS_FIELDS,
  DEFAULT_FRESHNESS_THRESHOLDS,
  resolveFreshnessThresholds,
  worstFreshnessStatus,
  type CampaignIndexerState,
} from "./campaign-freshness";

const NOW = 1_700_000_000_000;
const campaign = { id: "campaign-1", network: "testnet" as const };

function freshState(overrides: Partial<CampaignIndexerState> = {}): CampaignIndexerState {
  return {
    campaignId: "campaign-1",
    network: "testnet",
    ledgerSequence: 1_000,
    observedAt: NOW - 1_000,
    networkTipLedgerSequence: 1_000,
    ...overrides,
  };
}

describe("campaign freshness thresholds", () => {
  it("uses fresh status at exact lag and age boundaries", () => {
    const state = freshState({
      ledgerSequence: 995,
      networkTipLedgerSequence: 1_000, // lag = 5 == maxLagLedgers
      observedAt: NOW - DEFAULT_FRESHNESS_THRESHOLDS.maxAgeMs, // age == maxAgeMs
    });
    const report = buildCampaignFreshnessReport(campaign, { state, now: NOW });

    for (const field of CAMPAIGN_FRESHNESS_FIELDS) {
      expect(report.fields[field].freshness).toBe("fresh");
      expect(report.fields[field].lagLedgers).toBe(5);
      expect(report.fields[field].ageMs).toBe(DEFAULT_FRESHNESS_THRESHOLDS.maxAgeMs);
    }
    expect(report.overallStatus).toBe("fresh");
  });

  it("marks fields stale when lag or age exceeds the threshold by one unit", () => {
    const lagState = freshState({
      ledgerSequence: 994,
      networkTipLedgerSequence: 1_000, // lag = 6
    });
    const lagReport = buildCampaignFreshnessReport(campaign, {
      state: lagState,
      now: NOW,
    });
    expect(lagReport.fields.status.freshness).toBe("stale");
    expect(lagReport.fields.status.reason).toBe("lag");

    const ageState = freshState({
      observedAt: NOW - DEFAULT_FRESHNESS_THRESHOLDS.maxAgeMs - 1,
    });
    const ageReport = buildCampaignFreshnessReport(campaign, {
      state: ageState,
      now: NOW,
    });
    expect(ageReport.fields.status.freshness).toBe("stale");
    expect(ageReport.fields.status.reason).toBe("age");
    expect(ageReport.overallStatus).toBe("stale");
  });

  it("reports both age and lag violations with a combined reason", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState({
        ledgerSequence: 900,
        networkTipLedgerSequence: 1_000,
        observedAt: NOW - 120_000,
      }),
      now: NOW,
    });
    expect(report.fields.raisedAmount.reason).toBe("age_and_lag");
  });

  it("honours custom thresholds and replaces invalid values with defaults", () => {
    const state = freshState({
      ledgerSequence: 1_000,
      networkTipLedgerSequence: 1_010, // lag = 10
      observedAt: NOW - 20_000,
    });
    const custom = buildCampaignFreshnessReport(campaign, {
      state,
      now: NOW,
      thresholds: { maxLagLedgers: 10, maxAgeMs: 20_000 },
    });
    expect(custom.fields.status.freshness).toBe("fresh");

    expect(
      resolveFreshnessThresholds({ maxLagLedgers: 0, maxAgeMs: -5 }),
    ).toEqual(DEFAULT_FRESHNESS_THRESHOLDS);
    expect(resolveFreshnessThresholds({ maxAgeMs: 12.5 })).toEqual({
      maxLagLedgers: DEFAULT_FRESHNESS_THRESHOLDS.maxLagLedgers,
      maxAgeMs: DEFAULT_FRESHNESS_THRESHOLDS.maxAgeMs,
    });
  });
});

describe("campaign freshness source classification", () => {
  it("labels confirmed chain fields and delayed projection fields distinctly", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState(),
      now: NOW,
    });

    expect(CAMPAIGN_FIELD_SOURCES).toEqual({
      status: "chain",
      raisedAmount: "chain",
      sponsorCount: "chain",
      treeCount: "projection",
      co2Sequestration: "projection",
    });

    expect(report.fields.status).toMatchObject({
      source: "chain",
      confirmed: true,
      ledgerSequence: 1_000,
      observationTime: new Date(NOW - 1_000).toISOString(),
    });
    expect(report.fields.treeCount).toMatchObject({
      source: "projection",
      confirmed: false,
      freshness: "fresh",
    });
    expect(report.fields.co2Sequestration.source).toBe("projection");
    expect(report.fields.co2Sequestration.confirmed).toBe(false);
  });

  it("supports per-field observations with different ledgers and ages", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState({
        fields: {
          treeCount: { ledgerSequence: 990, observedAt: NOW - 1_000 },
          raisedAmount: {
            ledgerSequence: 1_000,
            observedAt: NOW - 1_000,
            networkTipLedgerSequence: 1_000,
          },
        },
      }),
      now: NOW,
    });

    expect(report.fields.treeCount.ledgerSequence).toBe(990);
    expect(report.fields.treeCount.lagLedgers).toBe(10);
    expect(report.fields.treeCount.freshness).toBe("stale");
    expect(report.fields.raisedAmount.freshness).toBe("fresh");
    expect(report.overallStatus).toBe("stale");
  });
});

describe("campaign freshness missing indexer state", () => {
  it("reports every field as missing when no state exists", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: null,
      now: NOW,
    });

    expect(report.overallStatus).toBe("missing");
    expect(report.reorg).toBeNull();
    for (const field of CAMPAIGN_FRESHNESS_FIELDS) {
      expect(report.fields[field]).toMatchObject({
        field,
        source: CAMPAIGN_FIELD_SOURCES[field],
        confirmed: false,
        freshness: "missing",
        ledgerSequence: null,
        observationTime: null,
        ageMs: null,
        lagLedgers: null,
        reason: "missing_indexer_state",
      });
    }
  });

  it("reports invalid observations as missing", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState({
        fields: {
          treeCount: { ledgerSequence: 0, observedAt: NOW - 1_000 },
        },
      }),
      now: NOW,
    });
    expect(report.fields.treeCount.freshness).toBe("missing");
    expect(report.fields.treeCount.reason).toBe("invalid_observation");
    expect(report.fields.status.freshness).toBe("fresh");
    expect(report.overallStatus).toBe("missing");
  });

  it("treats an empty or malformed state as missing without throwing", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState({ ledgerSequence: Number.NaN, observedAt: 0 }),
      now: NOW,
    });
    expect(report.overallStatus).toBe("missing");
    expect(report.fields.status.reason).toBe("invalid_observation");
  });
});

describe("campaign freshness reorganization correction", () => {
  const reorg = {
    detectedAt: NOW - 2_000,
    divergedFromLedger: 1_000,
    correctedAt: NOW - 1_000,
    correctedByLedger: 1_002,
  };

  it("marks observations invalidated by a reorganization as reorg-corrected", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState({
        ledgerSequence: 1_000,
        observedAt: NOW - 3_000,
        networkTipLedgerSequence: 1_002,
        reorg,
      }),
      now: NOW,
    });

    for (const field of CAMPAIGN_FRESHNESS_FIELDS) {
      expect(report.fields[field].freshness).toBe("reorg-corrected");
      expect(report.fields[field].confirmed).toBe(false);
      expect(report.fields[field].reason).toBe("reorg_observation_superseded");
    }
    expect(report.overallStatus).toBe("reorg-corrected");
    expect(report.reorg).toEqual({
      detectedAt: new Date(reorg.detectedAt).toISOString(),
      divergedFromLedger: 1_000,
      correctedAt: new Date(reorg.correctedAt).toISOString(),
      correctedByLedger: 1_002,
      affectsObservation: true,
    });
  });

  it("accepts a fresh re-observation at or after the corrected ledger and time", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState({
        ledgerSequence: 1_002,
        observedAt: reorg.correctedAt,
        networkTipLedgerSequence: 1_002,
        reorg,
      }),
      now: NOW,
    });

    expect(report.fields.status.freshness).toBe("fresh");
    expect(report.fields.status.confirmed).toBe(true);
    expect(report.overallStatus).toBe("fresh");
    expect(report.reorg?.affectsObservation).toBe(false);
  });

  it("still rejects an observation from the corrected ledger that predates the correction time", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState({
        ledgerSequence: 1_002,
        observedAt: reorg.correctedAt - 1,
        networkTipLedgerSequence: 1_002,
        reorg,
      }),
      now: NOW,
    });
    expect(report.fields.status.freshness).toBe("reorg-corrected");
    expect(report.reorg?.affectsObservation).toBe(true);
  });

  it("only invalidates fields whose own observation was reverted", () => {
    const report = buildCampaignFreshnessReport(campaign, {
      state: freshState({
        ledgerSequence: 1_002,
        observedAt: NOW - 1_000,
        networkTipLedgerSequence: 1_002,
        reorg,
        fields: {
          treeCount: { ledgerSequence: 1_000, observedAt: NOW - 3_000 },
        },
      }),
      now: NOW,
    });
    expect(report.fields.status.freshness).toBe("fresh");
    expect(report.fields.treeCount.freshness).toBe("reorg-corrected");
    expect(report.overallStatus).toBe("reorg-corrected");
  });
});

describe("worstFreshnessStatus", () => {
  it("ranks missing over stale over reorg-corrected over fresh", () => {
    expect(worstFreshnessStatus(["fresh"])).toBe("fresh");
    expect(worstFreshnessStatus(["fresh", "reorg-corrected"])).toBe("reorg-corrected");
    expect(worstFreshnessStatus(["reorg-corrected", "stale"])).toBe("stale");
    expect(worstFreshnessStatus(["stale", "missing"])).toBe("missing");
  });
});
