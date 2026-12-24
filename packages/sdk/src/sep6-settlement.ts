/**
 * SEP-6 Transaction Status Adapter for Asynchronous Settlement (Issue #327)
 *
 * Normalizes asynchronous SEP-6 anchor transaction status responses into a
 * versioned internal settlement domain event model with:
 * - Idempotent duplicate handling
 * - Out-of-order / stale update protection
 * - Missing / malformed status recovery tracking
 * - Offramp callback reconciliation
 */

export const SEP6_SETTLEMENT_EVENT_VERSION = "1.0.0" as const;

export type Sep6TransactionStatus =
  | "completed"
  | "pending_external"
  | "pending_anchor"
  | "pending_stellar"
  | "pending_trust"
  | "pending_user"
  | "pending_user_transfer_start"
  | "pending_user_transfer_complete"
  | "pending_customer_info_update"
  | "pending_transaction_info_update"
  | "incomplete"
  | "no_market"
  | "too_small"
  | "too_large"
  | "error"
  | "refunded"
  | "expired";

export type InternalSettlementStatus =
  | "INITIATED"
  | "PENDING_USER"
  | "PENDING_ANCHOR"
  | "SETTLING"
  | "SETTLED"
  | "FAILED"
  | "REFUNDED"
  | "EXPIRED";

export type Sep6SettlementErrorCode =
  | "MISSING_TRANSACTION_ID"
  | "MISSING_ANCHOR_DOMAIN"
  | "MISSING_STATUS"
  | "UNKNOWN_STATUS"
  | "INVALID_TIMESTAMP";

export class Sep6AdapterError extends Error {
  public readonly code: Sep6SettlementErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: Sep6SettlementErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "Sep6AdapterError";
    this.code = code;
    this.details = details;
  }
}

export function isSep6AdapterError(error: unknown): error is Sep6AdapterError {
  return error instanceof Sep6AdapterError;
}

/**
 * Raw SEP-6 transaction payload returned by an anchor's /transaction endpoint
 * or webhook notification.
 */
export interface Sep6RawTransaction {
  id?: string;
  anchorDomain?: string;
  kind?: "deposit" | "withdrawal" | "deposit-exchange" | "withdrawal-exchange";
  status?: string;
  statusEta?: number;
  amountIn?: string;
  amountInAsset?: string;
  amountOut?: string;
  amountOutAsset?: string;
  amountFee?: string;
  stellarTransactionId?: string;
  externalTransactionId?: string;
  startedAt?: string;
  updatedAt?: string;
  completedAt?: string;
  message?: string;
  refunded?: boolean;
}

/**
 * Versioned internal settlement domain event produced by the adapter.
 */
export interface Sep6SettlementEvent {
  schemaVersion: typeof SEP6_SETTLEMENT_EVENT_VERSION;
  eventId: string;
  sequence: number;
  anchorDomain: string;
  sep6TransactionId: string;
  externalTransactionId?: string;
  stellarTransactionId?: string;
  rawStatus: Sep6TransactionStatus;
  previousStatus: InternalSettlementStatus | null;
  status: InternalSettlementStatus;
  amountIn?: string;
  amountInAsset?: string;
  amountOut?: string;
  amountOutAsset?: string;
  amountFee?: string;
  sourceUpdatedAt: string;
  recordedAt: string;
  fingerprint: string;
  message?: string;
}

export interface Sep6SettlementState {
  anchorDomain: string;
  sep6TransactionId: string;
  externalTransactionId?: string;
  stellarTransactionId?: string;
  status: InternalSettlementStatus;
  rawStatus: Sep6TransactionStatus;
  sequence: number;
  lastSourceUpdatedAtMs: number;
  lastSourceUpdatedAt: string;
  lastFingerprint: string;
  amountIn?: string;
  amountInAsset?: string;
  amountOut?: string;
  amountOutAsset?: string;
  history: Sep6SettlementEvent[];
}

export type IngestOutcomeReason =
  | "applied"
  | "duplicate"
  | "out_of_order"
  | "terminal_state_locked"
  | "missing_status";

