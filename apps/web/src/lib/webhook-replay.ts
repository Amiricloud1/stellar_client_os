import { randomUUID } from "node:crypto";

/**
 * Safe webhook delivery replay tooling (issue #386).
 *
 * The helpers in this module are pure and deterministic so that replay
 * approval, payload redaction, idempotency preservation and audit records can
 * be tested without a network, a database, or live subscriber secrets.
 *
 * Core guarantees:
 * - A replay always requires a human-readable reason and a scoped operator
 *   authorization (`webhooks:replay` for the delivery's owning account).
 * - Operators preview a redacted payload before replay. Secrets never leave
 *   the server in a preview or audit record.
 * - The original `deliveryId`, `idempotencyKey`, signature version, signature
 *   timestamp and signature are preserved verbatim. Replay never creates a new
 *   event identity, so subscribers can deduplicate replayed events.
 * - A replay approval is single-use, time-bound and bound to the delivery,
 *   operator and destination URL. Destination changes, expired payload
 *   retention and tampered approvals fail closed.
 */

export const WEBHOOK_REPLAY_SCHEMA_VERSION = 1 as const;

/** Required OAuth-style scope for replaying webhook deliveries. */
export const REPLAY_REQUIRED_SCOPE = "webhooks:replay";

/** Time an operator approval stays valid before it must be re-issued. */
export const REPLAY_APPROVAL_TTL_MS = 15 * 60 * 1000;

/** Default sliding-window replay rate limit. */
export const DEFAULT_REPLAY_RATE_LIMIT = 5;
export const DEFAULT_REPLAY_RATE_WINDOW_MS = 60 * 1000;

export const MIN_REPLAY_REASON_LENGTH = 8;
export const MAX_REPLAY_REASON_LENGTH = 500;

/** Placeholder written in place of any redacted payload value. */
export const REDACTED_VALUE = "[REDACTED]";

export type WebhookReplayErrorCode =
  | "MISSING_REASON"
  | "FORBIDDEN_SCOPE"
  | "DELIVERY_NOT_FOUND"
  | "PAYLOAD_EXPIRED"
  | "DESTINATION_CHANGED"
  | "INVALID_APPROVAL"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_MISMATCH"
  | "RATE_LIMITED"
  | "DUPLICATE_REPLAY"
  | "DELIVERY_FAILED";

export class WebhookReplayError extends Error {
  readonly code: WebhookReplayErrorCode;
  readonly details?: Record<string, unknown>;
  readonly retryAfterMs?: number;

  constructor(
    code: WebhookReplayErrorCode,
    message: string,
    options: { details?: Record<string, unknown>; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = "WebhookReplayError";
    this.code = code;
    this.details = options.details;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function isWebhookReplayError(error: unknown): error is WebhookReplayError {
  return error instanceof WebhookReplayError;
}

/** Stored original delivery that may be considered for replay. */
export interface WebhookReplayDelivery {
  /** Original `X-Webhook-Delivery-Id` / stable event identity. */
  deliveryId: string;
  subscriptionId: string;
  /** Account that owns the subscription; used for scoped authorization. */
  accountId: string;
  event: string;
  /** Destination URL the original delivery was sent to. */
  destinationUrl: string;
  payload: Record<string, unknown>;
  /** Stable source identity preserved from the original event, when present. */
  idempotencyKey: string | null;
  signatureVersion: string;
  signatureTimestamp: number;
  /** Original signature header value, preserved verbatim on replay. */
  signature: string;
  /** ISO-8601 timestamp of the original delivery. */
  deliveredAt: string;
  /** ISO-8601 timestamp after which the stored payload expires. */
  retainedUntil: string;
}

/** Authenticated operator context enforced at the service boundary. */
export interface ReplayOperator {
  operatorId: string;
  scopes: readonly string[];
  /** Account ids this operator may act on; `"*"` grants all accounts. */
  accountIds: readonly string[];
}

export interface RedactedWebhookPayload {
  payload: Record<string, unknown>;
  /** JSONPath-like locations that were redacted, sorted deterministically. */
  redactedPaths: string[];
  redactedCount: number;
}

const SENSITIVE_KEY_PATTERN =
  /secret|token|password|passwd|authorization|api[_-]?key|access[_-]?key|private[_-]?key|signature|cookie|session|credential|mnemonic|seed|email|phone/i;

const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // PEM private keys
  /\bS[A-Z2-7]{55}\b/, // Stellar secret seeds
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i, // Bearer tokens
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/, // JWTs
  /\bsk_(?:live|test)_[A-Za-z0-9]{8,}\b/, // API secret keys
];

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function isSensitiveString(value: string): boolean {
  return SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function redactValue(
  value: unknown,
  path: string,
  redactedPaths: string[],
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    if (isSensitiveString(value)) {
      redactedPaths.push(path);
      return REDACTED_VALUE;
    }
    return value;
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    // Payloads are expected to be JSON, but fail safe on cycles.
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item, index) =>
      redactValue(item, `${path}[${index}]`, redactedPaths, seen),
    );
  }

