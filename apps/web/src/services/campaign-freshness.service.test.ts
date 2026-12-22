import { beforeEach, describe, expect, it } from "vitest";
import {
  getCampaignFreshnessReport,
  InMemoryCampaignFreshnessProvider,
  resetCampaignFreshnessProvider,
  setCampaignFreshnessProvider,
} from "./campaign-freshness.service";

const NOW = 1_700_000_000_000;
const campaign = { id: "fresh-campaign", network: "testnet" as const };
const state = {
  campaignId: "fresh-campaign",
  network: "testnet",
  ledgerSequence: 500,
  observedAt: NOW - 2_000,
  networkTipLedgerSequence: 500,
};

describe("campaign freshness service", () => {
  let provider: InMemoryCampaignFreshnessProvider;

  beforeEach(() => {
    provider = new InMemoryCampaignFreshnessProvider();
    setCampaignFreshnessProvider(provider);
  });

  it("returns missing metadata when the provider has no state", async () => {
    const report = await getCampaignFreshnessReport(campaign, {
      now: NOW,
      provider,
    });
    expect(report.overallStatus).toBe("missing");
    expect(report.fields.status.reason).toBe("missing_indexer_state");
  });

  it("returns fresh metadata for a recent observation", async () => {
    provider.setState(state);
    const report = await getCampaignFreshnessReport(campaign, {
      now: NOW,
      provider,
    });
    expect(report.overallStatus).toBe("fresh");
    expect(report.fields.raisedAmount).toMatchObject({
      source: "chain",
      confirmed: true,
      ledgerSequence: 500,
    });
    expect(report.fields.treeCount).toMatchObject({
      source: "projection",
      confirmed: false,
    });
  });

  it("ignores state stored for a different network", async () => {
    provider.setState(state); // testnet
    const report = await getCampaignFreshnessReport(
      { id: "fresh-campaign", network: "mainnet" },
      { now: NOW, provider },
    );
    expect(report.overallStatus).toBe("missing");
  });

  it("records a reorganization and reports affected fields until re-observed", async () => {
    provider.setState({
      ...state,
      ledgerSequence: 500,
      networkTipLedgerSequence: 500,
    });
    provider.recordReorg({
      campaignId: "fresh-campaign",
      network: "testnet",
      divergedFromLedger: 500,
      correctedByLedger: 502,
      detectedAt: NOW - 3_000,
      correctedAt: NOW - 1_000,
    });

    const affected = await getCampaignFreshnessReport(campaign, {
      now: NOW,
      provider,
    });
    expect(affected.overallStatus).toBe("reorg-corrected");
    expect(affected.fields.status.confirmed).toBe(false);
    expect(affected.reorg?.affectsObservation).toBe(true);

    provider.recordObservation({
      ...state,
      ledgerSequence: 502,
      observedAt: NOW - 500,
      networkTipLedgerSequence: 502,
    });
    const corrected = await getCampaignFreshnessReport(campaign, {
      now: NOW,
      provider,
    });
    expect(corrected.overallStatus).toBe("fresh");
    expect(corrected.fields.status.confirmed).toBe(true);
  });

  it("degrades to missing when the state provider fails", async () => {
    const report = await getCampaignFreshnessReport(campaign, {
      now: NOW,
      provider: {
        getIndexerState: () => {
          throw new Error("indexer unavailable");
        },
      },
    });
    expect(report.overallStatus).toBe("missing");
  });

  it("resets back to the default in-memory provider", async () => {
    provider.setState(state);
    resetCampaignFreshnessProvider();
    const report = await getCampaignFreshnessReport(campaign, { now: NOW });
    expect(report.overallStatus).toBe("missing");
  });
});
