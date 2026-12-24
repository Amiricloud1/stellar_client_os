/**
 * Versioned ecological measurement methodologies for impact records (issue #344).
 *
 * Ensures reported trees, habitat, and carbon outcomes retain the exact
 * methodology version, unit, geographic scope, measurement date, assumptions,
 * and uncertainty metadata used to calculate them, and prevents methodology
 * updates from silently recalculating historical records.
 */

export const IMPACT_RECORD_SCHEMA_VERSION = "2.0.0" as const;
export const LEGACY_IMPACT_RECORD_SCHEMA_VERSION = "1.0.0" as const;

export type EcologicalMethodologyErrorCode =
  | "INVALID_METHODOLOGY"
  | "METHODOLOGY_NOT_FOUND"
  | "DUPLICATE_METHODOLOGY"
  | "INVALID_IMPACT_RECORD"
  | "RECORD_NOT_FOUND"
  | "DUPLICATE_RECORD"
  | "UNIT_MISMATCH";

export class EcologicalMethodologyError extends Error {
  public readonly code: EcologicalMethodologyErrorCode;

  constructor(code: EcologicalMethodologyErrorCode, message: string) {
    super(message);
    this.name = "EcologicalMethodologyError";
    this.code = code;
  }
}

export function isEcologicalMethodologyError(
  err: unknown,
): err is EcologicalMethodologyError {
  return err instanceof EcologicalMethodologyError;
}

export type ImpactMetricType =
  | "trees_planted"
  | "habitat_restored"
  | "carbon_sequestered";

export type UncertaintyMethod =
  | "monte_carlo"
  | "ipcc_tier1"
  | "ipcc_tier2"
  | "field_sampling"
  | "remote_sensing";

export interface GeographicBoundingBox {
  readonly minLat: number;
  readonly maxLat: number;
  readonly minLon: number;
  readonly maxLon: number;
}

export interface GeographicScope {
  readonly countryCode: string;
  readonly regionCode: string;
  readonly biome?: string;
  readonly boundingBox?: GeographicBoundingBox;
}

export interface UncertaintyMetadata {
  /** Confidence level percentage in (0, 100], e.g. 95. */
  readonly confidenceLevelPct: number;
  readonly lowerBound: number;
  readonly upperBound: number;
  readonly standardError?: number;
  readonly method: UncertaintyMethod;
}

export interface MethodologyDefinition {
  readonly methodologyId: string;
  readonly version: string;
  readonly metricType: ImpactMetricType;
  readonly name: string;
  readonly unit: string;
  readonly conversionFactor: number;
  readonly formulaDescription: string;
  readonly assumptions: readonly string[];
  readonly effectiveFrom: string;
  readonly deprecatedAt?: string;
}

export interface ImpactRecord {
  readonly schemaVersion: typeof IMPACT_RECORD_SCHEMA_VERSION;
  readonly recordId: string;
  readonly campaignId: string;
  readonly metricType: ImpactMetricType;
  readonly rawInputValue: number;
  readonly reportedValue: number;
  readonly unit: string;
  readonly methodologyId: string;
  readonly methodologyVersion: string;
  /** Frozen copy of the methodology used at recording time. */
  readonly methodologySnapshot: MethodologyDefinition;
  readonly geographicScope: GeographicScope;
  readonly measurementDate: string;
  readonly uncertainty: UncertaintyMetadata;
  readonly recordedAt: string;
  readonly migratedFromLegacy?: boolean;
}

export interface LegacyImpactRecordV1 {
  readonly schemaVersion?: typeof LEGACY_IMPACT_RECORD_SCHEMA_VERSION;
  readonly recordId: string;
  readonly campaignId: string;
  readonly metricType: ImpactMetricType;
  readonly reportedValue: number;
  readonly unit: string;
  readonly measurementDate: string;
  readonly recordedAt: string;
}

export interface RecordImpactInput {
  readonly recordId: string;
  readonly campaignId: string;
  readonly metricType: ImpactMetricType;
  readonly rawInputValue: number;
  readonly methodologyId: string;
  readonly methodologyVersion: string;
  readonly geographicScope: GeographicScope;
  readonly measurementDate: string;
  readonly uncertainty: UncertaintyMetadata;
}

export interface RecalculationPreview {
  readonly recordId: string;
  readonly originalMethodologyVersion: string;
  readonly targetMethodologyVersion: string;
  readonly originalReportedValue: number;
  readonly previewReportedValue: number;
  readonly delta: number;
}

export type MethodologyClock = () => Date;

function methodologyKey(methodologyId: string, version: string): string {
  return `${methodologyId}@${version}`;
}