export interface Sep6IngestResult {
  applied: boolean;
  reason: IngestOutcomeReason;
  event: Sep6SettlementEvent | null;
  state: Sep6SettlementState | null;
  anomaly?: Sep6SettlementAnomaly;
}

export interface Sep6SettlementAnomaly {
  kind: "out_of_order" | "terminal_state_locked" | "missing_status" | "unknown_status";
  anchorDomain: string;
  sep6TransactionId: string;
  rawStatus?: string;
  currentStatus?: InternalSettlementStatus;
  receivedUpdatedAt?: string;
  detectedAt: string;
  recoveryHint: string;
}

export interface OfframpCallbackPayload {
  callbackId: string;
  anchorDomain: string;
  sep6TransactionId?: string;
  externalTransactionId?: string;
  stellarTransactionId?: string;
  status: InternalSettlementStatus;
  amountOut?: string;
  amountOutAsset?: string;
  receivedAt?: string;
}

export type ReconciliationStatus =
  | "MATCHED"
  | "PENDING_SYNC"
  | "STATUS_MISMATCH"
  | "AMOUNT_MISMATCH"
  | "MISSING_SEP6_RECORD";

export interface OfframpReconciliationResult {
  reconciliationStatus: ReconciliationStatus;
  callbackId: string;
  sep6TransactionId: string | null;
  settlementStatus: InternalSettlementStatus | null;
  callbackStatus: InternalSettlementStatus;
  discrepancies: string[];
}

export interface Sep6AdapterOptions {
  clock?: () => Date;
  strictMissingStatus?: boolean;
}

const SEP6_STATUS_MAP: Record<Sep6TransactionStatus, InternalSettlementStatus> = {
  incomplete: "INITIATED",
  pending_user: "PENDING_USER",
  pending_user_transfer_start: "PENDING_USER",
  pending_user_transfer_complete: "PENDING_USER",
  pending_customer_info_update: "PENDING_USER",
  pending_transaction_info_update: "PENDING_USER",
  pending_trust: "PENDING_USER",
  pending_anchor: "PENDING_ANCHOR",
  pending_external: "SETTLING",
  pending_stellar: "SETTLING",
  completed: "SETTLED",
  no_market: "FAILED",
  too_small: "FAILED",
  too_large: "FAILED",
  error: "FAILED",
  refunded: "REFUNDED",
  expired: "EXPIRED",
};

/**
 * Monotonic progression rank for non-terminal lifecycle stages.
 * Terminal states have rank 100+.
 */
const STATUS_RANK: Record<InternalSettlementStatus, number> = {
  INITIATED: 10,
  PENDING_USER: 20,
  PENDING_ANCHOR: 30,
  SETTLING: 40,
  SETTLED: 100,
  FAILED: 100,
  EXPIRED: 100,
  REFUNDED: 110,
};

const TERMINAL_STATUSES: ReadonlySet<InternalSettlementStatus> = new Set([
  "SETTLED",
  "FAILED",
  "EXPIRED",
  "REFUNDED",
]);

export function isKnownSep6Status(status: string): status is Sep6TransactionStatus {
  return Object.prototype.hasOwnProperty.call(SEP6_STATUS_MAP, status);
}

export function mapSep6Status(rawStatus: Sep6TransactionStatus): InternalSettlementStatus {
  return SEP6_STATUS_MAP[rawStatus];
}

function makeKey(anchorDomain: string, sep6TransactionId: string): string {
  return `${anchorDomain.toLowerCase()}::${sep6TransactionId}`;
}

function computeFingerprint(tx: Sep6RawTransaction, normalizedStatus: InternalSettlementStatus): string {
  return [
    tx.anchorDomain?.toLowerCase() ?? "",
    tx.id ?? "",
    tx.status ?? "",
    normalizedStatus,
    tx.amountIn ?? "",
    tx.amountOut ?? "",
    tx.stellarTransactionId ?? "",
    tx.externalTransactionId ?? "",
    tx.updatedAt ?? tx.completedAt ?? tx.startedAt ?? "",
  ].join("|");
}

