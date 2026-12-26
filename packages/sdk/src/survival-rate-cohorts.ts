/**
 * Survival-rate cohorts for planted-tree outcome tracking (issue #345).
 *
 * Tracks survival over time by planting cohort with explicit denominators,
 * scheduled observation windows, sampled vs. census counts, evidence
 * provenance, append-only cohort corrections, and clear distinction between
 * measured and estimated survival.
 */

export const SURVIVAL_COHORT_SCHEMA_VERSION = "1.0.0" as const;

export type SurvivalCohortErrorCode =
  | "INVALID_COHORT"
  | "COHORT_NOT_FOUND"
  | "DUPLICATE_COHORT"
  | "INVALID_OBSERVATION"
  | "WINDOW_NOT_FOUND"
  | "DUPLICATE_OBSERVATION"
  | "INVALID_CORRECTION"
  | "DENOMINATOR_VIOLATION";

export class SurvivalCohortError extends Error {
  public readonly code: SurvivalCohortErrorCode;

  constructor(code: SurvivalCohortErrorCode, message: string) {
    super(message);
    this.name = "SurvivalCohortError";
    this.code = code;
  }
}

export function isSurvivalCohortError(
  err: unknown,
): err is SurvivalCohortError {
  return err instanceof SurvivalCohortError;
}

export type SamplingMethod =
  | "census"
  | "stratified_sample"
  | "random_plot_sample";

export type WindowObservationStatus =
  | "measured"
  | "estimated"
  | "missing"
  | "pending";

export type SurvivalBasis = "measured" | "estimated" | "unobserved";

export interface EvidenceProvenance {
  readonly sourceType: "field_survey" | "partner_audit" | "community_report";
  readonly collectorId: string;
  readonly evidenceUri: string;
  readonly contentDigest: string;
  readonly capturedAt: string;
}

export interface ObservationWindowDefinition {
  readonly windowId: string;
  readonly label: string;
  readonly dueAt: string;
  readonly gracePeriodEndAt: string;
}

export interface CohortObservation {
  readonly observationId: string;
  readonly cohortId: string;
  readonly windowId: string;
  readonly observedAt: string;
  readonly samplingMethod: SamplingMethod;
  /** Number of trees inspected in this observation (the sample denominator). */
  readonly sampledCount: number;
  /** Number of inspected trees confirmed alive. */
  readonly survivingCount: number;
  /** Cohort planted denominator effective at observation time. */
  readonly cohortDenominatorAtObservation: number;
  readonly survivalRate: number;
  readonly basis: "measured" | "estimated";
  readonly samplingCoverageRatio: number;
  readonly evidenceProvenance: EvidenceProvenance;
  readonly notes?: string;
}

export interface CohortCorrection {
  readonly correctionId: string;
  readonly cohortId: string;
  readonly correctedAt: string;
  readonly correctedBy: string;
  readonly reason: string;
  readonly previousPlantedCount: number;
  readonly revisedPlantedCount: number;
  readonly evidenceRef: string;
}

export interface PlantingCohort {
  readonly schemaVersion: typeof SURVIVAL_COHORT_SCHEMA_VERSION;
  readonly cohortId: string;
  readonly campaignId: string;
  readonly species: string;
  readonly siteId: string;
  readonly plantedAt: string;
  /** Original denominator recorded at planting time. */
  readonly initialPlantedCount: number;
  /** Current denominator after any append-only corrections. */
  readonly effectivePlantedCount: number;
  readonly scheduledWindows: readonly ObservationWindowDefinition[];
  readonly provenance: EvidenceProvenance;
  readonly observations: readonly CohortObservation[];
  readonly corrections: readonly CohortCorrection[];
  readonly createdAt: string;
}

export interface CreateCohortInput {
  readonly cohortId: string;
  readonly campaignId: string;
  readonly species: string;
  readonly siteId: string;
  readonly plantedAt: string;
  readonly initialPlantedCount: number;
  readonly scheduledWindows: readonly ObservationWindowDefinition[];
  readonly provenance: EvidenceProvenance;
}

