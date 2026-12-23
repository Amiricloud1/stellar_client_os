/**
 * Signed, expiring campaign sponsorship agreements (issue #336).
 *
 * Records sponsor commitments with clear amount, asset, matching terms,
 * expiry, amendment history, and settlement evidence, while distinguishing
 * pledged, funded, and settled campaign totals.
 */

import { createHash } from "node:crypto";

export const SPONSORSHIP_AGREEMENT_SCHEMA_VERSION = "1.0.0" as const;

export type SponsorshipAgreementErrorCode =
  | "INVALID_AGREEMENT_INPUT"
  | "INVALID_AUTHORIZATION"
  | "AGREEMENT_NOT_FOUND"
  | "DUPLICATE_AGREEMENT"
  | "AGREEMENT_EXPIRED"
  | "INVALID_STATE_TRANSITION"
  | "AMOUNT_EXCEEDS_LIMIT";

export class SponsorshipAgreementError extends Error {
  public readonly code: SponsorshipAgreementErrorCode;

  constructor(code: SponsorshipAgreementErrorCode, message: string) {
    super(message);
    this.name = "SponsorshipAgreementError";
    this.code = code;
  }
}

export function isSponsorshipAgreementError(
  err: unknown,
): err is SponsorshipAgreementError {
  return err instanceof SponsorshipAgreementError;
}

export type SponsorshipAgreementStatus =
  | "active"
  | "partially_funded"
  | "funded"
  | "settled"
  | "expired"
  | "cancelled";

export type MatchingTermType = "fixed" | "ratio" | "milestone_gated";

export interface SponsorshipAsset {
  readonly code: string;
  readonly issuer?: string;
}

export interface MatchingTerms {
  readonly type: MatchingTermType;
  /** Basis points for ratio matching (e.g. 10000 = 1:1 match). */
  readonly ratioBps?: number;
  /** Optional cap on matched amount in base units. */
  readonly capAmount?: bigint;
  /** Optional milestone IDs required before fulfillment. */
  readonly requiredMilestoneIds?: readonly string[];
}

export interface SponsorAuthorization {
  readonly signerAddress: string;
  readonly signature: string;
  readonly signedAt: string;
  readonly payloadHash: string;
}

export interface SponsorshipAmendment {
  readonly version: number;
  readonly amendedAt: string;
  readonly amendedBy: string;
  readonly reason: string;
  readonly previousAmount: bigint;
  readonly newAmount: bigint;
  readonly previousExpiresAt: string;
  readonly newExpiresAt: string;
  readonly previousMatchingTerms: MatchingTerms;
  readonly newMatchingTerms: MatchingTerms;
  readonly authorization: SponsorAuthorization;
}

export interface SettlementEvidence {
  readonly txHash: string;
  readonly ledgerSequence: number;
  readonly settledAmount: bigint;
  readonly settledAt: string;
  readonly verifiedBy: string;
}

export interface SponsorshipAgreementRecord {
  readonly schemaVersion: typeof SPONSORSHIP_AGREEMENT_SCHEMA_VERSION;
  readonly agreementId: string;
  readonly campaignId: string;
  readonly version: number;
  readonly sponsorAddress: string;
  readonly pledgedAmount: bigint;
  readonly fundedAmount: bigint;
  readonly settledAmount: bigint;
  readonly asset: SponsorshipAsset;
  readonly matchingTerms: MatchingTerms;
  readonly status: SponsorshipAgreementStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly authorization: SponsorAuthorization;
  readonly amendmentHistory: readonly SponsorshipAmendment[];
  readonly settlementEvidence: readonly SettlementEvidence[];
  readonly cancellation?: {
    readonly cancelledAt: string;
    readonly cancelledBy: string;
    readonly reason: string;
  };
}

export interface CreateSponsorshipAgreementInput {
  readonly agreementId: string;
  readonly campaignId: string;
  readonly sponsorAddress: string;
  readonly pledgedAmount: bigint;
  readonly asset: SponsorshipAsset;
  readonly matchingTerms: MatchingTerms;
  readonly expiresAt: string;
  readonly signature: string;
}

export interface AmendSponsorshipAgreementInput {
  readonly agreementId: string;
  readonly newPledgedAmount?: bigint;
  readonly newExpiresAt?: string;
  readonly newMatchingTerms?: MatchingTerms;
  readonly reason: string;
  readonly amendedBy: string;
  readonly signature: string;
}

export interface CampaignSponsorshipTotals {
  readonly campaignId: string;
  /** Active pledged value across non-cancelled, non-expired agreements. */
  readonly pledged: bigint;
  /** Total funded value across all agreements for the campaign. */
  readonly funded: bigint;
  /** Total settled value backed by settlement evidence. */
  readonly settled: bigint;
  readonly activeAgreementCount: number;
  readonly expiredAgreementCount: number;
  readonly cancelledAgreementCount: number;
}

