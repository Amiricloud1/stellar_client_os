import { describe, expect, it } from "vitest";
import {
  GeospatialQualityPipeline,
  PLANTING_SITE_QUALITY_SCHEMA_VERSION,
  type LonLat,
} from "../geospatial-quality-pipeline.js";

const VALID_EVIDENCE = [
  {
    evidenceId: "ev-geo-1",
    uri: "ipfs://QmPlantingSiteSurvey1",
    sha256: "e3b0c44298fc1c149afbf4c8996fb924",
  },
];

const VALID_SQUARE: readonly LonLat[] = [
  [36.81, -1.29],
  [36.82, -1.29],
  [36.82, -1.28],
  [36.81, -1.28],
  [36.81, -1.29],
];

describe("GeospatialQualityPipeline (#346)", () => {
  it("approves valid planting-site geometry and excludes quarantined records from approved totals", () => {
    const pipeline = new GeospatialQualityPipeline(
      undefined,
      () => new Date("2026-08-01T00:00:00.000Z"),
    );

    const approved = pipeline.ingestSite({
      siteId: "site-1",
      campaignId: "camp-1",
      crs: "EPSG:4326",
      polygon: VALID_SQUARE,
      declaredAreaHectares: 12.5,
      evidenceLinks: VALID_EVIDENCE,
    });

    expect(approved.status).toBe("approved");
    expect(approved.schemaVersion).toBe(PLANTING_SITE_QUALITY_SCHEMA_VERSION);
    expect(pipeline.getApprovedAreaHectares("camp-1")).toBe(12.5);

    // Duplicate geometry with rotated vertex order is quarantined
    const rotatedDuplicate: readonly LonLat[] = [
      [36.82, -1.29],
      [36.82, -1.28],
      [36.81, -1.28],
      [36.81, -1.29],
      [36.82, -1.29],
    ];
    const dupResult = pipeline.ingestSite({
      siteId: "site-dup",
      campaignId: "camp-1",
      crs: "EPSG:4326",
      polygon: rotatedDuplicate,
      declaredAreaHectares: 12.5,
      evidenceLinks: VALID_EVIDENCE,
    });

    expect(dupResult.status).toBe("quarantined");
    if (dupResult.status === "quarantined") {
      expect(dupResult.reasons.map((r) => r.code)).toContain("DUPLICATE_GEOMETRY");
    }
    expect(pipeline.getApprovedAreaHectares("camp-1")).toBe(12.5);
  });

  it("quarantines adversarial geometry fixtures with actionable reasons", () => {
    const pipeline = new GeospatialQualityPipeline();

    // 1. Wrong CRS + missing evidence
    const badCrs = pipeline.ingestSite({
      siteId: "adv-crs",
      campaignId: "camp-adv",
      crs: "EPSG:3857",
      polygon: VALID_SQUARE,
      declaredAreaHectares: 5,
      evidenceLinks: [],
    });
    expect(badCrs.status).toBe("quarantined");
    if (badCrs.status === "quarantined") {
      const codes = badCrs.reasons.map((r) => r.code);
      expect(codes).toContain("INVALID_CRS");
      expect(codes).toContain("MISSING_EVIDENCE_LINKAGE");
      expect(badCrs.reasons.every((r) => r.actionableFix.length > 0)).toBe(true);
    }

    // 2. Self-intersecting bowtie polygon
    const bowtie: readonly LonLat[] = [
      [36.81, -1.29],
      [36.82, -1.28],
      [36.82, -1.29],
      [36.81, -1.28],
      [36.81, -1.29],
    ];
    const bowtieRes = pipeline.ingestSite({
      siteId: "adv-bowtie",
      campaignId: "camp-adv",
      crs: "EPSG:4326",
      polygon: bowtie,
      declaredAreaHectares: 4,
      evidenceLinks: VALID_EVIDENCE,
    });
    expect(bowtieRes.status).toBe("quarantined");
    if (bowtieRes.status === "quarantined") {
      expect(bowtieRes.reasons.map((r) => r.code)).toContain(
        "SELF_INTERSECTING_POLYGON",
      );
    }

    // 3. Overly precise coordinates (8 decimal places > max 5)
    const overlyPrecise: readonly LonLat[] = [
      [36.81123456, -1.29123456],
      [36.82123456, -1.29123456],
      [36.82123456, -1.28123456],
      [36.81123456, -1.28123456],
      [36.81123456, -1.29123456],
    ];
    const preciseRes = pipeline.ingestSite({
      siteId: "adv-precise",
      campaignId: "camp-adv",
      crs: "EPSG:4326",
      polygon: overlyPrecise,
      declaredAreaHectares: 3,
      evidenceLinks: VALID_EVIDENCE,
    });
    expect(preciseRes.status).toBe("quarantined");
    if (preciseRes.status === "quarantined") {
      expect(preciseRes.reasons.map((r) => r.code)).toContain(
        "OVERLY_PRECISE_COORDINATES",
      );
    }

    // 4. Unclosed ring & out-of-bounds latitude
    const outOfBounds: readonly LonLat[] = [
      [36.81, -95.0],
      [36.82, -1.29],
      [36.82, -1.28],
      [36.81, -1.28],
    ];
    const boundsRes = pipeline.ingestSite({
      siteId: "adv-bounds",
      campaignId: "camp-adv",
      crs: "EPSG:4326",
      polygon: outOfBounds,
      declaredAreaHectares: 2,
      evidenceLinks: VALID_EVIDENCE,
    });
    expect(boundsRes.status).toBe("quarantined");
    if (boundsRes.status === "quarantined") {
      expect(boundsRes.reasons.map((r) => r.code)).toContain(
        "OUT_OF_BOUNDS_COORDINATE",
      );
    }

    expect(pipeline.getApprovedSites("camp-adv")).toHaveLength(0);
    expect(pipeline.getQuarantinedSites("camp-adv")).toHaveLength(4);
  });
});