  const source = value as Record<string, unknown>;
  const redacted: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    const childPath = path ? `${path}.${key}` : key;
    if (isSensitiveKey(key)) {
      redacted[key] = REDACTED_VALUE;
      redactedPaths.push(childPath);
      continue;
    }
    redacted[key] = redactValue(source[key], childPath, redactedPaths, seen);
  }
  return redacted;
}

/**
 * Deep-clone a webhook payload while replacing secret-looking keys and values
 * with {@link REDACTED_VALUE}. The input is never mutated.
 */
export function redactWebhookPayload(
  payload: Record<string, unknown>,
): RedactedWebhookPayload {
  const redactedPaths: string[] = [];
  const redacted = redactValue(payload, "$", redactedPaths, new WeakSet<object>()) as Record<
    string,
    unknown
  >;
  redactedPaths.sort();
  return {
    payload: redacted,
    redactedPaths,
    redactedCount: redactedPaths.length,
  };
}

/** Validate and normalize the operator-supplied replay reason. */
export function assertReplayReason(reason: unknown): string {
  if (typeof reason !== "string") {
    throw new WebhookReplayError("MISSING_REASON", "A replay reason is required");
  }
  const trimmed = reason.trim();
  if (trimmed.length < MIN_REPLAY_REASON_LENGTH) {
    throw new WebhookReplayError(
      "MISSING_REASON",
      `A replay reason of at least ${MIN_REPLAY_REASON_LENGTH} characters is required`,
    );
  }
  if (trimmed.length > MAX_REPLAY_REASON_LENGTH) {
    throw new WebhookReplayError(
      "MISSING_REASON",
      `A replay reason must be at most ${MAX_REPLAY_REASON_LENGTH} characters`,
    );
  }
  return trimmed;
}

/**
 * Fail closed unless the operator has the `webhooks:replay` scope and is
 * authorized for the delivery's owning account. Returns the normalized reason.
 */
export function assertReplayAuthorization(
  operator: ReplayOperator,
  delivery: WebhookReplayDelivery,
  reason: unknown,
): string {
  const normalizedReason = assertReplayReason(reason);

  if (!operator || typeof operator.operatorId !== "string" || !operator.operatorId.trim()) {
    throw new WebhookReplayError("FORBIDDEN_SCOPE", "An authenticated operator is required");
  }

  const scopes = Array.isArray(operator.scopes) ? operator.scopes : [];
  const accountIds = Array.isArray(operator.accountIds) ? operator.accountIds : [];
  const hasReplayScope =
    scopes.includes(REPLAY_REQUIRED_SCOPE) ||
    scopes.includes(`${REPLAY_REQUIRED_SCOPE}:${delivery.accountId}`);
  const hasAccountAccess = accountIds.includes("*") || accountIds.includes(delivery.accountId);

  if (!hasReplayScope || !hasAccountAccess) {
    throw new WebhookReplayError(
      "FORBIDDEN_SCOPE",
      `Operator ${operator.operatorId.trim()} is not authorized to replay deliveries for this subscription`,
    );
  }

  return normalizedReason;
}

