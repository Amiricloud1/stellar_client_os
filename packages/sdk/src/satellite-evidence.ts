/**
 * Satellite-observation evidence references for campaign verification (issue #347).
 *
 * Allows provider-neutral remote-sensing observations to supplement field
 * verification while preserving source/resolution limitations and keeping
 * remote observations strictly distinct from human approval.
 */

export const SATELLITE_EVIDENCE_SCHEMA_VERSION = "1.0.0" as const;

export type SatelliteEvidenceErrorCode =
  | "INVALID_OBSERVATION"
  | "DUPLICATE_OBSERVATION"
  | "OBSERVATION_NOT_FOUND"
  | "INVALID_DIGEST"
  | "INVALID_RESOLUTION"
  | "HUMAN_APPROVAL_REQUIRED"
  | "INVALID_VERIFICATION_CLAIM";

export class SatelliteEvidenceError extends Error {
  public readonly code: SatelliteEvidenceErrorCode;

  constructor(code: SatelliteEvidenceErrorCode, message: string) {
    super(message);
    this.name = "SatelliteEvidenceError";
    this.code = code;
  }
}

export function isSatelliteEvidenceError(
  err: unknown,
): err is SatelliteEvidenceError {
  return err instanceof SatelliteEvidenceError;
}

export type SatelliteAvailabilityStatus =
  | "available"
  | "unavailable"
  | "degraded";

export interface SatelliteObservationReference {
  readonly schemaVersion: typeof SATELLITE_EVIDENCE_SCHEMA_VERSION;
  readonly observationId: string;
  readonly campaignId: string;
  /** Provider-neutral identifier (e.g. "sentinel-2", "landsat-9", "planetscope"). */
  readonly provider: string;
  readonly sceneId: string;
  readonly capturedAt: string;
  readonly retrievedAt: string;
  /** Ground sample distance in meters. */
  readonly spatialResolutionMeters: number;
  /** Cloud cover percentage in [0, 100]. */
  readonly cloudCoverPct: number;
  /** SHA-256 integrity digest of the referenced scene/product metadata. */
  readonly integrityDigest: string;
  readonly availabilityStatus: SatelliteAvailabilityStatus;
  readonly unavailableReason?: string;
  /** Optional derived canopy cover percentage in [0, 100]. */
  readonly canopyCoverPct?: number;
  /** Optional NDVI change relative to baseline in [-2, 2]. */
  readonly ndviDelta?: number;
  /** Explicit source and resolution limitations preserved for auditors. */
  readonly limitations: readonly string[];
}

export interface RegisterSatelliteObservationInput {
  readonly observationId: string;
  readonly campaignId: string;
  readonly provider: string;
  readonly sceneId: string;
  readonly capturedAt: string;
  readonly retrievedAt: string;
  readonly spatialResolutionMeters: number;
  readonly cloudCoverPct: number;
  readonly integrityDigest: string;
  readonly availabilityStatus: SatelliteAvailabilityStatus;
  readonly unavailableReason?: string;
  readonly canopyCoverPct?: number;
  readonly ndviDelta?: number;
  readonly limitations?: readonly string[];
}

export interface SatelliteFreshnessPolicy {
  /** Maximum age of scene capture in days before considered stale. */
  readonly maxAgeDays: number;
  /** Maximum acceptable cloud cover percentage. */
  readonly maxCloudCoverPct: number;
  /** Maximum acceptable ground sample distance in meters. */
  readonly maxResolutionMeters: number;
  /** Maximum canopy cover divergence (percentage points) before flagging contradiction. */
  readonly maxCanopyDivergencePct: number;
}

export const DEFAULT_SATELLITE_FRESHNESS_POLICY: SatelliteFreshnessPolicy = {
  maxAgeDays: 30,
  maxCloudCoverPct: 25,
  maxResolutionMeters: 10,
  maxCanopyDivergencePct: 20,
};