function parseTimestampMs(raw: Sep6RawTransaction, fallback: Date): { iso: string; ms: number } {
  const candidate = raw.updatedAt ?? raw.completedAt ?? raw.startedAt;
  if (!candidate) {
    return { iso: fallback.toISOString(), ms: fallback.getTime() };
  }
  const parsed = Date.parse(candidate);
  if (Number.isNaN(parsed)) {
    throw new Sep6AdapterError(
      "INVALID_TIMESTAMP",
      `Invalid SEP-6 timestamp: "${candidate}"`,
      { candidate, id: raw.id }
    );
  }
  return { iso: new Date(parsed).toISOString(), ms: parsed };
}

/**
 * Stateful, deterministic adapter that normalizes SEP-6 anchor responses into
 * versioned internal settlement domain events and reconciles them against
 * offramp callbacks.
 */
export class Sep6SettlementAdapter {
  private readonly clock: () => Date;
  private readonly strictMissingStatus: boolean;
  private readonly states = new Map<string, Sep6SettlementState>();
  private readonly externalIdIndex = new Map<string, string>();
  private readonly stellarTxIndex = new Map<string, string>();
  private readonly anomalies: Sep6SettlementAnomaly[] = [];

  constructor(options: Sep6AdapterOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.strictMissingStatus = options.strictMissingStatus ?? false;
  }