export interface RecordObservationInput {
  readonly observationId: string;
  readonly cohortId: string;
  readonly windowId: string;
  readonly observedAt: string;
  readonly samplingMethod: SamplingMethod;
  readonly sampledCount: number;
  readonly survivingCount: number;
  readonly evidenceProvenance: EvidenceProvenance;
  readonly notes?: string;
}

export interface ApplyCohortCorrectionInput {
  readonly correctionId: string;
  readonly cohortId: string;
  readonly correctedBy: string;
  readonly reason: string;
  readonly revisedPlantedCount: number;
  readonly evidenceRef: string;
}

export interface WindowStatusEntry {
  readonly windowId: string;
  readonly label: string;
  readonly dueAt: string;
  readonly gracePeriodEndAt: string;
  readonly status: WindowObservationStatus;
  readonly observationId?: string;
  readonly survivalRate?: number;
  readonly sampledCount?: number;
  readonly survivingCount?: number;
}

export interface CohortSurvivalSummary {
  readonly cohortId: string;
  readonly campaignId: string;
  readonly evaluatedAt: string;
  readonly initialPlantedCount: number;
  readonly effectivePlantedCount: number;
  readonly latestBasis: SurvivalBasis;
  /** Populated only when the latest observation is a full census. */
  readonly measuredSurvivalRate: number | null;
  /** Populated only when the latest observation is a partial sample. */
  readonly estimatedSurvivalRate: number | null;
  /** Projected surviving trees using the latest survival rate and effective denominator. */
  readonly projectedSurvivingTrees: number | null;
  readonly latestSamplingCoverageRatio: number | null;
  readonly missingWindowIds: readonly string[];
  readonly windowStatuses: readonly WindowStatusEntry[];
  readonly correctionCount: number;
}

function assertNonEmpty(
  value: string,
  code: SurvivalCohortErrorCode,
  field: string,
): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SurvivalCohortError(code, `${field} must be a non-empty string`);
  }
}

function assertValidIsoDate(
  value: string,
  code: SurvivalCohortErrorCode,
  field: string,
): number {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) {
    throw new SurvivalCohortError(
      code,
      `${field} must be a valid ISO-8601 date string`,
    );
  }
  return ts;
}

function assertPositiveInteger(
  value: number,
  code: SurvivalCohortErrorCode,
  field: string,
): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new SurvivalCohortError(code, `${field} must be a positive integer`);
  }
}

function validateProvenance(
  provenance: EvidenceProvenance,
  code: SurvivalCohortErrorCode,
): void {
  assertNonEmpty(provenance.collectorId, code, "provenance.collectorId");
  assertNonEmpty(provenance.evidenceUri, code, "provenance.evidenceUri");
  assertNonEmpty(provenance.contentDigest, code, "provenance.contentDigest");
  assertValidIsoDate(provenance.capturedAt, code, "provenance.capturedAt");
}

function roundRatio(numerator: number, denominator: number): number {
  return Math.round((numerator / denominator) * 1_000_000) / 1_000_000;
}

