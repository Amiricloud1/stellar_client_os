/**
 * Independent Campaign Impact Attestations with Dispute Status (#342)
 *
 * Distinguishes creator-reported impact totals from independently attested
 * totals and contested claims without ever overwriting original observations.
 */

export const IMPACT_ATTESTATION_SCHEMA_VERSION = "1.0.0" as const;

export type ImpactAttestationErrorCode =
  | "INVALID_OBSERVATION"
  | "OBSERVATION_EXISTS"
  | "OBSERVATION_NOT_FOUND"
  | "INVALID_ATTESTATION"
  | "ATTESTATION_EXISTS"
  | "ATTESTATION_NOT_FOUND"
  | "SELF_ATTESTATION_FORBIDDEN"
  | "INVALID_DISPUTE_TRANSITION";

export class ImpactAttestationError extends Error {
  public readonly code: ImpactAttestationErrorCode;

  constructor(code: ImpactAttestationErrorCode, message: string) {
    super(message);
    this.name = "ImpactAttestationError";
    this.code = code;
  }
}

export type AttestationDisputeStatus =
  | "undisputed"
  | "disputed"
  | "upheld"
  | "overturned";

export type ImpactProvenance =
  | "creator_reported_only"
  | "independently_attested"
  | "contested"
  | "overturned";

export type ImpactConfidenceState = "unverified" | "high" | "contested" | "low";

export interface EvidenceReference {
  evidenceId: string;
  uri: string;
  sha256?: string;
}

export interface CreatorImpactObservation {
  readonly observationId: string;
  readonly campaignId: string;
  readonly creatorId: string;
  readonly metricType: string;
  readonly reportedValue: number;
  readonly unit: string;
  readonly observedAt: string;
  readonly recordedAt: string;
}

export interface RecordObservationInput {
  observationId: string;
  campaignId: string;
  creatorId: string;
  metricType: string;
  reportedValue: number;
  unit: string;
  observedAt: string;
}

export interface DisputeRecord {
  disputedBy: string;
  reason: string;
  disputedAt: string;
  resolvedBy?: string;
  resolutionNote?: string;
  resolvedAt?: string;
}

export interface ImpactAttestation {
  schemaVersion: typeof IMPACT_ATTESTATION_SCHEMA_VERSION;
  attestationId: string;
  observationId: string;
  campaignId: string;
  verifierId: string;
  verifierOrganization: string;
  methodologyVersion: string;
  attestedValue: number;
  unit: string;
  evidenceRefs: readonly EvidenceReference[];
  attestedAt: string;
  disputeStatus: AttestationDisputeStatus;
  dispute?: DisputeRecord;
}

export interface SubmitAttestationInput {
  attestationId: string;
  observationId: string;
  verifierId: string;
  verifierOrganization: string;
  methodologyVersion: string;
  attestedValue: number;
  evidenceRefs: readonly EvidenceReference[];
}

export interface ObservationImpactReport {
  observation: CreatorImpactObservation;
  attestations: readonly ImpactAttestation[];
  provenance: ImpactProvenance;
  confidenceState: ImpactConfidenceState;
  latestValidAttestedValue: number | null;
}

export interface CampaignImpactAttestationSummary {
  campaignId: string;
  metricType: string;
  unit: string;
  creatorReportedTotal: number;
  independentlyAttestedTotal: number;
  contestedTotal: number;
  overturnedAttestationCount: number;
  provenance: ImpactProvenance | "mixed";
  confidenceState: ImpactConfidenceState;
}

export class ImpactAttestationRegistry {
  private readonly clock: () => Date;
  private readonly observations = new Map<string, CreatorImpactObservation>();
  private readonly attestations = new Map<string, ImpactAttestation>();

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  public recordObservation(
    input: RecordObservationInput,
  ): CreatorImpactObservation {
    if (!input.observationId.trim() || !input.campaignId.trim()) {
      throw new ImpactAttestationError(
        "INVALID_OBSERVATION",
        "observationId and campaignId must be non-empty",
      );
    }
    if (!input.creatorId.trim() || !input.metricType.trim() || !input.unit.trim()) {
      throw new ImpactAttestationError(
        "INVALID_OBSERVATION",
        "creatorId, metricType, and unit must be non-empty",
      );
    }
    if (!Number.isFinite(input.reportedValue) || input.reportedValue < 0) {
      throw new ImpactAttestationError(
        "INVALID_OBSERVATION",
        "reportedValue must be a non-negative finite number",
      );
    }
    if (this.observations.has(input.observationId)) {
      throw new ImpactAttestationError(
        "OBSERVATION_EXISTS",
        `Observation '${input.observationId}' already exists and cannot be overwritten`,
      );
    }

    const observation: CreatorImpactObservation = Object.freeze({
      observationId: input.observationId,
      campaignId: input.campaignId,
      creatorId: input.creatorId,
      metricType: input.metricType,
      reportedValue: input.reportedValue,
      unit: input.unit,
      observedAt: input.observedAt,
      recordedAt: this.clock().toISOString(),
    });

    this.observations.set(input.observationId, observation);
    return { ...observation };
  }