  /**
   * Ingest a raw SEP-6 transaction status response.
   */
  public ingest(raw: Sep6RawTransaction): Sep6IngestResult {
    const now = this.clock();

    if (!raw.anchorDomain || raw.anchorDomain.trim() === "") {
      throw new Sep6AdapterError(
        "MISSING_ANCHOR_DOMAIN",
        "SEP-6 transaction payload is missing anchorDomain"
      );
    }

    if (!raw.id || raw.id.trim() === "") {
      throw new Sep6AdapterError(
        "MISSING_TRANSACTION_ID",
        "SEP-6 transaction payload is missing transaction id"
      );
    }

    const anchorDomain = raw.anchorDomain.trim().toLowerCase();
    const sep6TransactionId = raw.id.trim();
    const key = makeKey(anchorDomain, sep6TransactionId);
    const existing = this.states.get(key) ?? null;

    if (!raw.status || raw.status.trim() === "") {
      const anomaly: Sep6SettlementAnomaly = {
        kind: "missing_status",
        anchorDomain,
        sep6TransactionId,
        currentStatus: existing?.status,
        receivedUpdatedAt: raw.updatedAt,
        detectedAt: now.toISOString(),
        recoveryHint:
          "Re-poll anchor GET /transaction?id=<id> and verify anchor API schema compatibility.",
      };
      this.anomalies.push(anomaly);

      if (this.strictMissingStatus) {
        throw new Sep6AdapterError(
          "MISSING_STATUS",
          `SEP-6 transaction ${sep6TransactionId} is missing status`,
          { anchorDomain, sep6TransactionId }
        );
      }

      return {
        applied: false,
        reason: "missing_status",
        event: null,
        state: existing,
        anomaly,
      };
    }

    const normalizedRawStatus = raw.status.trim();
    if (!isKnownSep6Status(normalizedRawStatus)) {
      const anomaly: Sep6SettlementAnomaly = {
        kind: "unknown_status",
        anchorDomain,
        sep6TransactionId,
        rawStatus: normalizedRawStatus,
        currentStatus: existing?.status,
        receivedUpdatedAt: raw.updatedAt,
        detectedAt: now.toISOString(),
        recoveryHint:
          "Inspect anchor SEP-6 status value, confirm against SEP-6 spec, and update adapter mapping if valid.",
      };
      this.anomalies.push(anomaly);

      throw new Sep6AdapterError(
        "UNKNOWN_STATUS",
        `Unknown SEP-6 status "${normalizedRawStatus}" for transaction ${sep6TransactionId}`,
        { anchorDomain, sep6TransactionId, rawStatus: normalizedRawStatus }
      );
    }

    const mappedStatus = mapSep6Status(normalizedRawStatus);
    const { iso: sourceUpdatedAt, ms: sourceUpdatedAtMs } = parseTimestampMs(raw, now);
    const fingerprint = computeFingerprint(
      { ...raw, anchorDomain, id: sep6TransactionId, status: normalizedRawStatus },
      mappedStatus
    );

    if (existing) {
      // Exact duplicate or same status with same/older timestamp
      if (
        existing.lastFingerprint === fingerprint ||
        (existing.status === mappedStatus &&
          existing.rawStatus === normalizedRawStatus &&
          sourceUpdatedAtMs <= existing.lastSourceUpdatedAtMs)
      ) {
        return {
          applied: false,
          reason: "duplicate",
          event: null,
          state: existing,
        };
      }

      // Terminal state lock (allow SETTLED -> REFUNDED only if anchor explicitly transitions to refunded)
      if (TERMINAL_STATUSES.has(existing.status)) {
        const allowRefundAfterSettled =
          existing.status === "SETTLED" && mappedStatus === "REFUNDED";
        if (!allowRefundAfterSettled) {
          const anomaly: Sep6SettlementAnomaly = {
            kind: "terminal_state_locked",
            anchorDomain,
            sep6TransactionId,
            rawStatus: normalizedRawStatus,
            currentStatus: existing.status,
            receivedUpdatedAt: sourceUpdatedAt,
            detectedAt: now.toISOString(),
            recoveryHint:
              "Transaction is already in a terminal state; verify whether anchor issued a late webhook or manual reversal.",
          };
          this.anomalies.push(anomaly);
          return {
            applied: false,
            reason: "terminal_state_locked",
            event: null,
            state: existing,
            anomaly,
          };
        }
      }

      // Out-of-order check: older timestamp OR backward lifecycle rank
      const isOlderTimestamp = sourceUpdatedAtMs < existing.lastSourceUpdatedAtMs;
      const isBackwardRank = STATUS_RANK[mappedStatus] < STATUS_RANK[existing.status];
      if (isOlderTimestamp || isBackwardRank) {
        const anomaly: Sep6SettlementAnomaly = {
          kind: "out_of_order",
          anchorDomain,
          sep6TransactionId,
          rawStatus: normalizedRawStatus,
          currentStatus: existing.status,
          receivedUpdatedAt: sourceUpdatedAt,
          detectedAt: now.toISOString(),
          recoveryHint:
            "Ignore stale webhook; if state appears stuck, query anchor GET /transaction to confirm authoritative status.",
        };
        this.anomalies.push(anomaly);
        return {
          applied: false,
          reason: "out_of_order",
          event: null,
          state: existing,
          anomaly,
        };
      }
    }

    const nextSequence = existing ? existing.sequence + 1 : 1;
    const event: Sep6SettlementEvent = {
      schemaVersion: SEP6_SETTLEMENT_EVENT_VERSION,
      eventId: `${anchorDomain}:${sep6TransactionId}:v${nextSequence}`,
      sequence: nextSequence,
      anchorDomain,
      sep6TransactionId,
      externalTransactionId: raw.externalTransactionId ?? existing?.externalTransactionId,
      stellarTransactionId: raw.stellarTransactionId ?? existing?.stellarTransactionId,
      rawStatus: normalizedRawStatus,
      previousStatus: existing ? existing.status : null,
      status: mappedStatus,
      amountIn: raw.amountIn ?? existing?.amountIn,
      amountInAsset: raw.amountInAsset ?? existing?.amountInAsset,
      amountOut: raw.amountOut ?? existing?.amountOut,
      amountOutAsset: raw.amountOutAsset ?? existing?.amountOutAsset,
      amountFee: raw.amountFee,
      sourceUpdatedAt,
      recordedAt: now.toISOString(),
      fingerprint,
      message: raw.message,
    };

    const nextState: Sep6SettlementState = {
      anchorDomain,
      sep6TransactionId,
      externalTransactionId: event.externalTransactionId,
      stellarTransactionId: event.stellarTransactionId,
      status: mappedStatus,
      rawStatus: normalizedRawStatus,
      sequence: nextSequence,
      lastSourceUpdatedAtMs: sourceUpdatedAtMs,
      lastSourceUpdatedAt: sourceUpdatedAt,
      lastFingerprint: fingerprint,
      amountIn: event.amountIn,
      amountInAsset: event.amountInAsset,
      amountOut: event.amountOut,
      amountOutAsset: event.amountOutAsset,
      history: existing ? [...existing.history, event] : [event],
    };

    this.states.set(key, nextState);
    if (nextState.externalTransactionId) {
      this.externalIdIndex.set(nextState.externalTransactionId, key);
    }
    if (nextState.stellarTransactionId) {
      this.stellarTxIndex.set(nextState.stellarTransactionId, key);
    }

    return {
      applied: true,
      reason: "applied",
      event,
      state: nextState,
    };
  }

