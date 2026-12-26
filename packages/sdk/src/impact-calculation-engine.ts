/**
 * Auditable impact calculation engine with reproducible inputs (issue #348).
 *
 * Provides pure, versioned ecological impact calculations that emit input
 * references, coefficients, units, rounding policy, and a deterministic
 * fingerprint for every result so totals can be reproduced independently.
 */

import { createHash } from "node:crypto";

export const IMPACT_CALCULATION_SCHEMA_VERSION = "1.0.0" as const;

export type ImpactCalculationErrorCode =
  | "INVALID_INPUT"
  | "MISSING_REQUIRED_INPUT"
  | "UNSUPPORTED_UNIT"
  | "UNIT_CONVERSION_ERROR"
  | "UNKNOWN_FORMULA_VERSION"
  | "INVALID_COEFFICIENT"
  | "INVALID_ROUNDING_POLICY";

export class ImpactCalculationError extends Error {
  public readonly code: ImpactCalculationErrorCode;

  constructor(code: ImpactCalculationErrorCode, message: string) {
    super(message);
    this.name = "ImpactCalculationError";
    this.code = code;
  }
}

export function isImpactCalculationError(
  err: unknown,
): err is ImpactCalculationError {
  return err instanceof ImpactCalculationError;
}

export type RoundingMode = "half_even" | "half_up" | "floor" | "ceil";

export interface RoundingPolicy {
  readonly mode: RoundingMode;
  readonly decimalPlaces: number;
}

export const DEFAULT_ROUNDING_POLICY: RoundingPolicy = Object.freeze({
  mode: "half_even",
  decimalPlaces: 4,
});

export type ImpactUnit =
  | "trees"
  | "kgCO2e"
  | "tCO2e"
  | "m2"
  | "ha"
  | "km2"
  | "ratio";

export interface CalculationInputReference {
  readonly inputId: string;
  readonly key: string;
  readonly sourceType: string;
  readonly value: number;
  readonly unit: ImpactUnit;
  readonly capturedAt: string;
  readonly digest?: string;
}

export interface NormalizedInputReference extends CalculationInputReference {
  readonly normalizedValue: number;
  readonly normalizedUnit: ImpactUnit;
  readonly conversionFactor: number;
}

export interface CoefficientEntry {
  readonly key: string;
  readonly value: number;
  readonly unit: string;
  readonly source: string;
}

export type FormulaId = "carbon_sequestration" | "habitat_restoration";

export interface ImpactCalculationRequest {
  readonly formulaId: FormulaId;
  readonly formulaVersion: string;
  readonly inputs: readonly CalculationInputReference[];
  readonly coefficients?: readonly CoefficientEntry[];
  readonly targetUnit?: ImpactUnit;
  readonly roundingPolicy?: RoundingPolicy;
}

export interface ImpactCalculationResult {
  readonly schemaVersion: typeof IMPACT_CALCULATION_SCHEMA_VERSION;
  readonly formulaId: FormulaId;
  readonly formulaVersion: string;
  readonly outputMetric: string;
  readonly rawOutputValue: number;
  readonly outputValue: number;
  readonly outputUnit: ImpactUnit;
  readonly inputReferences: readonly NormalizedInputReference[];
  readonly coefficients: readonly CoefficientEntry[];
  readonly roundingPolicy: RoundingPolicy;
  readonly inputFingerprint: string;
}

const UNIT_CONVERSIONS: Readonly<
  Record<ImpactUnit, Readonly<Partial<Record<ImpactUnit, number>>>>
> = {
  trees: { trees: 1 },
  ratio: { ratio: 1 },
  kgCO2e: { kgCO2e: 1, tCO2e: 0.001 },
  tCO2e: { tCO2e: 1, kgCO2e: 1000 },
  m2: { m2: 1, ha: 0.0001, km2: 0.000001 },
  ha: { ha: 1, m2: 10000, km2: 0.01 },
  km2: { km2: 1, ha: 100, m2: 1_000_000 },
};

const DEFAULT_COEFFICIENTS: Readonly<
  Record<string, readonly CoefficientEntry[]>