function validateGeographicScope(scope: GeographicScope): void {
  if (!scope.countryCode.trim() || !scope.regionCode.trim()) {
    throw new EcologicalMethodologyError(
      "INVALID_IMPACT_RECORD",
      "geographicScope requires countryCode and regionCode",
    );
  }
  if (scope.boundingBox) {
    const { minLat, maxLat, minLon, maxLon } = scope.boundingBox;
    if (
      minLat < -90 ||
      maxLat > 90 ||
      minLat > maxLat ||
      minLon < -180 ||
      maxLon > 180 ||
      minLon > maxLon
    ) {
      throw new EcologicalMethodologyError(
        "INVALID_IMPACT_RECORD",
        "Invalid geographic boundingBox coordinates",
      );
    }
  }
}

function validateUncertainty(
  uncertainty: UncertaintyMetadata,
  reportedValue: number,
): void {
  if (
    uncertainty.confidenceLevelPct <= 0 ||
    uncertainty.confidenceLevelPct > 100
  ) {
    throw new EcologicalMethodologyError(
      "INVALID_IMPACT_RECORD",
      "confidenceLevelPct must be in (0, 100]",
    );
  }
  if (uncertainty.lowerBound > uncertainty.upperBound) {
    throw new EcologicalMethodologyError(
      "INVALID_IMPACT_RECORD",
      "uncertainty.lowerBound cannot exceed upperBound",
    );
  }
  if (
    reportedValue < uncertainty.lowerBound ||
    reportedValue > uncertainty.upperBound
  ) {
    throw new EcologicalMethodologyError(
      "INVALID_IMPACT_RECORD",
      "reportedValue must fall within [uncertainty.lowerBound, uncertainty.upperBound]",
    );
  }
}

export class EcologicalMethodologyRegistry {
  private readonly methodologies = new Map<string, MethodologyDefinition>();
  private readonly records = new Map<string, ImpactRecord>();
  private readonly clock: MethodologyClock;

  constructor(clock: MethodologyClock = () => new Date()) {
    this.clock = clock;
  }

  public registerMethodology(def: MethodologyDefinition): MethodologyDefinition {
    if (
      !def.methodologyId.trim() ||
      !def.version.trim() ||
      !def.name.trim() ||
      !def.unit.trim()
    ) {
      throw new EcologicalMethodologyError(
        "INVALID_METHODOLOGY",
        "methodologyId, version, name, and unit are required",
      );
    }
    if (!Number.isFinite(def.conversionFactor) || def.conversionFactor <= 0) {
      throw new EcologicalMethodologyError(
        "INVALID_METHODOLOGY",
        "conversionFactor must be a positive finite number",
      );
    }
    if (Number.isNaN(Date.parse(def.effectiveFrom))) {
      throw new EcologicalMethodologyError(
        "INVALID_METHODOLOGY",
        `Invalid effectiveFrom timestamp: ${def.effectiveFrom}`,
      );
    }

    const key = methodologyKey(def.methodologyId, def.version);
    if (this.methodologies.has(key)) {
      throw new EcologicalMethodologyError(
        "DUPLICATE_METHODOLOGY",
        `Methodology ${key} is already registered and immutable`,
      );
    }

    const frozen: MethodologyDefinition = {
      ...def,
      assumptions: [...def.assumptions],
    };
    this.methodologies.set(key, frozen);
    return frozen;
  }

  public getMethodology(
    methodologyId: string,
    version: string,
  ): MethodologyDefinition {
    const found = this.methodologies.get(
      methodologyKey(methodologyId, version),
    );
    if (!found) {
      throw new EcologicalMethodologyError(
        "METHODOLOGY_NOT_FOUND",
        `Methodology ${methodologyId}@${version} not found`,
      );
    }
    return found;
  }

