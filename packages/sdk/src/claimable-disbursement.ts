/**
 * Recipient-Claimed Disbursements for Large Beneficiary Cohorts (Issue #330)
 *
 * Supports deferred recipient claims where direct bulk token transfers are too
 * costly or operationally fragile. Provides:
 * - Claimable allocation records with expiry, revocation authority, and
 *   explicit unclaimed-fund disposition
 * - Replay protection via unique claim nonces
 * - Partial claims, recipient changes, and unclaimed fund sweeping
 * - Strict allocation conservation invariant verification
 */

export const CLAIMABLE_DISBURSEMENT_SCHEMA_VERSION = "1.0.0" as const;

export type UnclaimedFundDisposition =
  | "RETURN_TO_TREASURY"
  | "ROLLOVER_TO_NEXT_COHORT"
  | "BURN";

export type ClaimableDisbursementErrorCode =
  | "COHORT_ALREADY_EXISTS"
  | "COHORT_NOT_FOUND"
  | "ALLOCATION_ALREADY_EXISTS"
  | "ALLOCATION_NOT_FOUND"
  | "INSUFFICIENT_COHORT_POOL"
  | "INVALID_AMOUNT"
  | "INVALID_EXPIRY"
  | "UNAUTHORIZED"
  | "ALLOCATION_EXPIRED"
  | "ALLOCATION_REVOKED"
  | "DUPLICATE_CLAIM"
  | "EXCEEDS_REMAINING"
  | "NOTHING_TO_SWEEP";

export class ClaimableDisbursementError extends Error {
  public readonly code: ClaimableDisbursementErrorCode;

  constructor(code: ClaimableDisbursementErrorCode, message: string) {
    super(message);
    this.name = "ClaimableDisbursementError";
    this.code = code;
  }
}

export function isClaimableDisbursementError(
  error: unknown
): error is ClaimableDisbursementError {
  return error instanceof ClaimableDisbursementError;
}

export interface DisbursementCohort {
  cohortId: string;
  tokenAddress: string;
  fundedAmount: bigint;
  allocatedAmount: bigint;
  claimedAmount: bigint;
  sweptUnclaimedAmount: bigint;
  revocationAuthority: string;
  unclaimedDisposition: UnclaimedFundDisposition;
  treasuryAddress: string;
  createdAt: number;
}

export interface ClaimableAllocation {
  schemaVersion: typeof CLAIMABLE_DISBURSEMENT_SCHEMA_VERSION;
  allocationId: string;
  cohortId: string;
  tokenAddress: string;
  recipient: string;
  totalAllocated: bigint;
  claimedAmount: bigint;
  remainingAmount: bigint;
  expiresAt: number;
  revoked: boolean;
  revokedAt: number | null;
  swept: boolean;
  sweptAmount: bigint;
  revocationAuthority: string;
  unclaimedDisposition: UnclaimedFundDisposition;
  createdAt: number;
  updatedAt: number;
}

export interface CreateCohortInput {
  cohortId: string;
  tokenAddress: string;
  fundedAmount: bigint;
  revocationAuthority: string;
  unclaimedDisposition: UnclaimedFundDisposition;
  treasuryAddress: string;
}

export interface CreateAllocationInput {
  allocationId: string;
  cohortId: string;
  recipient: string;
  amount: bigint;
  expiresAt: number;
}

export interface ClaimAllocationInput {
  allocationId: string;
  caller: string;
  amount: bigint;
  claimNonce: string;
}

export interface ClaimReceipt {
  allocationId: string;
  cohortId: string;
  recipient: string;
  claimedAmount: bigint;
  remainingAmount: bigint;
  claimNonce: string;
  claimedAt: number;
}

export interface ChangeRecipientInput {
  allocationId: string;
  authority: string;
  newRecipient: string;
}

export interface RevokeAllocationInput {
  allocationId: string;
  authority: string;
}

