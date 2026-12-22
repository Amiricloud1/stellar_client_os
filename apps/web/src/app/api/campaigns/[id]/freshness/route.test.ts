import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryCampaignFreshnessProvider,
  resetCampaignFreshnessProvider,
  setCampaignFreshnessProvider,
} from "@/services/campaign-freshness.service";
import { GET } from "./route";

// The route reads campaigns through the campaign service. Mock it so this test
// is deterministic and independent of storage. The fake record mirrors the
// campaign details representation returned by the existing endpoint.
const mocks = vi.hoisted(() => ({
  campaigns: new Map<string, Record<string, unknown>>(),
}));

vi.mock("@/services/campaign.service", () => ({
  getCampaign: async (id: string) => mocks.campaigns.get(id) ?? null,
}));

const campaignRecord = {
  id: "fresh-campaign",
  creator: "creator",
  name: "Fresh Campaign",
  description: "A campaign with chain-derived fields",
  status: "DRAFT",
  goalAmount: "1000",
  raisedAmount: "0",
  sponsorCount: 0,
  treeCount: 0,
  co2Sequestration: "0",
  network: "testnet",
};

describe("GET /api/campaigns/:id/freshness (#383)", () => {
  let provider: InMemoryCampaignFreshnessProvider;

  beforeEach(() => {
    resetCampaignFreshnessProvider();
    provider = new InMemoryCampaignFreshnessProvider();
    setCampaignFreshnessProvider(provider);
    mocks.campaigns.clear();
    mocks.campaigns.set("fresh-campaign", { ...campaignRecord });
  });

  it("returns 404 for an unknown campaign", async () => {
    const response = await GET(
      new Request("http://localhost/api/campaigns/missing/freshness"),
      { params: Promise.resolve({ id: "missing" }) },
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Campaign not found" });
  });

  it("returns the campaign details with additive freshness metadata", async () => {
    const response = await GET(
      new Request("http://localhost/api/campaigns/fresh-campaign/freshness"),
      { params: Promise.resolve({ id: "fresh-campaign" }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0",
    );

    const body = await response.json();
    // Existing campaign detail fields are preserved at the top level.
    expect(body).toMatchObject(campaignRecord);
    // Freshness is purely additive and reportable even without indexer state.
    expect(body.freshness).toMatchObject({
      campaignId: "fresh-campaign",
      network: "testnet",
      overallStatus: "missing",
    });
    expect(body.freshness.fields.status).toMatchObject({
      source: "chain",
      freshness: "missing",
      confirmed: false,
    });
    expect(body.freshness.fields.treeCount.source).toBe("projection");
  });

  it("exposes fresh per-field metadata when indexer state exists", async () => {
    const now = Date.now();
    provider.setState({
      campaignId: "fresh-campaign",
      network: "testnet",
      ledgerSequence: 900,
      observedAt: now - 500,
      networkTipLedgerSequence: 900,
    });

    const response = await GET(
      new Request("http://localhost/api/campaigns/fresh-campaign/freshness"),
      { params: Promise.resolve({ id: "fresh-campaign" }) },
    );
    const body = await response.json();

    expect(body.freshness.overallStatus).toBe("fresh");
    expect(body.freshness.fields.raisedAmount).toMatchObject({
      source: "chain",
      freshness: "fresh",
      confirmed: true,
      ledgerSequence: 900,
    });
    expect(body.freshness.fields.treeCount).toMatchObject({
      source: "projection",
      freshness: "fresh",
      confirmed: false,
    });
  });

  it("does not expose stale fields as confirmed", async () => {
    const now = Date.now();
    provider.setState({
      campaignId: "fresh-campaign",
      network: "testnet",
      ledgerSequence: 900,
      observedAt: now - 120_000,
      networkTipLedgerSequence: 900,
    });

    const response = await GET(
      new Request("http://localhost/api/campaigns/fresh-campaign/freshness"),
      { params: Promise.resolve({ id: "fresh-campaign" }) },
    );
    const body = await response.json();

    expect(body.freshness.overallStatus).toBe("stale");
    expect(body.freshness.fields.status.confirmed).toBe(false);
    expect(body.freshness.fields.status.freshness).toBe("stale");
  });

  it("uses the network query parameter to select indexer state", async () => {
    const now = Date.now();
    provider.setState({
      campaignId: "fresh-campaign",
      network: "mainnet",
      ledgerSequence: 900,
      observedAt: now - 500,
      networkTipLedgerSequence: 900,
    });

    const response = await GET(
      new Request(
        "http://localhost/api/campaigns/fresh-campaign/freshness?network=mainnet",
      ),
      { params: Promise.resolve({ id: "fresh-campaign" }) },
    );
    const body = await response.json();
    expect(body.freshness.network).toBe("mainnet");
    expect(body.freshness.overallStatus).toBe("fresh");
  });
});
