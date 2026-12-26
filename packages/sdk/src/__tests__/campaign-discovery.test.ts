import { describe, expect, it } from "vitest";
import {
  CampaignDiscoveryError,
  DISCOVERY_RANKING_SCHEMA_VERSION,
  rankCampaigns,
  type DiscoveryCampaign,
} from "../campaign-discovery.js";

const SAMPLE_CAMPAIGNS: readonly DiscoveryCampaign[] = [
  {
    campaignId: "camp-alpha",
    title: "Amazon Reforestation",
    category: "reforestation",
    region: "latam",
    verifiedEvidence: true,
    fundingVelocityScore: 0.7,
    completionRatio: 0.65,
    ecologicalImpactScore: 0.9,
    createdAt: "2025-12-20T00:00:00.000Z",
  },
  {
    campaignId: "camp-beta",
    title: "Kenya Clean Water",
    category: "water",
    region: "east-africa",
    verifiedEvidence: true,
    fundingVelocityScore: 0.95,
    completionRatio: 0.8,
    ecologicalImpactScore: 0.7,
    createdAt: "2025-12-28T00:00:00.000Z",
  },
  {
    campaignId: "camp-gamma",
    title: "Coastal Mangrove Restoration",
    category: "reforestation",
    region: "east-africa",
    verifiedEvidence: false,
    fundingVelocityScore: 0.4,
    completionRatio: 0.3,
    ecologicalImpactScore: 0.85,
    createdAt: "2025-12-10T00:00:00.000Z",
  },
  {
    campaignId: "camp-delta",
    title: "Andes Soil Carbon",
    category: "soil",
    region: "latam",
    verifiedEvidence: true,
    fundingVelocityScore: 0.7,
    completionRatio: 0.65,
    ecologicalImpactScore: 0.9,
    createdAt: "2025-12-20T00:00:00.000Z",
  },
];

describe("rankCampaigns (#366)", () => {
  it("produces deterministic rankings with stable reason codes and contribution summaries", () => {
    const run1 = rankCampaigns(SAMPLE_CAMPAIGNS, {
      asOf: "2026-01-01T00:00:00.000Z",
      preferences: {
        mode: "recommended",
        preferredCategories: ["reforestation"],
        preferredRegions: ["latam"],
      },
    });
    const run2 = rankCampaigns([...SAMPLE_CAMPAIGNS].reverse(), {
      asOf: "2026-01-01T00:00:00.000Z",
      preferences: {
        mode: "recommended",
        preferredCategories: ["reforestation"],
        preferredRegions: ["latam"],
      },
    });

    expect(run1.schemaVersion).toBe(DISCOVERY_RANKING_SCHEMA_VERSION);
    expect(run1.items).toEqual(run2.items);
    expect(run1.items[0].campaignId).toBe("camp-alpha");
    expect(run1.items[0].reasonCodes).toContain("CATEGORY_MATCH");
    expect(run1.items[0].reasonCodes).toContain("REGION_MATCH");
    expect(run1.items[0].reasonCodes).toContain("VERIFIED_EVIDENCE");
    expect(run1.items[0].contributions.length).toBeGreaterThan(0);
  });

  it("switches to TRENDING_VELOCITY reason code in trending mode", () => {
    const result = rankCampaigns(SAMPLE_CAMPAIGNS, {
      asOf: "2026-01-01T00:00:00.000Z",
      preferences: { mode: "trending" },
    });

    expect(result.mode).toBe("trending");
    expect(result.items[0].campaignId).toBe("camp-beta");
    expect(result.items[0].reasonCodes).toContain("TRENDING_VELOCITY");
  });

  it("rejects protected user attributes and unsupported preferences", () => {
    expect(() =>
      rankCampaigns(SAMPLE_CAMPAIGNS, {
        preferences: {
          walletAddress: "GABC123",
        } as unknown as Record<string, unknown>,
      }),
    ).toThrowError(CampaignDiscoveryError);

    try {
      rankCampaigns(SAMPLE_CAMPAIGNS, {
        preferences: {
          donorHistory: ["camp-alpha"],
        } as unknown as Record<string, unknown>,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(CampaignDiscoveryError);
      expect((err as CampaignDiscoveryError).code).toBe(
        "PROTECTED_ATTRIBUTE_FORBIDDEN",
      );
    }

    try {
      rankCampaigns(SAMPLE_CAMPAIGNS, {
        preferences: {
          unknownToggle: true,
        } as unknown as Record<string, unknown>,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(CampaignDiscoveryError);
      expect((err as CampaignDiscoveryError).code).toBe(
        "UNSUPPORTED_PREFERENCE",
      );
    }
  });

  it("maintains consistent total ordering across pagination pages", () => {
    const full = rankCampaigns(SAMPLE_CAMPAIGNS, {
      asOf: "2026-01-01T00:00:00.000Z",
      pagination: { page: 1, pageSize: 10 },
    });

    const page1 = rankCampaigns(SAMPLE_CAMPAIGNS, {
      asOf: "2026-01-01T00:00:00.000Z",
      pagination: { page: 1, pageSize: 2 },
    });
    const page2 = rankCampaigns(SAMPLE_CAMPAIGNS, {
      asOf: "2026-01-01T00:00:00.000Z",
      pagination: { page: 2, pageSize: 2 },
    });

    expect(page1.pageInfo.totalItems).toBe(4);
    expect(page1.pageInfo.totalPages).toBe(2);
    expect(page1.pageInfo.hasNextPage).toBe(true);
    expect(page2.pageInfo.hasNextPage).toBe(false);
    expect(page2.pageInfo.hasPreviousPage).toBe(true);

    const combined = [...page1.items, ...page2.items];
    expect(combined).toEqual(full.items);
  });

  it("rejects invalid pagination bounds", () => {
    expect(() =>
      rankCampaigns(SAMPLE_CAMPAIGNS, {
        pagination: { page: 0, pageSize: 10 },
      }),
    ).toThrowError(CampaignDiscoveryError);

    expect(() =>
      rankCampaigns(SAMPLE_CAMPAIGNS, {
        pagination: { page: 1, pageSize: 101 },
      }),
    ).toThrowError(CampaignDiscoveryError);
  });
});
