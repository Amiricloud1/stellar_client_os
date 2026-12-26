/**
 * Carbon-credit issuance registry linked to verified campaign outcomes (issue #349).
 *
 * Prevents double issuance by linking every issued credit record to a unique,
 * independently verified campaign outcome and external registry reference
 * without implying automatic certification.
 */

export const CARBON_CREDIT_SCHEMA_VERSION = "1.0.0" as const;

export type CarbonCreditRegistryErrorCode =
  | "INVALID_OUTCOME"
  | "DUPLICATE_OUTCOME"
  | "OUTCOME_NOT_FOUND"
  | "OUTCOME_NOT_VERIFIED"
  | "DUPLICATE_OUTCOME_ISSUANCE"
  | "INSUFFICIENT_ELIGIBLE_VOLUME"
  | "INVALID_CREDIT_RECORD"
  | "CREDIT_NOT_FOUND"
  | "DUPLICATE_SERIAL_ID"
  | "ALREADY_RETIRED"
  | "INVALID_RETIREMENT"
  | "INVALID_CORRECTION";

export class CarbonCreditRegistryError extends Error {
  public readonly code: CarbonCreditRegistryErrorCode;

  constructor(code: CarbonCreditRegistryErrorCode, message: string) {
    super(message);
    this.name = "CarbonCreditRegistryError";
    this.code = code;
  }
}

export function isCarbonCreditRegistryError(
  err: unknown,
): err is CarbonCreditRegistryError {
  return err instanceof CarbonCreditRegistryError;
}

export type OutcomeVerificationStatus = "verified" | "corrected" | "revoked";

export type CreditIssuanceStatus =
  | "active"
  | "partially_retired"
  | "retired"
  | "flagged_for_review";

export interface VerifiedCampaignOutcome {
  readonly outcomeId: string;
  readonly campaignId: string;
  readonly verifiedTonnesCO2e: number;
  readonly verifiedAt: string;
  readonly verifierId: string;
  readonly verificationEvidenceRef: string;
  readonly verificationStatus: OutcomeVerificationStatus;
  readonly correctionReason?: string;
  readonly correctedAt?: string;
}

export interface CreditRetirementRecord {
  readonly retirementId: string;
  readonly retiredTonnesCO2e: number;
  readonly beneficiaryId: string;
  readonly reason: string;
  readonly retiredAt: string;
}

export interface CarbonCreditIssuance {
  readonly schemaVersion: typeof CARBON_CREDIT_SCHEMA_VERSION;
  readonly issuanceId: string;
  readonly serialId: string;
  readonly idempotencyKey: string;
  readonly campaignId: string;
  readonly sourceOutcomeId: string;
  readonly registryName: string;
  readonly registryReference: string;
  readonly registryEvidenceUri: string;
  readonly issuedTonnesCO2e: number;
  readonly retiredTonnesCO2e: number;
  readonly remainingTonnesCO2e: number;
  readonly status: CreditIssuanceStatus;
  /** Explicit invariant: recording an issuance never implies automatic certification. */
  readonly automaticCertification: false;
  readonly issuedAt: string;
  readonly retirements: readonly CreditRetirementRecord[];
  readonly reviewFlagReason?: string;
}

export interface IssuanceEligibilityResult {
  readonly outcomeId: string;
  readonly eligible: boolean;
  readonly verifiedTonnesCO2e: number;
  readonly alreadyIssuedTonnesCO2e: number;
  readonly remainingEligibleTonnesCO2e: number;
  readonly reason?: string;
}

export interface IssueCreditsInput {
  readonly issuanceId: string;
  readonly serialId: string;
  readonly idempotencyKey: string;
  readonly sourceOutcomeId: string;
  readonly registryName: string;
  readonly registryReference: string;
  readonly registryEvidenceUri: string;
  readonly issuedTonnesCO2e: number;
}

export interface RetireCreditsInput {
  readonly issuanceId: string;
  readonly retirementId: string;
  readonly retiredTonnesCO2e: number;
  readonly beneficiaryId: string;
  readonly reason: string;
}

export interface OutcomeCorrectionInput {
  readonly revisedVerifiedTonnesCO2e: number;
  readonly reason: string;
  readonly revoke?: boolean;
}

function assertNonEmpty(
  value: string,
  code: CarbonCreditRegistryErrorCode,
  field: string,
): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CarbonCreditRegistryError(
      code,
      `${field} must be a non-empty string`,
    );
  }
}