  /**
   * Reconcile an offramp callback against the normalized SEP-6 settlement state.
   */
  public reconcileWithOfframpCallback(
    callback: OfframpCallbackPayload
  ): OfframpReconciliationResult {
    let state: Sep6SettlementState | undefined;

    if (callback.sep6TransactionId) {
      state = this.states.get(
        makeKey(callback.anchorDomain, callback.sep6TransactionId)
      );
    }
    if (!state && callback.externalTransactionId) {
      const key = this.externalIdIndex.get(callback.externalTransactionId);
      if (key) state = this.states.get(key);
    }
    if (!state && callback.stellarTransactionId) {
      const key = this.stellarTxIndex.get(callback.stellarTransactionId);
      if (key) state = this.states.get(key);
    }

    if (!state) {
      return {
        reconciliationStatus: "MISSING_SEP6_RECORD",
        callbackId: callback.callbackId,
        sep6TransactionId: callback.sep6TransactionId ?? null,
        settlementStatus: null,
        callbackStatus: callback.status,
        discrepancies: ["No matching SEP-6 settlement record found for offramp callback."],
      };
    }

    const discrepancies: string[] = [];

    if (
      callback.amountOut !== undefined &&
      state.amountOut !== undefined &&
      callback.amountOut !== state.amountOut
    ) {
      discrepancies.push(
        `amountOut mismatch: sep6=${state.amountOut}, callback=${callback.amountOut}`
      );
      return {
        reconciliationStatus: "AMOUNT_MISMATCH",
        callbackId: callback.callbackId,
        sep6TransactionId: state.sep6TransactionId,
        settlementStatus: state.status,
        callbackStatus: callback.status,
        discrepancies,
      };
    }

    if (
      callback.amountOutAsset !== undefined &&
      state.amountOutAsset !== undefined &&
      callback.amountOutAsset !== state.amountOutAsset
    ) {
      discrepancies.push(
        `amountOutAsset mismatch: sep6=${state.amountOutAsset}, callback=${callback.amountOutAsset}`
      );
      return {
        reconciliationStatus: "AMOUNT_MISMATCH",
        callbackId: callback.callbackId,
        sep6TransactionId: state.sep6TransactionId,
        settlementStatus: state.status,
        callbackStatus: callback.status,
        discrepancies,
      };
    }

    if (state.status === callback.status) {
      return {
        reconciliationStatus: "MATCHED",
        callbackId: callback.callbackId,
        sep6TransactionId: state.sep6TransactionId,
        settlementStatus: state.status,
        callbackStatus: callback.status,
        discrepancies: [],
      };
    }

    // If neither is terminal or one is behind in non-terminal progression, mark PENDING_SYNC
    if (!TERMINAL_STATUSES.has(state.status) || !TERMINAL_STATUSES.has(callback.status)) {
      discrepancies.push(
        `Pending sync: sep6=${state.status}, callback=${callback.status}`
      );
      return {
        reconciliationStatus: "PENDING_SYNC",
        callbackId: callback.callbackId,
        sep6TransactionId: state.sep6TransactionId,
        settlementStatus: state.status,
        callbackStatus: callback.status,
        discrepancies,
      };
    }

    discrepancies.push(
      `Terminal status mismatch: sep6=${state.status}, callback=${callback.status}`
    );
    return {
      reconciliationStatus: "STATUS_MISMATCH",
      callbackId: callback.callbackId,
      sep6TransactionId: state.sep6TransactionId,
      settlementStatus: state.status,
      callbackStatus: callback.status,
      discrepancies,
    };
  }

  public getState(anchorDomain: string, sep6TransactionId: string): Sep6SettlementState | null {
    return this.states.get(makeKey(anchorDomain, sep6TransactionId)) ?? null;
  }

  public getAnomalies(): readonly Sep6SettlementAnomaly[] {
    return [...this.anomalies];
  }
}
