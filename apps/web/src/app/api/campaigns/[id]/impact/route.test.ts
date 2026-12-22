import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IMPACT_FIGURE_FIELD_PROVENANCE } from "@/lib/api-field-provenance";

const getCampaignImpactHistoryMock = vi.hoisted(() => vi.fn());

vi.mock("@/services/campaign-impact-history.service", () => ({
  getCampaignImpactHistory: getCampaignImpactHistoryMock,
}));

import { GET } from "./route";

const params = (id = "camp-1") => ({ params: Promise.resolve({ id }) });

function request(query = ""): NextRequest {
  return new NextRequest(`http://test/api/campaigns/camp-1/impact${query}`);
}

describe("GET /api/campaigns/:id/impact provenance", () => {
  beforeEach(() => {
    getCampaignImpactHistoryMock.mockReset();
  });

  it("attaches stable field provenance to impact figures", async () => {
    getCampaignImpactHistoryMock.mockResolvedValue({
      currentImpact: { treeCount: 500, co2Tonnes: 10, sponsorshipTotal: "1200" },
      timeline: [],
      summary: { totalTrees: 500, totalCo2Tonnes: 10, totalSponsors: 4, totalRaised: "1200" },
    });

    const response = await GET(request("?interval=month"), params() as never);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.summary.totalTrees).toBe(500);
    expect(body.fieldProvenance).toEqual(IMPACT_FIGURE_FIELD_PROVENANCE);
    expect(body.fieldProvenance.fields["impact.treeCount"]).toEqual({ source: "indexed" });
    expect(body.fieldProvenance.fields["impact.co2Tonnes"]).toEqual({
      source: "derived",
      derivedFrom: ["impact.species", "impact.treeCount"],
    });
    expect(body.fieldProvenance.fields["impact.fundingRaisedAmount"]).toEqual({
      source: "contract_confirmed",
    });
    expect(JSON.stringify(body.fieldProvenance)).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i,
    );
  });

  it("returns 404 without provenance for an unknown campaign", async () => {
    getCampaignImpactHistoryMock.mockResolvedValue(null);

    const response = await GET(request(), params("missing") as never);
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.fieldProvenance).toBeUndefined();
  });

  it("returns 500 when the impact service fails", async () => {
    getCampaignImpactHistoryMock.mockRejectedValue(new Error("history unavailable"));

    const response = await GET(request(), params() as never);
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error).toBe("history unavailable");
  });
});