/** True while the stored payload has not reached its retention expiry. */
export function isPayloadRetained(delivery: WebhookReplayDelivery, now: number = Date.now()): boolean {
  const expiry = Date.parse(delivery.retainedUntil);
  if (Number.isNaN(expiry)) return false;
  return now < expiry;
}

/** Throw when the delivery payload is no longer retained and cannot be replayed. */
export function assertPayloadRetained(
  delivery: WebhookReplayDelivery,
  now: number = Date.now(),
): void {
  if (!isPayloadRetained(delivery, now)) {
    throw new WebhookReplayError(
      "PAYLOAD_EXPIRED",
      `Stored payload for delivery ${delivery.deliveryId} expired at ${delivery.retainedUntil}`,
    );
  }
}

export interface ReplayPreview {
  schemaVersion: typeof WEBHOOK_REPLAY_SCHEMA_VERSION;
  deliveryId: string;
  subscriptionId: string;
  accountId: string;
  event: string;
  destinationUrl: string;
  idempotencyKey: string | null;
  payloadRetained: boolean;
  retainedUntil: string;
  /** Redacted payload safe to show to an operator. Empty when expired. */
  redactedPayload: Record<string, unknown>;
  redactedFields: string[];
  signatureVersion: string;
  signatureTimestamp: number;
  reason: string;
}

/**
 * Build the operator-facing preview shown before a replay is approved and
 * executed. Secrets are always redacted; expired payloads expose no body.
 */
export function buildReplayPreview(
  delivery: WebhookReplayDelivery,
  reason: unknown,
  now: number = Date.now(),
): ReplayPreview {
  const normalizedReason = assertReplayReason(reason);
  const retained = isPayloadRetained(delivery, now);
  const redacted = retained
    ? redactWebhookPayload(delivery.payload)
    : { payload: {}, redactedPaths: [], redactedCount: 0 };

  return {
    schemaVersion: WEBHOOK_REPLAY_SCHEMA_VERSION,
    deliveryId: delivery.deliveryId,
    subscriptionId: delivery.subscriptionId,
    accountId: delivery.accountId,
    event: delivery.event,
    destinationUrl: delivery.destinationUrl,
    idempotencyKey: delivery.idempotencyKey,
    payloadRetained: retained,
    retainedUntil: delivery.retainedUntil,
    redactedPayload: redacted.payload,
    redactedFields: redacted.redactedPaths,
    signatureVersion: delivery.signatureVersion,
    signatureTimestamp: delivery.signatureTimestamp,
    reason: normalizedReason,
  };
}

export interface ReplayApproval {
  schemaVersion: typeof WEBHOOK_REPLAY_SCHEMA_VERSION;
  approvalId: string;
  deliveryId: string;
  subscriptionId: string;
  accountId: string;
  operatorId: string;
  reason: string;
  destinationUrl: string;
  approvedAt: string;
  expiresAt: string;
  /** Set once the approval has been consumed; approvals are single-use. */
  usedAt: string | null;
}

export interface CreateReplayApprovalInput {
  delivery: WebhookReplayDelivery;
  operator: ReplayOperator;
  reason: unknown;
  now?: number;
  ttlMs?: number;
  approvalId?: string;
}

/**
 * Issue a single-use, time-bound approval for a replay after checking reason,
 * scope and payload retention.
 */
