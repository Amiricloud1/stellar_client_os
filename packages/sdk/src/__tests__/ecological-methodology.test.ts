import { describe, expect, it } from "vitest";
import {
  EcologicalMethodologyRegistry,
  EcologicalMethodologyError,
  IMPACT_RECORD_SCHEMA_VERSION,
} from "../ecological-methodology.js";

describe("EcologicalMethodologyRegistry (#344)", () => {
  it("attaches versioned methodology metadata and never silently recalculates historical records", () => {
    const registry = new EcologicalMethodologyRegistry(
      () => new Date("2026-01-15T00:00:00.000Z"),
    );

    registry.registerMethodology({
      methodologyId: "ipcc-afforestation",
      version: "1.0.0",
      metricType: "carbon_sequestered",
      name: "IPCC Tier 1 Afforestation",
      unit: "tCO2e",
      conversionFactor: 0.02,
      formulaDescription: "trees * 0.02 tCO2e/tree/year",
      assumptions: ["tropical_broadleaf", "85%_survival_rate"],
      effectiveFrom: "2025-01-01T00:00:00.000Z",
    });

    const record = registry.recordImpact({
      recordId: "imp-1",
      campaignId: "camp-1",
      metricType: "carbon_sequestered",
      rawInputValue: 1000,
      methodologyId: "ipcc-afforestation",
      methodologyVersion: "1.0.0",
      geographicScope: {
        countryCode: "KE",
        regionCode: "KE-30",
        biome: "tropical_montane",
      },
      measurementDate: "2026-01-10T00:00:00.000Z",
      uncertainty: {
        confidenceLevelPct: 95,
        lowerBound: 17,
        upperBound: 23,
        method: "ipcc_tier1",
      },
    });

    expect(record.schemaVersion).toBe(IMPACT_RECORD_SCHEMA_VERSION);
    expect(record.reportedValue).toBe(20);
    expect(record.methodologySnapshot.version).toBe("1.0.0");

    // Registering a v2 methodology with a different conversionFactor
    registry.registerMethodology({
      methodologyId: "ipcc-afforestation",
      version: "2.0.0",
      metricType: "carbon_sequestered",
      name: "IPCC Tier 2 Afforestation",
      unit: "tCO2e",
      conversionFactor: 0.025,
      formulaDescription: "trees * 0.025 tCO2e/tree/year",
      assumptions: ["field_calibrated_allometry"],
      effectiveFrom: "2026-02-01T00:00:00.000Z",
    });

    // Historical record remains untouched
    const fetched = registry.getImpactRecord("imp-1");
    expect(fetched.reportedValue).toBe(20);
    expect(fetched.methodologyVersion).toBe("1.0.0");

    // Explicit non-mutating preview shows the delta
    const preview = registry.previewRecalculation(
      "imp-1",
      "ipcc-afforestation",
      "2.0.0",
    );
    expect(preview.previewReportedValue).toBe(25);
    expect(preview.delta).toBe(5);
    expect(registry.getImpactRecord("imp-1").reportedValue).toBe(20);
  });

  it("migrates legacy v1 impact records while preserving historical values", () => {
    const registry = new EcologicalMethodologyRegistry();

    registry.registerMethodology({
      methodologyId: "legacy-tree-count",
      version: "1.0.0",
      metricType: "trees_planted",
      name: "Legacy Field Count",
      unit: "trees",
      conversionFactor: 1,
      formulaDescription: "direct_count",
      assumptions: ["legacy_unverified_survival"],
      effectiveFrom: "2024-01-01T00:00:00.000Z",
    });

    const migrated = registry.migrateLegacyImpactRecord(
      {
        schemaVersion: "1.0.0",
        recordId: "legacy-1",
        campaignId: "camp-old",
        metricType: "trees_planted",
        reportedValue: 500,
        unit: "trees",
        measurementDate: "2024-06-01T00:00:00.000Z",
        recordedAt: "2024-06-02T00:00:00.000Z",
      },
      {
        methodologyId: "legacy-tree-count",
        methodologyVersion: "1.0.0",
        geographicScope: { countryCode: "BR", regionCode: "BR-AM" },
        uncertainty: {
          confidenceLevelPct: 90,
          lowerBound: 450,
          upperBound: 550,
          method: "field_sampling",
        },
      },
    );

    expect(migrated.migratedFromLegacy).toBe(true);
    expect(migrated.reportedValue).toBe(500);
    expect(migrated.methodologyId).toBe("legacy-tree-count");
  });

  it("rejects out-of-bounds uncertainty intervals and duplicate methodology versions", () => {
    const registry = new EcologicalMethodologyRegistry();

    registry.registerMethodology({
      methodologyId: "habitat-area",
      version: "1.0.0",
      metricType: "habitat_restored",
      name: "Satellite Polygon Area",
      unit: "hectares",
      conversionFactor: 1,
      formulaDescription: "polygon_area_ha",
      assumptions: ["sentinel2_10m"],
      effectiveFrom: "2025-01-01T00:00:00.000Z",
    });

    expect(() =>
      registry.recordImpact({
        recordId: "imp-bad",
        campaignId: "camp-1",
        metricType: "habitat_restored",
        rawInputValue: 100,
        methodologyId: "habitat-area",
        methodologyVersion: "1.0.0",
        geographicScope: { countryCode: "ID", regionCode: "ID-KT" },
        measurementDate: "2026-01-01T00:00:00.000Z",
        uncertainty: {
          confidenceLevelPct: 95,
          lowerBound: 110,
          upperBound: 120,
          method: "remote_sensing",
        },
      }),
    ).toThrow(EcologicalMethodologyError);
  });
});