> = {
  "carbon_sequestration@1.0.0": Object.freeze([
    Object.freeze({
      key: "sequestration_kg_co2e_per_tree",
      value: 20,
      unit: "kgCO2e/tree",
      source: "ipcc_tier1_default_v1",
    }),
  ]),
  "carbon_sequestration@2.0.0": Object.freeze([
    Object.freeze({
      key: "sequestration_kg_co2e_per_tree",
      value: 22.5,
      unit: "kgCO2e/tree",
      source: "ipcc_tier2_calibrated_v2",
    }),
  ]),
  "habitat_restoration@1.0.0": Object.freeze([
    Object.freeze({
      key: "canopy_density_multiplier",
      value: 1,
      unit: "ratio",
      source: "standard_area_v1",
    }),
  ]),
};

export function convertUnit(
  value: number,
  fromUnit: ImpactUnit,
  toUnit: ImpactUnit,
): { readonly value: number; readonly factor: number } {
  if (!Number.isFinite(value)) {
    throw new ImpactCalculationError(
      "INVALID_INPUT",
      "Input value must be a finite number",
    );
  }
  const fromMap = UNIT_CONVERSIONS[fromUnit];
  if (!fromMap) {
    throw new ImpactCalculationError(
      "UNSUPPORTED_UNIT",
      `Unsupported source unit: ${fromUnit}`,
    );
  }
  const factor = fromMap[toUnit];
  if (factor === undefined) {
    throw new ImpactCalculationError(
      "UNIT_CONVERSION_ERROR",
      `Cannot convert from ${fromUnit} to ${toUnit}`,
    );
  }
  return { value: value * factor, factor };
}

export function applyRounding(value: number, policy: RoundingPolicy): number {
  if (!Number.isFinite(value)) {
    throw new ImpactCalculationError(
      "INVALID_INPUT",
      "Cannot round a non-finite number",
    );
  }
  if (
    !Number.isInteger(policy.decimalPlaces) ||
    policy.decimalPlaces < 0 ||
    policy.decimalPlaces > 10
  ) {
    throw new ImpactCalculationError(
      "INVALID_ROUNDING_POLICY",
      "decimalPlaces must be an integer between 0 and 10",
    );
  }

  const scale = 10 ** policy.decimalPlaces;
  const scaled = value * scale;

  let rounded: number;
  switch (policy.mode) {
    case "floor":
      rounded = Math.floor(scaled);
      break;
    case "ceil":
      rounded = Math.ceil(scaled);
      break;
    case "half_up":
      rounded = Math.floor(scaled + 0.5);
      break;
    case "half_even": {
      const floorVal = Math.floor(scaled);
      const diff = scaled - floorVal;
      if (Math.abs(diff - 0.5) < 1e-12) {
        rounded = floorVal % 2 === 0 ? floorVal : floorVal + 1;
      } else {
        rounded = Math.round(scaled);
      }
      break;
    }
    default:
      throw new ImpactCalculationError(
        "INVALID_ROUNDING_POLICY",
        `Unsupported rounding mode: ${String(policy.mode)}`,
      );
  }

  return rounded / scale;
}

function computeFingerprint(payload: unknown): string {
  const canonical = JSON.stringify(payload);
  return createHash("sha256").update(canonical).digest("hex");
}

function resolveRequiredInput(
  inputs: readonly CalculationInputReference[],
  key: string,
  expectedUnit: ImpactUnit,
): NormalizedInputReference {
  const match = inputs.find((i) => i.key === key);
  if (!match) {
    throw new ImpactCalculationError(
      "MISSING_REQUIRED_INPUT",
      `Missing required input: ${key}`,
    );
  }
  if (!Number.isFinite(match.value) || match.value < 0) {
    throw new ImpactCalculationError(
      "INVALID_INPUT",
      `Input ${key} must be a non-negative finite number`,
    );
  }
  const converted = convertUnit(match.value, match.unit, expectedUnit);
  return Object.freeze({
    ...match,
    normalizedValue: converted.value,
    normalizedUnit: expectedUnit,
    conversionFactor: converted.factor,
  });
}

function resolveCoefficient(
  coefficients: readonly CoefficientEntry[],
  key: string,
): CoefficientEntry {
  const match = coefficients.find((c) => c.key === key);
  if (!match || !Number.isFinite(match.value) || match.value < 0) {
    throw new ImpactCalculationError(
      "INVALID_COEFFICIENT",
      `Missing or invalid coefficient: ${key}`,
    );
  }
  return match;
}