export type SponsorshipClock = () => Date;

export function computeAgreementPayloadHash(payload: {
  agreementId: string;
  campaignId: string;
  version: number;
  sponsorAddress: string;
  pledgedAmount: bigint;
  asset: SponsorshipAsset;
  matchingTerms: MatchingTerms;
  expiresAt: string;
}): string {
  const canonical = JSON.stringify({
    agreementId: payload.agreementId,
    campaignId: payload.campaignId,
    version: payload.version,
    sponsorAddress: payload.sponsorAddress,
    pledgedAmount: payload.pledgedAmount.toString(),
    asset: {
      code: payload.asset.code,
      issuer: payload.asset.issuer ?? null,
    },
    matchingTerms: {
      type: payload.matchingTerms.type,
      ratioBps: payload.matchingTerms.ratioBps ?? null,
      capAmount: payload.matchingTerms.capAmount?.toString() ?? null,
      requiredMilestoneIds: payload.matchingTerms.requiredMilestoneIds ?? [],
    },
    expiresAt: payload.expiresAt,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function validateMatchingTerms(terms: MatchingTerms): void {
  if (terms.type === "ratio") {
    if (
      terms.ratioBps === undefined ||
      !Number.isInteger(terms.ratioBps) ||
      terms.ratioBps <= 0
    ) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "Ratio matching terms require a positive integer ratioBps",
      );
    }
  }
  if (terms.capAmount !== undefined && terms.capAmount <= 0n) {
    throw new SponsorshipAgreementError(
      "INVALID_AGREEMENT_INPUT",
      "Matching capAmount must be positive",
    );
  }
  if (
    terms.type === "milestone_gated" &&
    (!terms.requiredMilestoneIds || terms.requiredMilestoneIds.length === 0)
  ) {
    throw new SponsorshipAgreementError(
      "INVALID_AGREEMENT_INPUT",
      "Milestone-gated matching terms require at least one milestone ID",
    );
  }
}

function validateTimestamp(iso: string, fieldName: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new SponsorshipAgreementError(
      "INVALID_AGREEMENT_INPUT",
      `Invalid ISO timestamp for ${fieldName}: ${iso}`,
    );
  }
  return ms;
}

export class SponsorshipAgreementRegistry {
  private readonly agreements = new Map<string, SponsorshipAgreementRecord>();
  private readonly clock: SponsorshipClock;

  constructor(clock: SponsorshipClock = () => new Date()) {
    this.clock = clock;
  }