export interface FieldVerificationClaim {
  readonly claimId: string;
  readonly campaignId: string;
  readonly reportedCanopyCoverPct?: number;
  readonly verifierId?: string;
  readonly verifiedAt?: string;
  /** Explicit human approval flag; satellite data can never set this to true. */
  readonly humanApproved: boolean;
}

export interface SatelliteObservationAssessment {
  readonly observationId: string;
  readonly campaignId: string;
  readonly evaluatedAt: string;
  readonly isStale: boolean;
  readonly isUnavailable: boolean;
  readonly isResolutionLimited: boolean;
  readonly isCloudObscured: boolean;
  readonly isContradictory: boolean;
  readonly contradictionDetails: readonly string[];
  readonly warnings: readonly string[];
  readonly canSupplementVerification: boolean;
  /** Always false: remote observations never constitute human approval. */
  readonly grantsHumanApproval: false;
}

export interface CampaignVerificationBundle {
  readonly campaignId: string;
  readonly claimId: string;
  readonly humanApproval: {
    readonly approved: boolean;
    readonly verifierId?: string;
    readonly verifiedAt?: string;
  };
  readonly satelliteEvidence: {
    readonly observationCount: number;
    readonly usableObservationIds: readonly string[];
    readonly staleObservationIds: readonly string[];
    readonly unavailableObservationIds: readonly string[];
    readonly contradictoryObservationIds: readonly string[];
    readonly assessments: readonly SatelliteObservationAssessment[];
  };
  readonly requiresHumanReview: boolean;
}

const SHA256_REGEX = /^(sha256:)?[a-f0-9]{64}$/i;

function assertNonEmpty(
  value: string,
  code: SatelliteEvidenceErrorCode,
  field: string,
): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SatelliteEvidenceError(code, `${field} must be a non-empty string`);
  }
}

function assertValidIsoDate(
  value: string,
  code: SatelliteEvidenceErrorCode,
  field: string,
): number {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) {
    throw new SatelliteEvidenceError(
      code,
      `${field} must be a valid ISO-8601 date string`,
    );
  }
  return ts;
}