/**
 * Pure, deterministic ecological impact calculation function.
 * Emits all inputs, coefficients, units, rounding policy, and a SHA-256 fingerprint.
 */
export function calculateImpact(
  request: ImpactCalculationRequest,
): ImpactCalculationResult {
  const formulaKey = `${request.formulaId}@${request.formulaVersion}`;
  const defaultCoeffs = DEFAULT_COEFFICIENTS[formulaKey];
  if (!defaultCoeffs) {
    throw new ImpactCalculationError(
      "UNKNOWN_FORMULA_VERSION",
      `Unknown formula version: ${formulaKey}`,
    );
  }

  const roundingPolicy: RoundingPolicy = Object.freeze({
    ...(request.roundingPolicy ?? DEFAULT_ROUNDING_POLICY),
  });

  const coefficients: readonly CoefficientEntry[] = Object.freeze(
    (request.coefficients ?? defaultCoeffs).map((c) => Object.freeze({ ...c })),
  );

  let outputMetric: string;
  let baseOutputValue: number;
  let baseUnit: ImpactUnit;
  let normalizedInputs: NormalizedInputReference[];

  if (request.formulaId === "carbon_sequestration") {
    const survivingTrees = resolveRequiredInput(
      request.inputs,
      "surviving_trees",
      "trees",
    );
    const survivalRatio = request.inputs.find((i) => i.key === "survival_rate");
    const normalizedSurvival = survivalRatio
      ? resolveRequiredInput(request.inputs, "survival_rate", "ratio")
      : undefined;

    if (normalizedSurvival && normalizedSurvival.normalizedValue > 1) {
      throw new ImpactCalculationError(
        "INVALID_INPUT",
        "survival_rate ratio cannot exceed 1",
      );
    }

    const coeff = resolveCoefficient(
      coefficients,
      "sequestration_kg_co2e_per_tree",
    );

    const effectiveTrees = normalizedSurvival
      ? survivingTrees.normalizedValue * normalizedSurvival.normalizedValue
      : survivingTrees.normalizedValue;

    outputMetric = "carbon_sequestered";
    baseOutputValue = effectiveTrees * coeff.value;
    baseUnit = "kgCO2e";
    normalizedInputs = normalizedSurvival
      ? [survivingTrees, normalizedSurvival]
      : [survivingTrees];
  } else {
    const restoredArea = resolveRequiredInput(
      request.inputs,
      "restored_area",
      "ha",
    );
    const coeff = resolveCoefficient(coefficients, "canopy_density_multiplier");
    outputMetric = "habitat_restored";
    baseOutputValue = restoredArea.normalizedValue * coeff.value;
    baseUnit = "ha";
    normalizedInputs = [restoredArea];
  }

  const outputUnit =
    request.targetUnit ??
    (request.formulaId === "carbon_sequestration" ? "tCO2e" : "ha");
  const finalConverted = convertUnit(baseOutputValue, baseUnit, outputUnit);
  const outputValue = applyRounding(finalConverted.value, roundingPolicy);

  const fingerprintPayload = {
    schemaVersion: IMPACT_CALCULATION_SCHEMA_VERSION,
    formulaId: request.formulaId,
    formulaVersion: request.formulaVersion,
    outputUnit,
    roundingPolicy,
    coefficients,
    inputs: normalizedInputs.map((i) => ({
      inputId: i.inputId,
      key: i.key,
      value: i.value,
      unit: i.unit,
      normalizedValue: i.normalizedValue,
      normalizedUnit: i.normalizedUnit,
      capturedAt: i.capturedAt,
      digest: i.digest ?? null,
    })),
  };

  return Object.freeze({
    schemaVersion: IMPACT_CALCULATION_SCHEMA_VERSION,
    formulaId: request.formulaId,
    formulaVersion: request.formulaVersion,
    outputMetric,
    rawOutputValue: finalConverted.value,
    outputValue,
    outputUnit,
    inputReferences: Object.freeze(normalizedInputs),
    coefficients,
    roundingPolicy,
    inputFingerprint: computeFingerprint(fingerprintPayload),
  });
}