  public submitAttestation(input: SubmitAttestationInput): ImpactAttestation {
    const observation = this.observations.get(input.observationId);
    if (!observation) {
      throw new ImpactAttestationError(
        "OBSERVATION_NOT_FOUND",
        `Observation '${input.observationId}' not found`,
      );
    }
    if (!input.attestationId.trim()) {
      throw new ImpactAttestationError(
        "INVALID_ATTESTATION",
        "attestationId must be non-empty",
      );
    }
    if (this.attestations.has(input.attestationId)) {
      throw new ImpactAttestationError(
        "ATTESTATION_EXISTS",
        `Attestation '${input.attestationId}' already exists`,
      );
    }
    if (!input.verifierId.trim() || !input.verifierOrganization.trim()) {
      throw new ImpactAttestationError(
        "INVALID_ATTESTATION",
        "verifierId and verifierOrganization must be non-empty",
      );
    }
    if (input.verifierId === observation.creatorId) {
      throw new ImpactAttestationError(
        "SELF_ATTESTATION_FORBIDDEN",
        "Campaign creator cannot independently attest their own observation",
      );
    }
    if (!input.methodologyVersion.trim()) {
      throw new ImpactAttestationError(
        "INVALID_ATTESTATION",
        "methodologyVersion must be non-empty",
      );
    }
    if (!Number.isFinite(input.attestedValue) || input.attestedValue < 0) {
      throw new ImpactAttestationError(
        "INVALID_ATTESTATION",
        "attestedValue must be a non-negative finite number",
      );
    }
    if (!input.evidenceRefs.length) {
      throw new ImpactAttestationError(
        "INVALID_ATTESTATION",
        "At least one evidence reference is required for an attestation",
      );
    }
    for (const ref of input.evidenceRefs) {
      if (!ref.evidenceId.trim() || !ref.uri.trim()) {
        throw new ImpactAttestationError(
          "INVALID_ATTESTATION",
          "Each evidence reference must include non-empty evidenceId and uri",
        );
      }
    }

    const attestation: ImpactAttestation = {
      schemaVersion: IMPACT_ATTESTATION_SCHEMA_VERSION,
      attestationId: input.attestationId,
      observationId: observation.observationId,
      campaignId: observation.campaignId,
      verifierId: input.verifierId,
      verifierOrganization: input.verifierOrganization,
      methodologyVersion: input.methodologyVersion,
      attestedValue: input.attestedValue,
      unit: observation.unit,
      evidenceRefs: input.evidenceRefs.map((r) => ({ ...r })),
      attestedAt: this.clock().toISOString(),
      disputeStatus: "undisputed",
    };

    this.attestations.set(input.attestationId, attestation);
    return this.cloneAttestation(attestation);
  }

  public openDispute(
    attestationId: string,
    disputedBy: string,
    reason: string,
  ): ImpactAttestation {
    const attestation = this.requireAttestation(attestationId);
    if (attestation.disputeStatus !== "undisputed") {
      throw new ImpactAttestationError(
        "INVALID_DISPUTE_TRANSITION",
        `Cannot open dispute for attestation in status '${attestation.disputeStatus}'`,
      );
    }
    if (!disputedBy.trim() || !reason.trim()) {
      throw new ImpactAttestationError(
        "INVALID_DISPUTE_TRANSITION",
        "disputedBy and reason must be non-empty",
      );
    }

    attestation.disputeStatus = "disputed";
    attestation.dispute = {
      disputedBy,
      reason,
      disputedAt: this.clock().toISOString(),
    };
    return this.cloneAttestation(attestation);
  }

  public resolveDispute(
    attestationId: string,
    outcome: "upheld" | "overturned",
    resolvedBy: string,
    resolutionNote: string,
  ): ImpactAttestation {
    const attestation = this.requireAttestation(attestationId);
    if (attestation.disputeStatus !== "disputed" || !attestation.dispute) {
      throw new ImpactAttestationError(
        "INVALID_DISPUTE_TRANSITION",
        `Attestation '${attestationId}' is not currently disputed`,
      );
    }
    if (!resolvedBy.trim() || !resolutionNote.trim()) {
      throw new ImpactAttestationError(
        "INVALID_DISPUTE_TRANSITION",
        "resolvedBy and resolutionNote must be non-empty",
      );
    }

    attestation.disputeStatus = outcome;
    attestation.dispute = {
      ...attestation.dispute,
      resolvedBy,
      resolutionNote,
      resolvedAt: this.clock().toISOString(),
    };
    return this.cloneAttestation(attestation);
  }