export class SatelliteEvidenceRegistry {
  private readonly observations = new Map<
    string,
    SatelliteObservationReference
  >();
  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  public registerObservation(
    input: RegisterSatelliteObservationInput,
  ): SatelliteObservationReference {
    assertNonEmpty(input.observationId, "INVALID_OBSERVATION", "observationId");
    assertNonEmpty(input.campaignId, "INVALID_OBSERVATION", "campaignId");
    assertNonEmpty(input.provider, "INVALID_OBSERVATION", "provider");
    assertNonEmpty(input.sceneId, "INVALID_OBSERVATION", "sceneId");

    const capturedTs = assertValidIsoDate(
      input.capturedAt,
      "INVALID_OBSERVATION",
      "capturedAt",
    );
    const retrievedTs = assertValidIsoDate(
      input.retrievedAt,
      "INVALID_OBSERVATION",
      "retrievedAt",
    );

    if (retrievedTs < capturedTs) {
      throw new SatelliteEvidenceError(
        "INVALID_OBSERVATION",
        "retrievedAt cannot precede capturedAt",
      );
    }

    if (
      !Number.isFinite(input.spatialResolutionMeters) ||
      input.spatialResolutionMeters <= 0
    ) {
      throw new SatelliteEvidenceError(
        "INVALID_RESOLUTION",
        "spatialResolutionMeters must be a positive number",
      );
    }

    if (
      !Number.isFinite(input.cloudCoverPct) ||
      input.cloudCoverPct < 0 ||
      input.cloudCoverPct > 100
    ) {
      throw new SatelliteEvidenceError(
        "INVALID_OBSERVATION",
        "cloudCoverPct must be between 0 and 100",
      );
    }

    if (!SHA256_REGEX.test(input.integrityDigest)) {
      throw new SatelliteEvidenceError(
        "INVALID_DIGEST",
        "integrityDigest must be a valid SHA-256 hex digest",
      );
    }

    if (
      input.canopyCoverPct !== undefined &&
      (!Number.isFinite(input.canopyCoverPct) ||
        input.canopyCoverPct < 0 ||
        input.canopyCoverPct > 100)
    ) {
      throw new SatelliteEvidenceError(
        "INVALID_OBSERVATION",
        "canopyCoverPct must be between 0 and 100",
      );
    }

    if (
      input.ndviDelta !== undefined &&
      (!Number.isFinite(input.ndviDelta) ||
        input.ndviDelta < -2 ||
        input.ndviDelta > 2)
    ) {
      throw new SatelliteEvidenceError(
        "INVALID_OBSERVATION",
        "ndviDelta must be between -2 and 2",
      );
    }

    if (
      input.availabilityStatus === "unavailable" &&
      (!input.unavailableReason || input.unavailableReason.trim().length === 0)
    ) {
      throw new SatelliteEvidenceError(
        "INVALID_OBSERVATION",
        "unavailableReason is required when availabilityStatus is unavailable",
      );
    }

    if (this.observations.has(input.observationId)) {
      throw new SatelliteEvidenceError(
        "DUPLICATE_OBSERVATION",
        `Satellite observation ${input.observationId} already exists`,
      );
    }

    const record: SatelliteObservationReference = Object.freeze({
      schemaVersion: SATELLITE_EVIDENCE_SCHEMA_VERSION,
      observationId: input.observationId,
      campaignId: input.campaignId,
      provider: input.provider,
      sceneId: input.sceneId,
      capturedAt: input.capturedAt,
      retrievedAt: input.retrievedAt,
      spatialResolutionMeters: input.spatialResolutionMeters,
      cloudCoverPct: input.cloudCoverPct,
      integrityDigest: input.integrityDigest.toLowerCase(),
      availabilityStatus: input.availabilityStatus,
      unavailableReason: input.unavailableReason,
      canopyCoverPct: input.canopyCoverPct,
      ndviDelta: input.ndviDelta,
      limitations: Object.freeze([...(input.limitations ?? [])]),
    });

    this.observations.set(record.observationId, record);
    return record;
  }

  public getObservation(observationId: string): SatelliteObservationReference {
    const obs = this.observations.get(observationId);
    if (!obs) {
      throw new SatelliteEvidenceError(
        "OBSERVATION_NOT_FOUND",
        `Satellite observation ${observationId} not found`,
      );
    }
    return obs;
  }

  public listObservationsForCampaign(
    campaignId: string,
  ): readonly SatelliteObservationReference[] {
    return Array.from(this.observations.values()).filter(
      (o) => o.campaignId === campaignId,
    );
  }