export class SurvivalCohortTracker {
  private readonly cohorts = new Map<string, PlantingCohort>();
  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  public createCohort(input: CreateCohortInput): PlantingCohort {
    assertNonEmpty(input.cohortId, "INVALID_COHORT", "cohortId");
    assertNonEmpty(input.campaignId, "INVALID_COHORT", "campaignId");
    assertNonEmpty(input.species, "INVALID_COHORT", "species");
    assertNonEmpty(input.siteId, "INVALID_COHORT", "siteId");
    const plantedTs = assertValidIsoDate(
      input.plantedAt,
      "INVALID_COHORT",
      "plantedAt",
    );
    assertPositiveInteger(
      input.initialPlantedCount,
      "INVALID_COHORT",
      "initialPlantedCount",
    );
    validateProvenance(input.provenance, "INVALID_COHORT");

    if (this.cohorts.has(input.cohortId)) {
      throw new SurvivalCohortError(
        "DUPLICATE_COHORT",
        `Cohort ${input.cohortId} already exists`,
      );
    }

    if (!input.scheduledWindows || input.scheduledWindows.length === 0) {
      throw new SurvivalCohortError(
        "INVALID_COHORT",
        "At least one scheduled observation window is required",
      );
    }

    const seenWindowIds = new Set<string>();
    const validatedWindows: ObservationWindowDefinition[] = [];
    for (const win of input.scheduledWindows) {
      assertNonEmpty(win.windowId, "INVALID_COHORT", "windowId");
      assertNonEmpty(win.label, "INVALID_COHORT", "window.label");
      const dueTs = assertValidIsoDate(win.dueAt, "INVALID_COHORT", "dueAt");
      const graceTs = assertValidIsoDate(
        win.gracePeriodEndAt,
        "INVALID_COHORT",
        "gracePeriodEndAt",
      );
      if (dueTs < plantedTs) {
        throw new SurvivalCohortError(
          "INVALID_COHORT",
          `Observation window ${win.windowId} dueAt cannot precede plantedAt`,
        );
      }
      if (graceTs < dueTs) {
        throw new SurvivalCohortError(
          "INVALID_COHORT",
          `Observation window ${win.windowId} gracePeriodEndAt cannot precede dueAt`,
        );
      }
      if (seenWindowIds.has(win.windowId)) {
        throw new SurvivalCohortError(
          "INVALID_COHORT",
          `Duplicate observation window ${win.windowId}`,
        );
      }
      seenWindowIds.add(win.windowId);
      validatedWindows.push({ ...win });
    }

    const cohort: PlantingCohort = {
      schemaVersion: SURVIVAL_COHORT_SCHEMA_VERSION,
      cohortId: input.cohortId,
      campaignId: input.campaignId,
      species: input.species,
      siteId: input.siteId,
      plantedAt: input.plantedAt,
      initialPlantedCount: input.initialPlantedCount,
      effectivePlantedCount: input.initialPlantedCount,
      scheduledWindows: Object.freeze(validatedWindows),
      provenance: Object.freeze({ ...input.provenance }),
      observations: Object.freeze([]),
      corrections: Object.freeze([]),
      createdAt: this.now().toISOString(),
    };

    this.cohorts.set(cohort.cohortId, cohort);
    return cohort;
  }

  public getCohort(cohortId: string): PlantingCohort {
    const cohort = this.cohorts.get(cohortId);
    if (!cohort) {
      throw new SurvivalCohortError(
        "COHORT_NOT_FOUND",
        `Cohort ${cohortId} not found`,
      );
    }
    return cohort;
  }

  public listCohortsByCampaign(campaignId: string): readonly PlantingCohort[] {
    return Array.from(this.cohorts.values()).filter(
      (c) => c.campaignId === campaignId,
    );
  }

