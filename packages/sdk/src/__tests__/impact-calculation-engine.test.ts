import { describe, expect, it } from "vitest";
import {
  calculateImpact,
  applyRounding,
  convertUnit,
  ImpactCalculationError,
  IMPACT_CALCULATION_SCHEMA_VERSION,
} from "../impact-calculation-engine.js";

describe("Auditable Impact Calculation Engine (#348)", () => {
  it("produces bit-for-bit identical results and fingerprints across repeated runs", () => {
    const request = {
      formulaId: "carbon_sequestration" as const,
      formulaVersion: "1.0.0",
      inputs: [
        {
          inputId: "in-trees-1",
          key: "surviving_trees",
          sourceType: "survival_cohort",
          value: 1250,
          unit: "trees" as const,
          capturedAt: "2026-06-01T00:00:00.000Z",
          digest: "sha256:aaa",
        },
        {
          inputId: "in-rate-1",
          key: "survival_rate",
          sourceType: "survival_cohort",
          value: 0.85,
          unit: "ratio" as const,
          capturedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
      targetUnit: "tCO2e" as const,
      roundingPolicy: { mode: "half_even" as const, decimalPlaces: 4 },
    };

    const run1 = calculateImpact(request);
    const run2 = calculateImpact(request);

    expect(run1).toEqual(run2);
    expect(run1.schemaVersion).toBe(IMPACT_CALCULATION_SCHEMA_VERSION);
    expect(run1.outputValue).toBe(21.25);
    expect(run1.outputUnit).toBe("tCO2e");
    expect(run1.inputFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(run1.coefficients[0]?.value).toBe(20);
  });

  it("handles unit conversion and coefficient version changes reproducibly", () => {
    const v1 = calculateImpact({
      formulaId: "carbon_sequestration",
      formulaVersion: "1.0.0",
      inputs: [
        {
          inputId: "in-1",
          key: "surviving_trees",
          sourceType: "field_census",
          value: 1000,
          unit: "trees",
          capturedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
      targetUnit: "kgCO2e",
    });

    const v2 = calculateImpact({
      formulaId: "carbon_sequestration",
      formulaVersion: "2.0.0",
      inputs: [
        {
          inputId: "in-1",
          key: "surviving_trees",
          sourceType: "field_census",
          value: 1000,
          unit: "trees",
          capturedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
      targetUnit: "tCO2e",
    });

    expect(v1.outputValue).toBe(20000);
    expect(v2.outputValue).toBe(22.5);
    expect(v1.inputFingerprint).not.toBe(v2.inputFingerprint);

    // Area conversion: m2 -> ha -> km2
    const habitat = calculateImpact({
      formulaId: "habitat_restoration",
      formulaVersion: "1.0.0",
      inputs: [
        {
          inputId: "area-1",
          key: "restored_area",
          sourceType: "gis_polygon",
          value: 50000,
          unit: "m2",
          capturedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
      targetUnit: "ha",
    });

    expect(habitat.outputValue).toBe(5);
    expect(habitat.inputReferences[0]?.conversionFactor).toBe(0.0001);
  });

  it("applies rounding policies deterministically and rejects missing inputs or invalid units", () => {
    expect(applyRounding(2.5, { mode: "half_even", decimalPlaces: 0 })).toBe(2);
    expect(applyRounding(3.5, { mode: "half_even", decimalPlaces: 0 })).toBe(4);
    expect(applyRounding(2.5, { mode: "half_up", decimalPlaces: 0 })).toBe(3);
    expect(applyRounding(2.9, { mode: "floor", decimalPlaces: 0 })).toBe(2);
    expect(applyRounding(2.1, { mode: "ceil", decimalPlaces: 0 })).toBe(3);

    expect(() => convertUnit(10, "trees", "ha")).toThrow(ImpactCalculationError);

    expect(() =>
      calculateImpact({
        formulaId: "carbon_sequestration",
        formulaVersion: "1.0.0",
        inputs: [],
      }),
    ).toThrow(ImpactCalculationError);
  });
});
