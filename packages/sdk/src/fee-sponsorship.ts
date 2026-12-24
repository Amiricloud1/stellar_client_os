/**
 * Protocol Fee Sponsorship with Explicit Relayer Budgets (Issue #331)
 *
 * Allows approved relayers to sponsor Soroban transaction resource fees without
 * ever taking custody of user assets or signing user authorization.
 *
 * Invariants:
 * 1. User authorization is independently verified from the user's own signature.
 * 2. Relayers only pay Soroban resource fees; relayerCustody is always false.
 * 3. Relayers are subject to explicit eligibility, per-operation fee limits,
 *    operation/contract allowlists, sliding-window rate limits, replay
 *    protection, and strict budget accounting.
 */

import { createHash } from "node:crypto";

export const FEE_SPONSORSHIP_SCHEMA_VERSION = "1.0.0" as const;

export type FeeSponsorshipErrorCode =
  | "RELAYER_NOT_FOUND"
  | "RELAYER_INACTIVE"
  | "OPERATION_DENIED"
  | "CONTRACT_DENIED"
  | "PER_OP_LIMIT_EXCEEDED"
  | "BUDGET_EXHAUSTED"
  | "RATE_LIMIT_EXCEEDED"
  | "REPLAY_DETECTED"
  | "INVALID_USER_AUTHORIZATION"
  | "AUTHORIZATION_EXPIRED"
  | "CUSTODY_VIOLATION"
  | "INVALID_FEE_AMOUNT"
  | "RECEIPT_NOT_FOUND";

export class FeeSponsorshipError extends Error {
  public readonly code: FeeSponsorshipErrorCode;

  constructor(code: FeeSponsorshipErrorCode, message: string) {
    super(message);
    this.name = "FeeSponsorshipError";
    this.code = code;
  }
}

export function isFeeSponsorshipError(error: unknown): error is FeeSponsorshipError {
  return error instanceof FeeSponsorshipError;
}

export interface RelayerConfig {
  relayerId: string;
  relayerAddress: string;
  active: boolean;
  totalBudgetStroops: bigint;
  maxFeePerOpStroops: bigint;
  maxOpsPerWindow: number;
  windowSeconds: number;
  allowedOperations: string[];
  allowedContracts: string[];
}

export interface RelayerBudgetState {
  relayerId: string;
  relayerAddress: string;
  active: boolean;
  totalBudgetStroops: bigint;
  spentStroops: bigint;
  remainingStroops: bigint;
  sponsoredOpCount: number;
}

export interface UserAuthorizationProof {
  userAddress: string;
  contractId: string;
  operation: string;
  payloadHash: string;
  nonce: string;
  expiresAt: number;
  /** Independently verifiable user signature over the canonical auth payload. */
  signature: string;
}

export interface SponsorshipRequest {
  relayerId: string;
  estimatedFeeStroops: bigint;
  userAuth: UserAuthorizationProof;
  /** Optional asset recipient; must never equal the relayer address for fee sponsorship. */
  assetRecipient?: string;
}

export interface UnsponsoredRequest {
  estimatedFeeStroops: bigint;
  userAuth: UserAuthorizationProof;
}

export interface SponsorshipReceipt {
  schemaVersion: typeof FEE_SPONSORSHIP_SCHEMA_VERSION;
  receiptId: string;
  mode: "SPONSORED" | "UNSPONSORED";
  relayerId: string | null;
  feePayer: string;
  userAddress: string;
  contractId: string;
  operation: string;
  reservedFeeStroops: bigint;
  actualFeeStroops: bigint | null;
  userAuthorized: true;
  relayerCustody: false;
  createdAt: number;
}

export type UserAuthorizationVerifier = (auth: UserAuthorizationProof) => boolean;

/**
 * Deterministic canonical signature helper for tests and local-network flows.
 */
export function computeCanonicalAuthSignature(
  auth: Omit<UserAuthorizationProof, "signature">
): string {
  const canonical = [
    auth.userAddress,
    auth.contractId,
    auth.operation,
    auth.payloadHash,
    auth.nonce,
    String(auth.expiresAt),
  ].join("|");
  return createHash("sha256").update(canonical).digest("hex");
}

export function defaultUserAuthorizationVerifier(auth: UserAuthorizationProof): boolean {
  if (!auth.signature || !auth.userAddress) return false;
  const expected = computeCanonicalAuthSignature({
    userAddress: auth.userAddress,
    contractId: auth.contractId,
    operation: auth.operation,
    payloadHash: auth.payloadHash,
    nonce: auth.nonce,
    expiresAt: auth.expiresAt,
  });
  return auth.signature === expected;
}

/**
 * Manages relayer eligibility, per-operation limits, budget accounting,
 * abuse controls, and independent user authorization verification.
 */