  public recordImpact(input: RecordImpactInput): ImpactRecord {
    if (!input.recordId.trim() || !input.campaignId.trim()) {
      throw new EcologicalMethodologyError(
        "INVALID_IMPACT_RECORD",
        "recordId and campaignId are required",
      );
    }
    if (this.records.has(input.recordId)) {
      throw new EcologicalMethodologyError(
        "DUPLICATE_RECORD",
        `Impact record ${input.recordId} already exists`,
      );
    }
    if (!Number.isFinite(input.rawInputValue) || input.rawInputValue < 0) {
      throw new EcologicalMethodologyError(
        "INVALID_IMPACT_RECORD",
        "rawInputValue must be a non-negative finite number",
      );
    }
    if (Number.isNaN(Date.parse(input.measurementDate))) {
      throw new EcologicalMethodologyError(
        "INVALID_IMPACT_RECORD",
        `Invalid measurementDate: ${input.measurementDate}`,
      );
    }

    const methodology = this.getMethodology(
      input.methodologyId,
      input.methodologyVersion,
    );
    if (methodology.metricType !== input.metricType) {
      throw new EcologicalMethodologyError(
        "UNIT_MISMATCH",
        `Methodology ${methodology.methodologyId}@${methodology.version} is for ${methodology.metricType}, not ${input.metricType}`,
      );
    }

    validateGeographicScope(input.geographicScope);
    const reportedValue = Number(
      (input.rawInputValue * methodology.conversionFactor).toFixed(6),
    );
    validateUncertainty(input.uncertainty, reportedValue);

    const record: ImpactRecord = {
      schemaVersion: IMPACT_RECORD_SCHEMA_VERSION,
      recordId: input.recordId,
      campaignId: input.campaignId,
      metricType: input.metricType,
      rawInputValue: input.rawInputValue,
      reportedValue,
      unit: methodology.unit,
      methodologyId: methodology.methodologyId,
      methodologyVersion: methodology.version,
      methodologySnapshot: {
        ...methodology,
        assumptions: [...methodology.assumptions],
      },
      geographicScope: {
        ...input.geographicScope,
        boundingBox: input.geographicScope.boundingBox
          ? { ...input.geographicScope.boundingBox }
          : undefined,
      },
      measurementDate: input.measurementDate,
      uncertainty: { ...input.uncertainty },
      recordedAt: this.clock().toISOString(),
    };

    this.records.set(record.recordId, record);
    return record;
  }

  public getImpactRecord(recordId: string): ImpactRecord {
    const record = this.records.get(recordId);
    if (!record) {
      throw new EcologicalMethodologyError(
        "RECORD_NOT_FOUND",
        `Impact record ${recordId} not found`,
      );
    }
    return record;
  }

  /**
   * Migrates a legacy v1 impact record into v2 format without recalculating
   * or altering its historical reportedValue.
   */
  public migrateLegacyImpactRecord(
    legacy: LegacyImpactRecordV1,
    fallback: {
      methodologyId: string;
      methodologyVersion: string;
      geographicScope: GeographicScope;
      uncertainty: UncertaintyMetadata;
    },
  ): ImpactRecord {
    if (this.records.has(legacy.recordId)) {
      throw new EcologicalMethodologyError(
        "DUPLICATE_RECORD",
        `Impact record ${legacy.recordId} already exists`,
      );
    }

    const methodology = this.getMethodology(
      fallback.methodologyId,
      fallback.methodologyVersion,
    );
    if (methodology.unit !== legacy.unit) {
      throw new EcologicalMethodologyError(
        "UNIT_MISMATCH",
        `Legacy record unit "${legacy.unit}" does not match methodology unit "${methodology.unit}"`,
      );
    }

    validateGeographicScope(fallback.geographicScope);
    validateUncertainty(fallback.uncertainty, legacy.reportedValue);

    const migrated: ImpactRecord = {
      schemaVersion: IMPACT_RECORD_SCHEMA_VERSION,
      recordId: legacy.recordId,
      campaignId: legacy.campaignId,
      metricType: legacy.metricType,
      rawInputValue: legacy.reportedValue,
      reportedValue: legacy.reportedValue,
      unit: legacy.unit,
      methodologyId: methodology.methodologyId,
      methodologyVersion: methodology.version,
      methodologySnapshot: {
        ...methodology,
        assumptions: [...methodology.assumptions],
      },
      geographicScope: { ...fallback.geographicScope },
      measurementDate: legacy.measurementDate,
      uncertainty: { ...fallback.uncertainty },
      recordedAt: legacy.recordedAt,
      migratedFromLegacy: true,
    };

    this.records.set(migrated.recordId, migrated);
    return migrated;
  }

  /**
   * Non-mutating preview of what a historical record would produce under a
   * different methodology version. Never modifies the stored record.
   */
  public previewRecalculation(
    recordId: string,
    targetMethodologyId: string,
    targetVersion: string,
  ): RecalculationPreview {
    const record = this.getImpactRecord(recordId);
    const target = this.getMethodology(targetMethodologyId, targetVersion);
    if (target.metricType !== record.metricType) {
      throw new EcologicalMethodologyError(
        "UNIT_MISMATCH",
        `Target methodology metricType ${target.metricType} does not match record metricType ${record.metricType}`,
      );
    }

    const previewReportedValue = Number(
      (record.rawInputValue * target.conversionFactor).toFixed(6),
    );
    return {
      recordId: record.recordId,
      originalMethodologyVersion: record.methodologyVersion,
      targetMethodologyVersion: target.version,
      originalReportedValue: record.reportedValue,
      previewReportedValue,
      delta: Number((previewReportedValue - record.reportedValue).toFixed(6)),
    };
  }
}