  public assessObservation(
    observationId: string,
    policy: SatelliteFreshnessPolicy = DEFAULT_SATELLITE_FRESHNESS_POLICY,
    fieldClaim?: FieldVerificationClaim,
    asOf: Date = this.now(),
  ): SatelliteObservationAssessment {
    const obs = this.getObservation(observationId);
    const warnings: string[] = [];
    const contradictionDetails: string[] = [];

    const ageDays =
      (asOf.getTime() - Date.parse(obs.capturedAt)) / (1000 * 60 * 60 * 24);
    const isStale = ageDays > policy.maxAgeDays;
    if (isStale) {
      warnings.push(
        `Observation is stale (${Math.round(ageDays)}d > ${policy.maxAgeDays}d limit)`,
      );
    }

    const isUnavailable = obs.availabilityStatus === "unavailable";
    if (isUnavailable) {
      warnings.push(
        `Observation unavailable: ${obs.unavailableReason ?? "unknown reason"}`,
      );
    }

    const isResolutionLimited =
      obs.spatialResolutionMeters > policy.maxResolutionMeters;
    if (isResolutionLimited) {
      warnings.push(
        `Spatial resolution (${obs.spatialResolutionMeters}m) exceeds policy limit (${policy.maxResolutionMeters}m)`,
      );
    }

    const isCloudObscured = obs.cloudCoverPct > policy.maxCloudCoverPct;
    if (isCloudObscured) {
      warnings.push(
        `Cloud cover (${obs.cloudCoverPct}%) exceeds policy limit (${policy.maxCloudCoverPct}%)`,
      );
    }

    if (
      fieldClaim &&
      !isUnavailable &&
      fieldClaim.reportedCanopyCoverPct !== undefined &&
      obs.canopyCoverPct !== undefined
    ) {
      const divergence = Math.abs(
        fieldClaim.reportedCanopyCoverPct - obs.canopyCoverPct,
      );
      if (divergence > policy.maxCanopyDivergencePct) {
        contradictionDetails.push(
          `Canopy cover divergence of ${divergence}pp exceeds ${policy.maxCanopyDivergencePct}pp threshold (field=${fieldClaim.reportedCanopyCoverPct}%, satellite=${obs.canopyCoverPct}%)`,
        );
      }
    }

    const isContradictory = contradictionDetails.length > 0;
    const canSupplementVerification =
      !isUnavailable && !isStale && !isCloudObscured;

    return Object.freeze({
      observationId: obs.observationId,
      campaignId: obs.campaignId,
      evaluatedAt: asOf.toISOString(),
      isStale,
      isUnavailable,
      isResolutionLimited,
      isCloudObscured,
      isContradictory,
      contradictionDetails: Object.freeze(contradictionDetails),
      warnings: Object.freeze(warnings),
      canSupplementVerification,
      grantsHumanApproval: false as const,
    });
  }

  public buildVerificationBundle(
    fieldClaim: FieldVerificationClaim,
    policy: SatelliteFreshnessPolicy = DEFAULT_SATELLITE_FRESHNESS_POLICY,
    requireHumanApproval = false,
    asOf: Date = this.now(),
  ): CampaignVerificationBundle {
    assertNonEmpty(fieldClaim.claimId, "INVALID_VERIFICATION_CLAIM", "claimId");
    assertNonEmpty(
      fieldClaim.campaignId,
      "INVALID_VERIFICATION_CLAIM",
      "campaignId",
    );

    if (requireHumanApproval && !fieldClaim.humanApproved) {
      throw new SatelliteEvidenceError(
        "HUMAN_APPROVAL_REQUIRED",
        "Remote satellite observations cannot substitute for explicit human approval",
      );
    }

    const observations = this.listObservationsForCampaign(
      fieldClaim.campaignId,
    );
    const assessments = observations.map((obs) =>
      this.assessObservation(obs.observationId, policy, fieldClaim, asOf),
    );

    const usableObservationIds = assessments
      .filter((a) => a.canSupplementVerification && !a.isContradictory)
      .map((a) => a.observationId);
    const staleObservationIds = assessments
      .filter((a) => a.isStale)
      .map((a) => a.observationId);
    const unavailableObservationIds = assessments
      .filter((a) => a.isUnavailable)
      .map((a) => a.observationId);
    const contradictoryObservationIds = assessments
      .filter((a) => a.isContradictory)
      .map((a) => a.observationId);

    const requiresHumanReview =
      !fieldClaim.humanApproved || contradictoryObservationIds.length > 0;

    return Object.freeze({
      campaignId: fieldClaim.campaignId,
      claimId: fieldClaim.claimId,
      humanApproval: Object.freeze({
        approved: fieldClaim.humanApproved,
        verifierId: fieldClaim.verifierId,
        verifiedAt: fieldClaim.verifiedAt,
      }),
      satelliteEvidence: Object.freeze({
        observationCount: observations.length,
        usableObservationIds: Object.freeze(usableObservationIds),
        staleObservationIds: Object.freeze(staleObservationIds),
        unavailableObservationIds: Object.freeze(unavailableObservationIds),
        contradictoryObservationIds: Object.freeze(contradictoryObservationIds),
        assessments: Object.freeze(assessments),
      }),
      requiresHumanReview,
    });
  }
}