export interface UnclaimedSweepRecord {
  cohortId: string;
  allocationIds: string[];
  totalSwept: bigint;
  disposition: UnclaimedFundDisposition;
  destination: string;
  sweptAt: number;
}

export interface ConservationProof {
  cohortId: string;
  conserved: boolean;
  fundedAmount: bigint;
  totalClaimed: bigint;
  totalActiveRemaining: bigint;
  totalSweptUnclaimed: bigint;
  unallocatedPool: bigint;
  accountedTotal: bigint;
}

/**
 * Deterministic manager for recipient-claimed disbursements.
 */
export class ClaimableDisbursementManager {
  private readonly clock: () => number;
  private readonly cohorts = new Map<string, DisbursementCohort>();
  private readonly allocations = new Map<string, ClaimableAllocation>();
  private readonly usedClaimNonces = new Set<string>();
  private readonly sweepRecords: UnclaimedSweepRecord[] = [];

  constructor(options: { clock?: () => number } = {}) {
    this.clock = options.clock ?? (() => Date.now());
  }

  public createCohort(input: CreateCohortInput): DisbursementCohort {
    if (this.cohorts.has(input.cohortId)) {
      throw new ClaimableDisbursementError(
        "COHORT_ALREADY_EXISTS",
        `Cohort ${input.cohortId} already exists`
      );
    }
    if (input.fundedAmount <= 0n) {
      throw new ClaimableDisbursementError(
        "INVALID_AMOUNT",
        "Cohort fundedAmount must be positive"
      );
    }

    const cohort: DisbursementCohort = {
      cohortId: input.cohortId,
      tokenAddress: input.tokenAddress,
      fundedAmount: input.fundedAmount,
      allocatedAmount: 0n,
      claimedAmount: 0n,
      sweptUnclaimedAmount: 0n,
      revocationAuthority: input.revocationAuthority,
      unclaimedDisposition: input.unclaimedDisposition,
      treasuryAddress: input.treasuryAddress,
      createdAt: this.clock(),
    };
    this.cohorts.set(input.cohortId, cohort);
    return { ...cohort };
  }

  public createAllocation(input: CreateAllocationInput): ClaimableAllocation {
    const cohort = this.cohorts.get(input.cohortId);
    if (!cohort) {
      throw new ClaimableDisbursementError(
        "COHORT_NOT_FOUND",
        `Cohort ${input.cohortId} not found`
      );
    }
    if (this.allocations.has(input.allocationId)) {
      throw new ClaimableDisbursementError(
        "ALLOCATION_ALREADY_EXISTS",
        `Allocation ${input.allocationId} already exists`
      );
    }
    if (input.amount <= 0n) {
      throw new ClaimableDisbursementError(
        "INVALID_AMOUNT",
        "Allocation amount must be positive"
      );
    }
    const now = this.clock();
    if (input.expiresAt <= now) {
      throw new ClaimableDisbursementError(
        "INVALID_EXPIRY",
        "Allocation expiresAt must be in the future"
      );
    }
    if (cohort.allocatedAmount + input.amount > cohort.fundedAmount) {
      throw new ClaimableDisbursementError(
        "INSUFFICIENT_COHORT_POOL",
        `Cohort ${input.cohortId} has insufficient unallocated funds`
      );
    }

    cohort.allocatedAmount += input.amount;

    const allocation: ClaimableAllocation = {
      schemaVersion: CLAIMABLE_DISBURSEMENT_SCHEMA_VERSION,
      allocationId: input.allocationId,
      cohortId: input.cohortId,
      tokenAddress: cohort.tokenAddress,
      recipient: input.recipient,
      totalAllocated: input.amount,
      claimedAmount: 0n,
      remainingAmount: input.amount,
      expiresAt: input.expiresAt,
      revoked: false,
      revokedAt: null,
      swept: false,
      sweptAmount: 0n,
      revocationAuthority: cohort.revocationAuthority,
      unclaimedDisposition: cohort.unclaimedDisposition,
      createdAt: now,
      updatedAt: now,
    };

    this.allocations.set(input.allocationId, allocation);
    return { ...allocation };
  }