export class FeeSponsorshipManager {
  private readonly clock: () => number;
  private readonly verifyUserAuth: UserAuthorizationVerifier;
  private readonly relayers = new Map<
    string,
    RelayerConfig & { spentStroops: bigint; sponsoredOpCount: number; opTimestamps: number[] }
  >();
  private readonly usedNonces = new Set<string>();
  private readonly receipts = new Map<string, SponsorshipReceipt>();
  private receiptSeq = 0;

  constructor(
    options: {
      clock?: () => number;
      verifyUserAuth?: UserAuthorizationVerifier;
    } = {}
  ) {
    this.clock = options.clock ?? (() => Date.now());
    this.verifyUserAuth = options.verifyUserAuth ?? defaultUserAuthorizationVerifier;
  }

  public registerRelayer(config: RelayerConfig): RelayerBudgetState {
    if (config.totalBudgetStroops < 0n || config.maxFeePerOpStroops <= 0n) {
      throw new FeeSponsorshipError(
        "INVALID_FEE_AMOUNT",
        "Relayer budget and per-op fee limit must be valid positive amounts"
      );
    }
    this.relayers.set(config.relayerId, {
      ...config,
      allowedOperations: [...config.allowedOperations],
      allowedContracts: [...config.allowedContracts],
      spentStroops: 0n,
      sponsoredOpCount: 0,
      opTimestamps: [],
    });
    return this.getRelayerBudget(config.relayerId);
  }

  public setRelayerActive(relayerId: string, active: boolean): void {
    const relayer = this.relayers.get(relayerId);
    if (!relayer) {
      throw new FeeSponsorshipError("RELAYER_NOT_FOUND", `Relayer ${relayerId} not found`);
    }
    relayer.active = active;
  }

  private assertValidUserAuth(auth: UserAuthorizationProof, now: number): void {
    if (now >= auth.expiresAt) {
      throw new FeeSponsorshipError(
        "AUTHORIZATION_EXPIRED",
        `User authorization expired at ${auth.expiresAt}`
      );
    }
    const nonceKey = `${auth.userAddress}::${auth.nonce}`;
    if (this.usedNonces.has(nonceKey)) {
      throw new FeeSponsorshipError(
        "REPLAY_DETECTED",
        `User authorization nonce "${auth.nonce}" has already been used`
      );
    }
    if (!this.verifyUserAuth(auth)) {
      throw new FeeSponsorshipError(
        "INVALID_USER_AUTHORIZATION",
        "User transaction authorization signature failed independent verification"
      );
    }
  }

  /**
   * Sponsors a Soroban transaction's resource fee via an approved relayer.
   */
  public sponsorTransaction(request: SponsorshipRequest): SponsorshipReceipt {
    const now = this.clock();
    const relayer = this.relayers.get(request.relayerId);
    if (!relayer) {
      throw new FeeSponsorshipError(
        "RELAYER_NOT_FOUND",
        `Relayer ${request.relayerId} is not registered`
      );
    }
    if (!relayer.active) {
      throw new FeeSponsorshipError(
        "RELAYER_INACTIVE",
        `Relayer ${request.relayerId} is inactive`
      );
    }
    if (request.estimatedFeeStroops <= 0n) {
      throw new FeeSponsorshipError(
        "INVALID_FEE_AMOUNT",
        "estimatedFeeStroops must be positive"
      );
    }

    // Non-custodial invariant: relayer must never be the user or asset recipient
    if (
      request.userAuth.userAddress === relayer.relayerAddress ||
      (request.assetRecipient && request.assetRecipient === relayer.relayerAddress)
    ) {
      throw new FeeSponsorshipError(
        "CUSTODY_VIOLATION",
        "Relayer cannot act as user signer or asset custodian in a sponsored flow"
      );
    }

    // Verify operation and contract allowlists
    if (!relayer.allowedContracts.includes(request.userAuth.contractId)) {
      throw new FeeSponsorshipError(
        "CONTRACT_DENIED",
        `Contract ${request.userAuth.contractId} is not allowed for relayer ${relayer.relayerId}`
      );
    }
    if (!relayer.allowedOperations.includes(request.userAuth.operation)) {
      throw new FeeSponsorshipError(
        "OPERATION_DENIED",
        `Operation "${request.userAuth.operation}" is not allowed for relayer ${relayer.relayerId}`
      );
    }

    // Per-operation limit
    if (request.estimatedFeeStroops > relayer.maxFeePerOpStroops) {
      throw new FeeSponsorshipError(
        "PER_OP_LIMIT_EXCEEDED",
        `Estimated fee ${request.estimatedFeeStroops} exceeds relayer per-op limit ${relayer.maxFeePerOpStroops}`
      );
    }

    // Sliding-window rate limit
    const windowStart = now - relayer.windowSeconds * 1000;
    relayer.opTimestamps = relayer.opTimestamps.filter((ts) => ts >= windowStart);
    if (relayer.opTimestamps.length >= relayer.maxOpsPerWindow) {
      throw new FeeSponsorshipError(
        "RATE_LIMIT_EXCEEDED",
        `Relayer ${relayer.relayerId} exceeded ${relayer.maxOpsPerWindow} ops per ${relayer.windowSeconds}s window`
      );
    }

    // Budget accounting
    const remaining = relayer.totalBudgetStroops - relayer.spentStroops;
    if (request.estimatedFeeStroops > remaining) {
      throw new FeeSponsorshipError(
        "BUDGET_EXHAUSTED",
        `Relayer ${relayer.relayerId} remaining budget ${remaining} is insufficient for ${request.estimatedFeeStroops}`
      );
    }

    // Independent user authorization verification
    this.assertValidUserAuth(request.userAuth, now);

    // Commit reservation
    this.usedNonces.add(`${request.userAuth.userAddress}::${request.userAuth.nonce}`);
    relayer.spentStroops += request.estimatedFeeStroops;
    relayer.sponsoredOpCount += 1;
    relayer.opTimestamps.push(now);

    this.receiptSeq += 1;
    const receipt: SponsorshipReceipt = {
      schemaVersion: FEE_SPONSORSHIP_SCHEMA_VERSION,
      receiptId: `spon-${this.receiptSeq}`,
      mode: "SPONSORED",
      relayerId: relayer.relayerId,
      feePayer: relayer.relayerAddress,
      userAddress: request.userAuth.userAddress,
      contractId: request.userAuth.contractId,
      operation: request.userAuth.operation,
      reservedFeeStroops: request.estimatedFeeStroops,
      actualFeeStroops: null,
      userAuthorized: true,
      relayerCustody: false,
      createdAt: now,
    };

    this.receipts.set(receipt.receiptId, receipt);
    return { ...receipt };
  }