  public recordObservation(input: RecordObservationInput): CohortObservation {
    assertNonEmpty(input.observationId, "INVALID_OBSERVATION", "observationId");
    assertNonEmpty(input.cohortId, "INVALID_OBSERVATION", "cohortId");
    assertNonEmpty(input.windowId, "INVALID_OBSERVATION", "windowId");
    const observedTs = assertValidIsoDate(
      input.observedAt,
      "INVALID_OBSERVATION",
      "observedAt",
    );
    assertPositiveInteger(
      input.sampledCount,
      "INVALID_OBSERVATION",
      "sampledCount",
    );
    if (!Number.isInteger(input.survivingCount) || input.survivingCount < 0) {
      throw new SurvivalCohortError(
        "INVALID_OBSERVATION",
        "survivingCount must be a non-negative integer",
      );
    }
    if (input.survivingCount > input.sampledCount) {
      throw new SurvivalCohortError(
        "DENOMINATOR_VIOLATION",
        `survivingCount (${input.survivingCount}) cannot exceed sampledCount (${input.sampledCount})`,
      );
    }
    validateProvenance(input.evidenceProvenance, "INVALID_OBSERVATION");

    const cohort = this.getCohort(input.cohortId);

    if (observedTs < Date.parse(cohort.plantedAt)) {
      throw new SurvivalCohortError(
        "INVALID_OBSERVATION",
        "observedAt cannot precede cohort plantedAt",
      );
    }

    const windowDef = cohort.scheduledWindows.find(
      (w) => w.windowId === input.windowId,
    );
    if (!windowDef) {
      throw new SurvivalCohortError(
        "WINDOW_NOT_FOUND",
        `Window ${input.windowId} is not scheduled for cohort ${input.cohortId}`,
      );
    }

    if (
      cohort.observations.some(
        (o) =>
          o.observationId === input.observationId ||
          o.windowId === input.windowId,
      )
    ) {
      throw new SurvivalCohortError(
        "DUPLICATE_OBSERVATION",
        `Observation already recorded for window ${input.windowId} or id ${input.observationId}`,
      );
    }

    if (input.sampledCount > cohort.effectivePlantedCount) {
      throw new SurvivalCohortError(
        "DENOMINATOR_VIOLATION",
        `sampledCount (${input.sampledCount}) cannot exceed cohort effectivePlantedCount (${cohort.effectivePlantedCount})`,
      );
    }

    if (
      input.samplingMethod === "census" &&
      input.sampledCount !== cohort.effectivePlantedCount
    ) {
      throw new SurvivalCohortError(
        "DENOMINATOR_VIOLATION",
        `Census observation sampledCount (${input.sampledCount}) must equal effectivePlantedCount (${cohort.effectivePlantedCount})`,
      );
    }

    const isFullCensus =
      input.samplingMethod === "census" &&
      input.sampledCount === cohort.effectivePlantedCount;

    const observation: CohortObservation = Object.freeze({
      observationId: input.observationId,
      cohortId: input.cohortId,
      windowId: input.windowId,
      observedAt: input.observedAt,
      samplingMethod: input.samplingMethod,
      sampledCount: input.sampledCount,
      survivingCount: input.survivingCount,
      cohortDenominatorAtObservation: cohort.effectivePlantedCount,
      survivalRate: roundRatio(input.survivingCount, input.sampledCount),
      basis: isFullCensus ? "measured" : "estimated",
      samplingCoverageRatio: roundRatio(
        input.sampledCount,
        cohort.effectivePlantedCount,
      ),
      evidenceProvenance: Object.freeze({ ...input.evidenceProvenance }),
      notes: input.notes,
    });

    const updated: PlantingCohort = {
      ...cohort,
      observations: Object.freeze([...cohort.observations, observation]),
    };
    this.cohorts.set(cohort.cohortId, updated);
    return observation;
  }

  public applyCohortCorrection(
    input: ApplyCohortCorrectionInput,
  ): CohortCorrection {
    assertNonEmpty(input.correctionId, "INVALID_CORRECTION", "correctionId");
    assertNonEmpty(input.cohortId, "INVALID_CORRECTION", "cohortId");
    assertNonEmpty(input.correctedBy, "INVALID_CORRECTION", "correctedBy");
    assertNonEmpty(input.reason, "INVALID_CORRECTION", "reason");
    assertNonEmpty(input.evidenceRef, "INVALID_CORRECTION", "evidenceRef");
    assertPositiveInteger(
      input.revisedPlantedCount,
      "INVALID_CORRECTION",
      "revisedPlantedCount",
    );

    const cohort = this.getCohort(input.cohortId);

    if (cohort.corrections.some((c) => c.correctionId === input.correctionId)) {
      throw new SurvivalCohortError(
        "INVALID_CORRECTION",
        `Correction ${input.correctionId} already exists`,
      );
    }

    if (input.revisedPlantedCount === cohort.effectivePlantedCount) {
      throw new SurvivalCohortError(
        "INVALID_CORRECTION",
        "revisedPlantedCount must differ from current effectivePlantedCount",
      );
    }

    const maxSampled = cohort.observations.reduce(
      (max, obs) => Math.max(max, obs.sampledCount),
      0,
    );
    if (input.revisedPlantedCount < maxSampled) {
      throw new SurvivalCohortError(
        "DENOMINATOR_VIOLATION",
        `revisedPlantedCount (${input.revisedPlantedCount}) cannot be smaller than previously sampled count (${maxSampled})`,
      );
    }

    const correction: CohortCorrection = Object.freeze({
      correctionId: input.correctionId,
      cohortId: input.cohortId,
      correctedAt: this.now().toISOString(),
      correctedBy: input.correctedBy,
      reason: input.reason,
      previousPlantedCount: cohort.effectivePlantedCount,
      revisedPlantedCount: input.revisedPlantedCount,
      evidenceRef: input.evidenceRef,
    });

    const updated: PlantingCohort = {
      ...cohort,
      effectivePlantedCount: input.revisedPlantedCount,
      corrections: Object.freeze([...cohort.corrections, correction]),
    };
    this.cohorts.set(cohort.cohortId, updated);
    return correction;
  }