export function createReplayApproval(input: CreateReplayApprovalInput): ReplayApproval {
  const { delivery, operator } = input;
  const now = input.now ?? Date.now();
  const reason = assertReplayAuthorization(operator, delivery, input.reason);
  assertPayloadRetained(delivery, now);

  const ttlMs = Math.max(1, input.ttlMs ?? REPLAY_APPROVAL_TTL_MS);
  return {
    schemaVersion: WEBHOOK_REPLAY_SCHEMA_VERSION,
    approvalId: input.approvalId ?? `apr_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    deliveryId: delivery.deliveryId,
    subscriptionId: delivery.subscriptionId,
    accountId: delivery.accountId,
    operatorId: operator.operatorId.trim(),
    reason,
    destinationUrl: delivery.destinationUrl,
    approvedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    usedAt: null,
  };
}

export interface ValidateReplayApprovalInput {
  approval: ReplayApproval | null;
  delivery: WebhookReplayDelivery;
  operator: ReplayOperator;
  reason: unknown;
  /** Current destination URL of the subscription, or null if it was deleted. */
  currentDestinationUrl: string | null;
  now?: number;
}

/**
 * Validate an approval immediately before replay. Fails closed on expired,
 * used, mismatched, destination-changed or payload-expired cases.
 */
export function assertReplayApprovalValid(input: ValidateReplayApprovalInput): void {
  const { approval, delivery, operator, currentDestinationUrl } = input;
  const now = input.now ?? Date.now();

  const reason = assertReplayAuthorization(operator, delivery, input.reason);
  assertPayloadRetained(delivery, now);

  if (!approval || approval.schemaVersion !== WEBHOOK_REPLAY_SCHEMA_VERSION) {
    throw new WebhookReplayError("INVALID_APPROVAL", "Replay approval is missing or invalid");
  }

  if (approval.usedAt !== null) {
    throw new WebhookReplayError("INVALID_APPROVAL", "Replay approval has already been used");
  }

  if (
    approval.deliveryId !== delivery.deliveryId ||
    approval.subscriptionId !== delivery.subscriptionId ||
    approval.accountId !== delivery.accountId ||
    approval.operatorId !== operator.operatorId.trim() ||
    approval.destinationUrl !== delivery.destinationUrl ||
    approval.reason !== reason
  ) {
    throw new WebhookReplayError(
      "APPROVAL_MISMATCH",
      "Replay approval does not match this delivery, operator or reason",
    );
  }

  const expiresAt = Date.parse(approval.expiresAt);
  if (Number.isNaN(expiresAt) || now >= expiresAt) {
    throw new WebhookReplayError("APPROVAL_EXPIRED", "Replay approval has expired");
  }

  if (currentDestinationUrl === null) {
    throw new WebhookReplayError(
      "DESTINATION_CHANGED",
      "The subscription no longer exists; create a new subscription before replaying",
    );
  }
  if (currentDestinationUrl !== delivery.destinationUrl) {
    throw new WebhookReplayError(
      "DESTINATION_CHANGED",
      "The subscription destination changed after the original delivery; re-verify the destination and issue a fresh replay approval",
    );
  }
}

/** Signed inputs and body sent to the destination on replay. */
export interface ReplayDispatch {
  deliveryId: string;
  idempotencyKey: string | null;
  subscriptionId: string;
  event: string;
  destinationUrl: string;
  payload: Record<string, unknown>;
  signatureVersion: string;
  signatureTimestamp: number;
  signature: string;
}

/**
 * Build the dispatch for a replay. The original delivery identity, signature
 * inputs and payload are copied verbatim; no new identity is generated.
 */
export function buildReplayDispatch(delivery: WebhookReplayDelivery): ReplayDispatch {
  return {
    deliveryId: delivery.deliveryId,
    idempotencyKey: delivery.idempotencyKey,
    subscriptionId: delivery.subscriptionId,
    event: delivery.event,
    destinationUrl: delivery.destinationUrl,
    payload: JSON.parse(JSON.stringify(delivery.payload)) as Record<string, unknown>,
    signatureVersion: delivery.signatureVersion,
    signatureTimestamp: delivery.signatureTimestamp,
    signature: delivery.signature,
  };
}

/** Sliding-window rate limiter scoped per operator and subscription. */
export class WebhookReplayRateLimiter {
  private readonly maxReplays: number;
  private readonly windowMs: number;
  private readonly hits = new Map<string, number[]>();

  constructor(
    options: { maxReplays?: number; windowMs?: number } = {},
  ) {
    this.maxReplays = Math.max(1, options.maxReplays ?? DEFAULT_REPLAY_RATE_LIMIT);
    this.windowMs = Math.max(1, options.windowMs ?? DEFAULT_REPLAY_RATE_WINDOW_MS);
  }

  /** Consume one replay slot or throw `RATE_LIMITED` with a retry delay. */
  consume(key: string, now: number = Date.now()): void {
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
    if (recent.length >= this.maxReplays) {
      const retryAfterMs = Math.max(1, recent[0] + this.windowMs - now);
      throw new WebhookReplayError(
        "RATE_LIMITED",
        `Replay rate limit exceeded; retry in ${retryAfterMs} ms`,
        { retryAfterMs, details: { maxReplays: this.maxReplays, windowMs: this.windowMs } },
      );
    }
    recent.push(now);
    this.hits.set(key, recent);
  }
}

export type ReplayAuditOutcome = "delivered" | "failed";

/** Durable audit record appended for every replay attempt. */
export interface WebhookReplayAuditRecord {
  schemaVersion: typeof WEBHOOK_REPLAY_SCHEMA_VERSION;
  auditId: string;
  approvalId: string;
  deliveryId: string;
  idempotencyKey: string | null;
  subscriptionId: string;
  accountId: string;
  event: string;
  destinationUrl: string;
  operatorId: string;
  reason: string;
  outcome: ReplayAuditOutcome;
  errorCode: string | null;
  errorMessage: string | null;
  /** Redacted copy of the replayed payload; never contains raw secrets. */
  payloadPreview: Record<string, unknown>;
  redactedFields: string[];
  signatureVersion: string;
  signatureTimestamp: number;
  replayedAt: string;
}

export interface CreateReplayAuditRecordInput {
  approval: ReplayApproval;
  delivery: WebhookReplayDelivery;
  operator: ReplayOperator;
  outcome: ReplayAuditOutcome;
  error?: unknown;
  now?: number;
  auditId?: string;
}

function describeReplayError(error: unknown): { code: string; message: string } {
  if (error instanceof WebhookReplayError) {
    return { code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: "DELIVERY_FAILED", message: message.slice(0, 500) };
}

/** Build the audit record for a replay attempt (redacted payload only). */
export function createReplayAuditRecord(
  input: CreateReplayAuditRecordInput,
): WebhookReplayAuditRecord {
  const { approval, delivery, operator, outcome, error } = input;
  const now = input.now ?? Date.now();
  const redacted = redactWebhookPayload(delivery.payload);
  const described = outcome === "failed" ? describeReplayError(error) : null;

  return {
    schemaVersion: WEBHOOK_REPLAY_SCHEMA_VERSION,
    auditId: input.auditId ?? `rpl_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    approvalId: approval.approvalId,
    deliveryId: delivery.deliveryId,
    idempotencyKey: delivery.idempotencyKey,
    subscriptionId: delivery.subscriptionId,
    accountId: delivery.accountId,
    event: delivery.event,
    destinationUrl: delivery.destinationUrl,
    operatorId: operator.operatorId.trim(),
    reason: approval.reason,
    outcome,
    errorCode: described?.code ?? null,
    errorMessage: described?.message ?? null,
    payloadPreview: redacted.payload,
    redactedFields: redacted.redactedPaths,
    signatureVersion: delivery.signatureVersion,
    signatureTimestamp: delivery.signatureTimestamp,
    replayedAt: new Date(now).toISOString(),
  };
}