function assertPositiveNumber(
  value: number,
  code: CarbonCreditRegistryErrorCode,
  field: string,
): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new CarbonCreditRegistryError(
      code,
      `${field} must be a positive finite number`,
    );
  }
}

function roundTonnes(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export class CarbonCreditRegistry {
  private readonly outcomes = new Map<string, VerifiedCampaignOutcome>();
  private readonly issuances = new Map<string, CarbonCreditIssuance>();
  private readonly serialIndex = new Set<string>();
  private readonly outcomeIdempotencyKeys = new Set<string>();
  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  public registerVerifiedOutcome(
    outcome: Omit<VerifiedCampaignOutcome, "correctionReason" | "correctedAt">,
  ): VerifiedCampaignOutcome {
    assertNonEmpty(outcome.outcomeId, "INVALID_OUTCOME", "outcomeId");
    assertNonEmpty(outcome.campaignId, "INVALID_OUTCOME", "campaignId");
    assertNonEmpty(outcome.verifierId, "INVALID_OUTCOME", "verifierId");
    assertNonEmpty(
      outcome.verificationEvidenceRef,
      "INVALID_OUTCOME",
      "verificationEvidenceRef",
    );
    assertPositiveNumber(
      outcome.verifiedTonnesCO2e,
      "INVALID_OUTCOME",
      "verifiedTonnesCO2e",
    );
    if (!Number.isFinite(Date.parse(outcome.verifiedAt))) {
      throw new CarbonCreditRegistryError(
        "INVALID_OUTCOME",
        "verifiedAt must be a valid ISO-8601 date string",
      );
    }
    if (this.outcomes.has(outcome.outcomeId)) {
      throw new CarbonCreditRegistryError(
        "DUPLICATE_OUTCOME",
        `Outcome ${outcome.outcomeId} already exists`,
      );
    }

    const record: VerifiedCampaignOutcome = Object.freeze({ ...outcome });
    this.outcomes.set(record.outcomeId, record);
    return record;
  }

  public getOutcome(outcomeId: string): VerifiedCampaignOutcome {
    const outcome = this.outcomes.get(outcomeId);
    if (!outcome) {
      throw new CarbonCreditRegistryError(
        "OUTCOME_NOT_FOUND",
        `Outcome ${outcomeId} not found`,
      );
    }
    return outcome;
  }

  public getIssuance(issuanceId: string): CarbonCreditIssuance {
    const issuance = this.issuances.get(issuanceId);
    if (!issuance) {
      throw new CarbonCreditRegistryError(
        "CREDIT_NOT_FOUND",
        `Issuance ${issuanceId} not found`,
      );
    }
    return issuance;
  }

  public listIssuancesForOutcome(
    outcomeId: string,
  ): readonly CarbonCreditIssuance[] {
    return Array.from(this.issuances.values()).filter(
      (i) => i.sourceOutcomeId === outcomeId,
    );
  }

  public checkIssuanceEligibility(
    outcomeId: string,
    requestedTonnesCO2e: number,
  ): IssuanceEligibilityResult {
    const outcome = this.getOutcome(outcomeId);
    const alreadyIssued = roundTonnes(
      this.listIssuancesForOutcome(outcomeId).reduce(
        (sum, item) => sum + item.issuedTonnesCO2e,
        0,
      ),
    );
    const remaining = roundTonnes(
      Math.max(0, outcome.verifiedTonnesCO2e - alreadyIssued),
    );

    if (outcome.verificationStatus !== "verified") {
      return {
        outcomeId,
        eligible: false,
        verifiedTonnesCO2e: outcome.verifiedTonnesCO2e,
        alreadyIssuedTonnesCO2e: alreadyIssued,
        remainingEligibleTonnesCO2e: 0,
        reason: `Outcome status is ${outcome.verificationStatus}`,
      };
    }

    if (requestedTonnesCO2e > remaining) {
      return {
        outcomeId,
        eligible: false,
        verifiedTonnesCO2e: outcome.verifiedTonnesCO2e,
        alreadyIssuedTonnesCO2e: alreadyIssued,
        remainingEligibleTonnesCO2e: remaining,
        reason:
          remaining === 0
            ? "Outcome volume has already been fully issued"
            : `Requested ${requestedTonnesCO2e} tCO2e exceeds remaining eligible ${remaining} tCO2e`,
      };
    }

    return {
      outcomeId,
      eligible: true,
      verifiedTonnesCO2e: outcome.verifiedTonnesCO2e,
      alreadyIssuedTonnesCO2e: alreadyIssued,
      remainingEligibleTonnesCO2e: remaining,
    };
  }

  public issueCredits(input: IssueCreditsInput): CarbonCreditIssuance {
    assertNonEmpty(input.issuanceId, "INVALID_CREDIT_RECORD", "issuanceId");
    assertNonEmpty(input.serialId, "INVALID_CREDIT_RECORD", "serialId");
    assertNonEmpty(
      input.idempotencyKey,
      "INVALID_CREDIT_RECORD",
      "idempotencyKey",
    );
    assertNonEmpty(
      input.sourceOutcomeId,
      "INVALID_CREDIT_RECORD",
      "sourceOutcomeId",
    );
    assertNonEmpty(input.registryName, "INVALID_CREDIT_RECORD", "registryName");
    assertNonEmpty(
      input.registryReference,
      "INVALID_CREDIT_RECORD",
      "registryReference",
    );
    assertNonEmpty(
      input.registryEvidenceUri,
      "INVALID_CREDIT_RECORD",
      "registryEvidenceUri",
    );
    assertPositiveNumber(
      input.issuedTonnesCO2e,
      "INVALID_CREDIT_RECORD",
      "issuedTonnesCO2e",
    );

    if (this.serialIndex.has(input.serialId)) {
      throw new CarbonCreditRegistryError(
        "DUPLICATE_SERIAL_ID",
        `Credit serialId ${input.serialId} already exists`,
      );
    }

    const dedupKey = `${input.sourceOutcomeId}::${input.idempotencyKey}`;
    if (this.outcomeIdempotencyKeys.has(dedupKey)) {
      throw new CarbonCreditRegistryError(
        "DUPLICATE_OUTCOME_ISSUANCE",
        `Duplicate issuance for outcome ${input.sourceOutcomeId} with key ${input.idempotencyKey}`,
      );
    }

    const outcome = this.getOutcome(input.sourceOutcomeId);
    if (outcome.verificationStatus !== "verified") {
      throw new CarbonCreditRegistryError(
        "OUTCOME_NOT_VERIFIED",
        `Outcome ${outcome.outcomeId} is not verified (status: ${outcome.verificationStatus})`,
      );
    }

    const eligibility = this.checkIssuanceEligibility(
      outcome.outcomeId,
      input.issuedTonnesCO2e,
    );
    if (!eligibility.eligible) {
      if (eligibility.remainingEligibleTonnesCO2e === 0) {
        throw new CarbonCreditRegistryError(
          "DUPLICATE_OUTCOME_ISSUANCE",
          `Outcome ${outcome.outcomeId} has already been fully issued`,
        );
      }
      throw new CarbonCreditRegistryError(
        "INSUFFICIENT_ELIGIBLE_VOLUME",
        eligibility.reason ?? "Insufficient eligible volume",
      );
    }

    const issuance: CarbonCreditIssuance = Object.freeze({
      schemaVersion: CARBON_CREDIT_SCHEMA_VERSION,
      issuanceId: input.issuanceId,
      serialId: input.serialId,
      idempotencyKey: input.idempotencyKey,
      campaignId: outcome.campaignId,
      sourceOutcomeId: outcome.outcomeId,
      registryName: input.registryName,
      registryReference: input.registryReference,
      registryEvidenceUri: input.registryEvidenceUri,
      issuedTonnesCO2e: roundTonnes(input.issuedTonnesCO2e),
      retiredTonnesCO2e: 0,
      remainingTonnesCO2e: roundTonnes(input.issuedTonnesCO2e),
      status: "active",
      automaticCertification: false as const,
      issuedAt: this.now().toISOString(),
      retirements: Object.freeze([]),
    });

    this.issuances.set(issuance.issuanceId, issuance);
    this.serialIndex.add(issuance.serialId);
    this.outcomeIdempotencyKeys.add(dedupKey);
    return issuance;
  }

  public retireCredits(input: RetireCreditsInput): CarbonCreditIssuance {
    assertNonEmpty(input.issuanceId, "INVALID_RETIREMENT", "issuanceId");
    assertNonEmpty(input.retirementId, "INVALID_RETIREMENT", "retirementId");
    assertNonEmpty(input.beneficiaryId, "INVALID_RETIREMENT", "beneficiaryId");
    assertNonEmpty(input.reason, "INVALID_RETIREMENT", "reason");
    assertPositiveNumber(
      input.retiredTonnesCO2e,
      "INVALID_RETIREMENT",
      "retiredTonnesCO2e",
    );

    const issuance = this.getIssuance(input.issuanceId);
    if (issuance.status === "retired" || issuance.remainingTonnesCO2e === 0) {
      throw new CarbonCreditRegistryError(
        "ALREADY_RETIRED",
        `Issuance ${issuance.issuanceId} is already fully retired`,
      );
    }
    if (input.retiredTonnesCO2e > issuance.remainingTonnesCO2e) {
      throw new CarbonCreditRegistryError(
        "INVALID_RETIREMENT",
        `Cannot retire ${input.retiredTonnesCO2e} tCO2e; only ${issuance.remainingTonnesCO2e} tCO2e remaining`,
      );
    }

    const retirement: CreditRetirementRecord = Object.freeze({
      retirementId: input.retirementId,
      retiredTonnesCO2e: roundTonnes(input.retiredTonnesCO2e),
      beneficiaryId: input.beneficiaryId,
      reason: input.reason,
      retiredAt: this.now().toISOString(),
    });

    const newRetired = roundTonnes(
      issuance.retiredTonnesCO2e + retirement.retiredTonnesCO2e,
    );
    const newRemaining = roundTonnes(issuance.issuedTonnesCO2e - newRetired);
    const nextStatus: CreditIssuanceStatus =
      newRemaining === 0 ? "retired" : "partially_retired";

    const updated: CarbonCreditIssuance = Object.freeze({
      ...issuance,
      retiredTonnesCO2e: newRetired,
      remainingTonnesCO2e: newRemaining,
      status:
        issuance.status === "flagged_for_review"
          ? "flagged_for_review"
          : nextStatus,
      retirements: Object.freeze([...issuance.retirements, retirement]),
    });

    this.issuances.set(updated.issuanceId, updated);
    return updated;
  }

  public recordOutcomeCorrection(
    outcomeId: string,
    correction: OutcomeCorrectionInput,
  ): {
    readonly outcome: VerifiedCampaignOutcome;
    readonly flaggedIssuanceIds: readonly string[];
  } {
    assertNonEmpty(correction.reason, "INVALID_CORRECTION", "reason");
    if (
      !Number.isFinite(correction.revisedVerifiedTonnesCO2e) ||
      correction.revisedVerifiedTonnesCO2e < 0
    ) {
      throw new CarbonCreditRegistryError(
        "INVALID_CORRECTION",
        "revisedVerifiedTonnesCO2e must be a non-negative finite number",
      );
    }

    const outcome = this.getOutcome(outcomeId);
    const nextStatus: OutcomeVerificationStatus =
      correction.revoke || correction.revisedVerifiedTonnesCO2e === 0
        ? "revoked"
        : "corrected";

    const updatedOutcome: VerifiedCampaignOutcome = Object.freeze({
      ...outcome,
      verifiedTonnesCO2e: roundTonnes(correction.revisedVerifiedTonnesCO2e),
      verificationStatus: nextStatus,
      correctionReason: correction.reason,
      correctedAt: this.now().toISOString(),
    });
    this.outcomes.set(outcomeId, updatedOutcome);

    const linkedIssuances = this.listIssuancesForOutcome(outcomeId);
    const totalIssued = roundTonnes(
      linkedIssuances.reduce((sum, i) => sum + i.issuedTonnesCO2e, 0),
    );
    const shouldFlag =
      nextStatus === "revoked" ||
      totalIssued > updatedOutcome.verifiedTonnesCO2e;

    const flaggedIssuanceIds: string[] = [];
    if (shouldFlag) {
      for (const item of linkedIssuances) {
        const flagged: CarbonCreditIssuance = Object.freeze({
          ...item,
          status: "flagged_for_review",
          reviewFlagReason: `Source outcome ${outcomeId} ${nextStatus}: ${correction.reason}`,
        });
        this.issuances.set(flagged.issuanceId, flagged);
        flaggedIssuanceIds.push(flagged.issuanceId);
      }
    }

    return {
      outcome: updatedOutcome,
      flaggedIssuanceIds: Object.freeze(flaggedIssuanceIds),
    };
  }
}