  public getObservation(observationId: string): CreatorImpactObservation {
    const obs = this.observations.get(observationId);
    if (!obs) {
      throw new ImpactAttestationError(
        "OBSERVATION_NOT_FOUND",
        `Observation '${observationId}' not found`,
      );
    }
    return { ...obs };
  }

  public getObservationReport(observationId: string): ObservationImpactReport {
    const observation = this.getObservation(observationId);
    const linked = Array.from(this.attestations.values())
      .filter((a) => a.observationId === observationId)
      .map((a) => this.cloneAttestation(a));

    const hasDisputed = linked.some((a) => a.disputeStatus === "disputed");
    const validAttestations = linked.filter(
      (a) => a.disputeStatus === "undisputed" || a.disputeStatus === "upheld",
    );
    const hasOverturned = linked.some((a) => a.disputeStatus === "overturned");

    let provenance: ImpactProvenance;
    let confidenceState: ImpactConfidenceState;
    if (hasDisputed) {
      provenance = "contested";
      confidenceState = "contested";
    } else if (validAttestations.length > 0) {
      provenance = "independently_attested";
      confidenceState = "high";
    } else if (hasOverturned) {
      provenance = "overturned";
      confidenceState = "low";
    } else {
      provenance = "creator_reported_only";
      confidenceState = "unverified";
    }

    const latestValid =
      validAttestations.length > 0
        ? validAttestations[validAttestations.length - 1].attestedValue
        : null;

    return {
      observation,
      attestations: linked,
      provenance,
      confidenceState,
      latestValidAttestedValue: latestValid,
    };
  }

  public getCampaignImpactSummary(
    campaignId: string,
    metricType: string,
  ): CampaignImpactAttestationSummary {
    const observations = Array.from(this.observations.values()).filter(
      (o) => o.campaignId === campaignId && o.metricType === metricType,
    );

    let creatorReportedTotal = 0;
    let independentlyAttestedTotal = 0;
    let contestedTotal = 0;
    let overturnedAttestationCount = 0;
    let unverifiedObsCount = 0;
    let attestedObsCount = 0;
    let contestedObsCount = 0;

    for (const obs of observations) {
      creatorReportedTotal += obs.reportedValue;
      const linked = Array.from(this.attestations.values()).filter(
        (a) => a.observationId === obs.observationId,
      );

      const disputed = linked.filter((a) => a.disputeStatus === "disputed");
      const valid = linked.filter(
        (a) => a.disputeStatus === "undisputed" || a.disputeStatus === "upheld",
      );
      overturnedAttestationCount += linked.filter(
        (a) => a.disputeStatus === "overturned",
      ).length;

      if (disputed.length > 0) {
        contestedTotal += disputed[disputed.length - 1].attestedValue;
        contestedObsCount += 1;
      } else if (valid.length > 0) {
        independentlyAttestedTotal += valid[valid.length - 1].attestedValue;
        attestedObsCount += 1;
      } else {
        unverifiedObsCount += 1;
      }
    }

    let provenance: ImpactProvenance | "mixed";
    let confidenceState: ImpactConfidenceState;
    if (observations.length === 0) {
      provenance = "creator_reported_only";
      confidenceState = "unverified";
    } else if (contestedObsCount > 0) {
      provenance =
        attestedObsCount > 0 || unverifiedObsCount > 0 ? "mixed" : "contested";
      confidenceState = "contested";
    } else if (attestedObsCount === observations.length) {
      provenance = "independently_attested";
      confidenceState = "high";
    } else if (attestedObsCount > 0) {
      provenance = "mixed";
      confidenceState = "low";
    } else {
      provenance =
        overturnedAttestationCount > 0 ? "overturned" : "creator_reported_only";
      confidenceState = overturnedAttestationCount > 0 ? "low" : "unverified";
    }

    return {
      campaignId,
      metricType,
      unit: observations[0]?.unit ?? "",
      creatorReportedTotal,
      independentlyAttestedTotal,
      contestedTotal,
      overturnedAttestationCount,
      provenance,
      confidenceState,
    };
  }

  private requireAttestation(attestationId: string): ImpactAttestation {
    const attestation = this.attestations.get(attestationId);
    if (!attestation) {
      throw new ImpactAttestationError(
        "ATTESTATION_NOT_FOUND",
        `Attestation '${attestationId}' not found`,
      );
    }
    return attestation;
  }

  private cloneAttestation(a: ImpactAttestation): ImpactAttestation {
    return {
      ...a,
      evidenceRefs: a.evidenceRefs.map((r) => ({ ...r })),
      dispute: a.dispute ? { ...a.dispute } : undefined,
    };
  }
}