  public claim(input: ClaimAllocationInput): ClaimReceipt {
    const allocation = this.allocations.get(input.allocationId);
    if (!allocation) {
      throw new ClaimableDisbursementError(
        "ALLOCATION_NOT_FOUND",
        `Allocation ${input.allocationId} not found`
      );
    }

    const replayKey = `${input.allocationId}::${input.claimNonce}`;
    if (this.usedClaimNonces.has(replayKey)) {
      throw new ClaimableDisbursementError(
        "DUPLICATE_CLAIM",
        `Claim nonce "${input.claimNonce}" already used for allocation ${input.allocationId}`
      );
    }

    if (allocation.recipient !== input.caller) {
      throw new ClaimableDisbursementError(
        "UNAUTHORIZED",
        `Caller ${input.caller} is not the authorized recipient`
      );
    }
    if (allocation.revoked) {
      throw new ClaimableDisbursementError(
        "ALLOCATION_REVOKED",
        `Allocation ${input.allocationId} has been revoked`
      );
    }

    const now = this.clock();
    if (now >= allocation.expiresAt) {
      throw new ClaimableDisbursementError(
        "ALLOCATION_EXPIRED",
        `Allocation ${input.allocationId} expired at ${allocation.expiresAt}`
      );
    }

    if (input.amount <= 0n) {
      throw new ClaimableDisbursementError(
        "INVALID_AMOUNT",
        "Claim amount must be positive"
      );
    }
    if (input.amount > allocation.remainingAmount) {
      throw new ClaimableDisbursementError(
        "EXCEEDS_REMAINING",
        `Claim amount ${input.amount} exceeds remaining ${allocation.remainingAmount}`
      );
    }

    const cohort = this.cohorts.get(allocation.cohortId)!;
    this.usedClaimNonces.add(replayKey);
    allocation.claimedAmount += input.amount;
    allocation.remainingAmount -= input.amount;
    allocation.updatedAt = now;
    cohort.claimedAmount += input.amount;

    return {
      allocationId: allocation.allocationId,
      cohortId: allocation.cohortId,
      recipient: allocation.recipient,
      claimedAmount: input.amount,
      remainingAmount: allocation.remainingAmount,
      claimNonce: input.claimNonce,
      claimedAt: now,
    };
  }

  public changeRecipient(input: ChangeRecipientInput): ClaimableAllocation {
    const allocation = this.allocations.get(input.allocationId);
    if (!allocation) {
      throw new ClaimableDisbursementError(
        "ALLOCATION_NOT_FOUND",
        `Allocation ${input.allocationId} not found`
      );
    }
    if (allocation.revocationAuthority !== input.authority) {
      throw new ClaimableDisbursementError(
        "UNAUTHORIZED",
        "Only revocationAuthority may change allocation recipient"
      );
    }
    if (allocation.revoked) {
      throw new ClaimableDisbursementError(
        "ALLOCATION_REVOKED",
        "Cannot change recipient of a revoked allocation"
      );
    }
    const now = this.clock();
    if (now >= allocation.expiresAt) {
      throw new ClaimableDisbursementError(
        "ALLOCATION_EXPIRED",
        "Cannot change recipient of an expired allocation"
      );
    }

    allocation.recipient = input.newRecipient;
    allocation.updatedAt = now;
    return { ...allocation };
  }

  public revokeAllocation(input: RevokeAllocationInput): ClaimableAllocation {
    const allocation = this.allocations.get(input.allocationId);
    if (!allocation) {
      throw new ClaimableDisbursementError(
        "ALLOCATION_NOT_FOUND",
        `Allocation ${input.allocationId} not found`
      );
    }
    if (allocation.revocationAuthority !== input.authority) {
      throw new ClaimableDisbursementError(
        "UNAUTHORIZED",
        "Only revocationAuthority may revoke an allocation"
      );
    }
    if (allocation.revoked) {
      return { ...allocation };
    }

    const now = this.clock();
    allocation.revoked = true;
    allocation.revokedAt = now;
    allocation.updatedAt = now;
    return { ...allocation };
  }