  /**
   * Executes an unsponsored user-paid transaction flow without touching any
   * relayer budget.
   */
  public executeUnsponsored(request: UnsponsoredRequest): SponsorshipReceipt {
    const now = this.clock();
    if (request.estimatedFeeStroops <= 0n) {
      throw new FeeSponsorshipError(
        "INVALID_FEE_AMOUNT",
        "estimatedFeeStroops must be positive"
      );
    }
    this.assertValidUserAuth(request.userAuth, now);
    this.usedNonces.add(`${request.userAuth.userAddress}::${request.userAuth.nonce}`);

    this.receiptSeq += 1;
    const receipt: SponsorshipReceipt = {
      schemaVersion: FEE_SPONSORSHIP_SCHEMA_VERSION,
      receiptId: `unspon-${this.receiptSeq}`,
      mode: "UNSPONSORED",
      relayerId: null,
      feePayer: request.userAuth.userAddress,
      userAddress: request.userAuth.userAddress,
      contractId: request.userAuth.contractId,
      operation: request.userAuth.operation,
      reservedFeeStroops: request.estimatedFeeStroops,
      actualFeeStroops: request.estimatedFeeStroops,
      userAuthorized: true,
      relayerCustody: false,
      createdAt: now,
    };
    this.receipts.set(receipt.receiptId, receipt);
    return { ...receipt };
  }

  /**
   * Reconciles the actual on-chain fee charged against the reserved fee,
   * refunding any unused stroops back to the relayer's remaining budget.
   */
  public reconcileActualFee(receiptId: string, actualFeeStroops: bigint): SponsorshipReceipt {
    const receipt = this.receipts.get(receiptId);
    if (!receipt) {
      throw new FeeSponsorshipError("RECEIPT_NOT_FOUND", `Receipt ${receiptId} not found`);
    }
    if (actualFeeStroops < 0n || actualFeeStroops > receipt.reservedFeeStroops) {
      throw new FeeSponsorshipError(
        "INVALID_FEE_AMOUNT",
        `Actual fee ${actualFeeStroops} must be within [0, ${receipt.reservedFeeStroops}]`
      );
    }

    if (receipt.mode === "SPONSORED" && receipt.relayerId && receipt.actualFeeStroops === null) {
      const relayer = this.relayers.get(receipt.relayerId);
      if (relayer) {
        const refund = receipt.reservedFeeStroops - actualFeeStroops;
        relayer.spentStroops -= refund;
      }
    }

    receipt.actualFeeStroops = actualFeeStroops;
    return { ...receipt };
  }

  public getRelayerBudget(relayerId: string): RelayerBudgetState {
    const relayer = this.relayers.get(relayerId);
    if (!relayer) {
      throw new FeeSponsorshipError("RELAYER_NOT_FOUND", `Relayer ${relayerId} not found`);
    }
    return {
      relayerId: relayer.relayerId,
      relayerAddress: relayer.relayerAddress,
      active: relayer.active,
      totalBudgetStroops: relayer.totalBudgetStroops,
      spentStroops: relayer.spentStroops,
      remainingStroops: relayer.totalBudgetStroops - relayer.spentStroops,
      sponsoredOpCount: relayer.sponsoredOpCount,
    };
  }
}