  public getSurvivalSummary(
    cohortId: string,
    asOf: Date = this.now(),
  ): CohortSurvivalSummary {
    const cohort = this.getCohort(cohortId);
    const asOfTs = asOf.getTime();

    const obsByWindow = new Map<string, CohortObservation>();
    for (const obs of cohort.observations) {
      obsByWindow.set(obs.windowId, obs);
    }

    const missingWindowIds: string[] = [];
    const windowStatuses: WindowStatusEntry[] = cohort.scheduledWindows.map(
      (win) => {
        const obs = obsByWindow.get(win.windowId);
        if (obs) {
          return {
            windowId: win.windowId,
            label: win.label,
            dueAt: win.dueAt,
            gracePeriodEndAt: win.gracePeriodEndAt,
            status: obs.basis,
            observationId: obs.observationId,
            survivalRate: obs.survivalRate,
            sampledCount: obs.sampledCount,
            survivingCount: obs.survivingCount,
          };
        }
        const isOverdue = asOfTs > Date.parse(win.gracePeriodEndAt);
        if (isOverdue) {
          missingWindowIds.push(win.windowId);
        }
        return {
          windowId: win.windowId,
          label: win.label,
          dueAt: win.dueAt,
          gracePeriodEndAt: win.gracePeriodEndAt,
          status: isOverdue ? "missing" : "pending",
        };
      },
    );

    const sortedObservations = [...cohort.observations].sort(
      (a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
    );
    const latest = sortedObservations[0];

    let latestBasis: SurvivalBasis = "unobserved";
    let measuredSurvivalRate: number | null = null;
    let estimatedSurvivalRate: number | null = null;
    let projectedSurvivingTrees: number | null = null;
    let latestSamplingCoverageRatio: number | null = null;

    if (latest) {
      const stillFullCensus =
        latest.samplingMethod === "census" &&
        latest.sampledCount === cohort.effectivePlantedCount;
      latestBasis = stillFullCensus ? "measured" : "estimated";
      latestSamplingCoverageRatio = roundRatio(
        latest.sampledCount,
        cohort.effectivePlantedCount,
      );
      if (stillFullCensus) {
        measuredSurvivalRate = latest.survivalRate;
        projectedSurvivingTrees = latest.survivingCount;
      } else {
        estimatedSurvivalRate = latest.survivalRate;
        projectedSurvivingTrees = Math.round(
          latest.survivalRate * cohort.effectivePlantedCount,
        );
      }
    }

    return {
      cohortId: cohort.cohortId,
      campaignId: cohort.campaignId,
      evaluatedAt: asOf.toISOString(),
      initialPlantedCount: cohort.initialPlantedCount,
      effectivePlantedCount: cohort.effectivePlantedCount,
      latestBasis,
      measuredSurvivalRate,
      estimatedSurvivalRate,
      projectedSurvivingTrees,
      latestSamplingCoverageRatio,
      missingWindowIds: Object.freeze(missingWindowIds),
      windowStatuses: Object.freeze(windowStatuses),
      correctionCount: cohort.corrections.length,
    };
  }
}