  /**
   * Sweeps unclaimed remaining funds from expired or revoked allocations
   * according to the cohort's configured unclaimedDisposition.
   */
  public sweepUnclaimed(cohortId: string): UnclaimedSweepRecord {
    const cohort = this.cohorts.get(cohortId);
    if (!cohort) {
      throw new ClaimableDisbursementError(
        "COHORT_NOT_FOUND",
        `Cohort ${cohortId} not found`
      );
    }

    const now = this.clock();
    const sweptIds: string[] = [];
    let totalSwept = 0n;

    for (const allocation of this.allocations.values()) {
      if (allocation.cohortId !== cohortId) continue;
      if (allocation.swept || allocation.remainingAmount === 0n) continue;

      const isEligible = allocation.revoked || now >= allocation.expiresAt;
      if (!isEligible) continue;

      const sweepable = allocation.remainingAmount;
      allocation.remainingAmount = 0n;
      allocation.swept = true;
      allocation.sweptAmount = sweepable;
      allocation.updatedAt = now;

      totalSwept += sweepable;
      sweptIds.push(allocation.allocationId);
    }

    if (totalSwept === 0n) {
      throw new ClaimableDisbursementError(
        "NOTHING_TO_SWEEP",
        `No expired or revoked unclaimed funds available to sweep in cohort ${cohortId}`
      );
    }

    cohort.sweptUnclaimedAmount += totalSwept;

    const record: UnclaimedSweepRecord = {
      cohortId,
      allocationIds: sweptIds,
      totalSwept,
      disposition: cohort.unclaimedDisposition,
      destination:
        cohort.unclaimedDisposition === "BURN" ? "BURN_ADDRESS" : cohort.treasuryAddress,
      sweptAt: now,
    };
    this.sweepRecords.push(record);
    return record;
  }

  /**
   * Proves strict conservation of funds for a cohort:
   * fundedAmount == totalClaimed + totalActiveRemaining + totalSweptUnclaimed + unallocatedPool
   */
  public verifyConservation(cohortId: string): ConservationProof {
    const cohort = this.cohorts.get(cohortId);
    if (!cohort) {
      throw new ClaimableDisbursementError(
        "COHORT_NOT_FOUND",
        `Cohort ${cohortId} not found`
      );
    }

    let totalClaimed = 0n;
    let totalActiveRemaining = 0n;
    let totalSweptUnclaimed = 0n;

    for (const allocation of this.allocations.values()) {
      if (allocation.cohortId !== cohortId) continue;
      totalClaimed += allocation.claimedAmount;
      totalActiveRemaining += allocation.remainingAmount;
      totalSweptUnclaimed += allocation.sweptAmount;
    }

    const unallocatedPool = cohort.fundedAmount - cohort.allocatedAmount;
    const accountedTotal =
      totalClaimed + totalActiveRemaining + totalSweptUnclaimed + unallocatedPool;

    return {
      cohortId,
      conserved: accountedTotal === cohort.fundedAmount,
      fundedAmount: cohort.fundedAmount,
      totalClaimed,
      totalActiveRemaining,
      totalSweptUnclaimed,
      unallocatedPool,
      accountedTotal,
    };
  }

  public getAllocation(allocationId: string): ClaimableAllocation | null {
    const a = this.allocations.get(allocationId);
    return a ? { ...a } : null;
  }

  public getCohort(cohortId: string): DisbursementCohort | null {
    const c = this.cohorts.get(cohortId);
    return c ? { ...c } : null;
  }

  public getSweepRecords(): readonly UnclaimedSweepRecord[] {
    return [...this.sweepRecords];
  }
}