  public createAgreement(
    input: CreateSponsorshipAgreementInput,
  ): SponsorshipAgreementRecord {
    if (!input.agreementId.trim() || !input.campaignId.trim()) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "agreementId and campaignId are required",
      );
    }
    if (!input.sponsorAddress.trim()) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "sponsorAddress is required",
      );
    }
    if (!input.signature.trim()) {
      throw new SponsorshipAgreementError(
        "INVALID_AUTHORIZATION",
        "Sponsor signature is required",
      );
    }
    if (input.pledgedAmount <= 0n) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "pledgedAmount must be greater than zero",
      );
    }
    if (!input.asset.code.trim()) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "asset.code is required",
      );
    }
    if (this.agreements.has(input.agreementId)) {
      throw new SponsorshipAgreementError(
        "DUPLICATE_AGREEMENT",
        `Agreement ${input.agreementId} already exists`,
      );
    }

    validateMatchingTerms(input.matchingTerms);

    const now = this.clock();
    const expiresMs = validateTimestamp(input.expiresAt, "expiresAt");
    if (expiresMs <= now.getTime()) {
      throw new SponsorshipAgreementError(
        "AGREEMENT_EXPIRED",
        "Agreement expiresAt must be in the future",
      );
    }

    const version = 1;
    const payloadHash = computeAgreementPayloadHash({
      agreementId: input.agreementId,
      campaignId: input.campaignId,
      version,
      sponsorAddress: input.sponsorAddress,
      pledgedAmount: input.pledgedAmount,
      asset: input.asset,
      matchingTerms: input.matchingTerms,
      expiresAt: input.expiresAt,
    });

    const record: SponsorshipAgreementRecord = {
      schemaVersion: SPONSORSHIP_AGREEMENT_SCHEMA_VERSION,
      agreementId: input.agreementId,
      campaignId: input.campaignId,
      version,
      sponsorAddress: input.sponsorAddress,
      pledgedAmount: input.pledgedAmount,
      fundedAmount: 0n,
      settledAmount: 0n,
      asset: { ...input.asset },
      matchingTerms: {
        ...input.matchingTerms,
        requiredMilestoneIds: input.matchingTerms.requiredMilestoneIds
          ? [...input.matchingTerms.requiredMilestoneIds]
          : undefined,
      },
      status: "active",
      createdAt: now.toISOString(),
      expiresAt: input.expiresAt,
      authorization: {
        signerAddress: input.sponsorAddress,
        signature: input.signature,
        signedAt: now.toISOString(),
        payloadHash,
      },
      amendmentHistory: [],
      settlementEvidence: [],
    };

    this.agreements.set(record.agreementId, record);
    return record;
  }

  public getAgreement(agreementId: string): SponsorshipAgreementRecord {
    const existing = this.agreements.get(agreementId);
    if (!existing) {
      throw new SponsorshipAgreementError(
        "AGREEMENT_NOT_FOUND",
        `Agreement ${agreementId} not found`,
      );
    }
    return this.refreshExpiry(existing);
  }

  public amendAgreement(
    input: AmendSponsorshipAgreementInput,
  ): SponsorshipAgreementRecord {
    const current = this.getAgreement(input.agreementId);

    if (
      current.status === "cancelled" ||
      current.status === "settled" ||
      current.status === "expired"
    ) {
      throw new SponsorshipAgreementError(
        "INVALID_STATE_TRANSITION",
        `Cannot amend agreement in status "${current.status}"`,
      );
    }
    if (input.amendedBy !== current.sponsorAddress) {
      throw new SponsorshipAgreementError(
        "INVALID_AUTHORIZATION",
        "Only the sponsor may authorize an agreement amendment",
      );
    }
    if (!input.signature.trim() || !input.reason.trim()) {
      throw new SponsorshipAgreementError(
        "INVALID_AUTHORIZATION",
        "Amendment requires a non-empty signature and reason",
      );
    }

    const newPledgedAmount = input.newPledgedAmount ?? current.pledgedAmount;
    const newExpiresAt = input.newExpiresAt ?? current.expiresAt;
    const newMatchingTerms = input.newMatchingTerms ?? current.matchingTerms;

    if (newPledgedAmount <= 0n) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "Amended pledgedAmount must be greater than zero",
      );
    }
    if (newPledgedAmount < current.fundedAmount) {
      throw new SponsorshipAgreementError(
        "AMOUNT_EXCEEDS_LIMIT",
        "Amended pledgedAmount cannot be less than already fundedAmount",
      );
    }

    validateMatchingTerms(newMatchingTerms);

    const now = this.clock();
    const newExpiresMs = validateTimestamp(newExpiresAt, "newExpiresAt");
    if (newExpiresMs <= now.getTime()) {
      throw new SponsorshipAgreementError(
        "AGREEMENT_EXPIRED",
        "Amended expiresAt must be in the future",
      );
    }

    const nextVersion = current.version + 1;
    const payloadHash = computeAgreementPayloadHash({
      agreementId: current.agreementId,
      campaignId: current.campaignId,
      version: nextVersion,
      sponsorAddress: current.sponsorAddress,
      pledgedAmount: newPledgedAmount,
      asset: current.asset,
      matchingTerms: newMatchingTerms,
      expiresAt: newExpiresAt,
    });

    const authorization: SponsorAuthorization = {
      signerAddress: input.amendedBy,
      signature: input.signature,
      signedAt: now.toISOString(),
      payloadHash,
    };

    const amendment: SponsorshipAmendment = {
      version: nextVersion,
      amendedAt: now.toISOString(),
      amendedBy: input.amendedBy,
      reason: input.reason,
      previousAmount: current.pledgedAmount,
      newAmount: newPledgedAmount,
      previousExpiresAt: current.expiresAt,
      newExpiresAt,
      previousMatchingTerms: current.matchingTerms,
      newMatchingTerms,
      authorization,
    };

    const nextStatus: SponsorshipAgreementStatus =
      current.fundedAmount === newPledgedAmount
        ? "funded"
        : current.fundedAmount > 0n
          ? "partially_funded"
          : "active";

    const updated: SponsorshipAgreementRecord = {
      ...current,
      version: nextVersion,
      pledgedAmount: newPledgedAmount,
      expiresAt: newExpiresAt,
      matchingTerms: newMatchingTerms,
      status: nextStatus,
      authorization,
      amendmentHistory: [...current.amendmentHistory, amendment],
    };

    this.agreements.set(updated.agreementId, updated);
    return updated;
  }

  public cancelAgreement(
    agreementId: string,
    cancelledBy: string,
    reason: string,
  ): SponsorshipAgreementRecord {
    const current = this.getAgreement(agreementId);

    if (current.status === "cancelled" || current.status === "settled") {
      throw new SponsorshipAgreementError(
        "INVALID_STATE_TRANSITION",
        `Cannot cancel agreement in status "${current.status}"`,
      );
    }
    if (!cancelledBy.trim() || !reason.trim()) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "cancelledBy and reason are required",
      );
    }

    const updated: SponsorshipAgreementRecord = {
      ...current,
      status: "cancelled",
      cancellation: {
        cancelledAt: this.clock().toISOString(),
        cancelledBy,
        reason,
      },
    };

    this.agreements.set(updated.agreementId, updated);
    return updated;
  }

  public recordFunding(
    agreementId: string,
    amount: bigint,
  ): SponsorshipAgreementRecord {
    const current = this.getAgreement(agreementId);

    if (
      current.status === "cancelled" ||
      current.status === "expired" ||
      current.status === "settled"
    ) {
      throw new SponsorshipAgreementError(
        "INVALID_STATE_TRANSITION",
        `Cannot record funding for agreement in status "${current.status}"`,
      );
    }
    if (amount <= 0n) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "Funding amount must be greater than zero",
      );
    }

    const nextFunded = current.fundedAmount + amount;
    if (nextFunded > current.pledgedAmount) {
      throw new SponsorshipAgreementError(
        "AMOUNT_EXCEEDS_LIMIT",
        "Funded amount cannot exceed pledgedAmount",
      );
    }

    const nextStatus: SponsorshipAgreementStatus =
      nextFunded === current.pledgedAmount ? "funded" : "partially_funded";

    const updated: SponsorshipAgreementRecord = {
      ...current,
      fundedAmount: nextFunded,
      status: nextStatus,
    };

    this.agreements.set(updated.agreementId, updated);
    return updated;
  }

  public recordSettlement(
    agreementId: string,
    evidence: SettlementEvidence,
  ): SponsorshipAgreementRecord {
    const current = this.getAgreement(agreementId);

    if (current.status === "cancelled") {
      throw new SponsorshipAgreementError(
        "INVALID_STATE_TRANSITION",
        "Cannot record settlement for a cancelled agreement",
      );
    }
    if (!evidence.txHash.trim() || !evidence.verifiedBy.trim()) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "Settlement evidence requires txHash and verifiedBy",
      );
    }
    if (evidence.settledAmount <= 0n) {
      throw new SponsorshipAgreementError(
        "INVALID_AGREEMENT_INPUT",
        "settledAmount must be greater than zero",
      );
    }

    const nextSettled = current.settledAmount + evidence.settledAmount;
    if (nextSettled > current.fundedAmount) {
      throw new SponsorshipAgreementError(
        "AMOUNT_EXCEEDS_LIMIT",
        "Settled amount cannot exceed fundedAmount",
      );
    }

    const nextStatus: SponsorshipAgreementStatus =
      nextSettled === current.pledgedAmount ? "settled" : current.status;

    const updated: SponsorshipAgreementRecord = {
      ...current,
      settledAmount: nextSettled,
      status: nextStatus,
      settlementEvidence: [...current.settlementEvidence, { ...evidence }],
    };

    this.agreements.set(updated.agreementId, updated);
    return updated;
  }

  public getCampaignFundingTotals(
    campaignId: string,
  ): CampaignSponsorshipTotals {
    let pledged = 0n;
    let funded = 0n;
    let settled = 0n;
    let activeAgreementCount = 0;
    let expiredAgreementCount = 0;
    let cancelledAgreementCount = 0;

    for (const raw of this.agreements.values()) {
      if (raw.campaignId !== campaignId) continue;
      const record = this.refreshExpiry(raw);

      funded += record.fundedAmount;
      settled += record.settledAmount;

      if (record.status === "cancelled") {
        cancelledAgreementCount += 1;
      } else if (record.status === "expired") {
        expiredAgreementCount += 1;
      } else {
        pledged += record.pledgedAmount;
        activeAgreementCount += 1;
      }
    }

    return {
      campaignId,
      pledged,
      funded,
      settled,
      activeAgreementCount,
      expiredAgreementCount,
      cancelledAgreementCount,
    };
  }

  private refreshExpiry(
    record: SponsorshipAgreementRecord,
  ): SponsorshipAgreementRecord {
    if (
      (record.status === "active" || record.status === "partially_funded") &&
      this.clock().getTime() >= Date.parse(record.expiresAt)
    ) {
      const expired: SponsorshipAgreementRecord = {
        ...record,
        status: "expired",
      };
      this.agreements.set(expired.agreementId, expired);
      return expired;
    }
    return record;
  }
}
