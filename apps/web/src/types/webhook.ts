export const CAMPAIGN_WEBHOOK_EVENTS = ["tree_verified", "batch_verified", "campaign_milestone_reached", "campaign_completed"] as const;
export type CampaignWebhookEvent = (typeof CAMPAIGN_WEBHOOK_EVENTS)[number];

// ---------------------------------------------------------------------------
// Destination ownership verification (issue #385)
// ---------------------------------------------------------------------------

/**
 * How a subscriber proves control of their webhook endpoint.
 *
 * - `http_challenge`: the platform POSTs a signed challenge token to the
 *   destination URL and expects the subscriber to echo it back in the response
 *   body. This works for any HTTPS endpoint the subscriber controls.
 * - `dns_txt`: the platform generates a TXT-record token that the subscriber
 *   must publish under `_webhook-verify.<host>`. Useful when the endpoint is
 *   fronted by a CDN and cannot respond to arbitrary requests.
 */
export type OwnershipVerificationMethod = "http_challenge" | "dns_txt";

/**
 * Lifecycle status of an ownership verification attempt.
 *
 * - `pending`: challenge issued; awaiting subscriber response.
 * - `verified`: subscriber responded correctly within the challenge window.
 * - `failed`: subscriber response was incorrect or the method-specific check
 *   failed (e.g. DNS TXT record not found or mismatched).
 * - `expired`: the challenge window elapsed without a valid response.
 */
export type OwnershipVerificationStatus = "pending" | "verified" | "failed" | "expired";

/**
 * A single ownership challenge issued to a subscriber.
 *
 * Persistence contract:
 * - Challenges are written atomically together with the subscription record
 *   they belong to.
 * - `expiresAt` bounds the verification window; the verifier MUST reject
 *   responses after this time and transition the status to `expired`.
 * - The `token` is a cryptographically random value; it MUST NOT be reused
 *   across challenges. Replaying a captured token after expiry MUST fail.
 * - `attemptCount` is incremented on each new challenge issuance so callers
 *   can cap the number of challenge attempts (see `MAX_VERIFICATION_ATTEMPTS`).
 */
export interface OwnershipChallenge {
  /** Opaque challenge ID; stable across reissuances for the same subscription. */
  id: string;
  subscriptionId: string;
  /** Cryptographically random token that the subscriber must echo or publish. */
  token: string;
  method: OwnershipVerificationMethod;
  status: OwnershipVerificationStatus;
  /** ISO string; when the challenge was issued. */
  issuedAt: string;
  /** ISO string; deadline for a valid subscriber response. */
  expiresAt: string;
  /** ISO string; when the status was last updated, or null if still pending. */
  resolvedAt: string | null;
  /**
   * How many challenges have been issued for this subscription's current URL.
   * Resets to 1 whenever the endpoint URL changes.
   */
  attemptCount: number;
}

/**
 * Ownership verification state embedded in a subscription record.
 *
 * Delivery is blocked when `verificationStatus` is not `"verified"`. A
 * subscription transitions back to `"pending"` (and deliveries are suspended)
 * whenever the destination URL changes, until the new endpoint is re-verified.
 *
 * Revalidation: the platform periodically re-issues challenges to verified
 * destinations so that ownership changes (DNS reassignment, CDN reconfiguration)
 * are detected and delivery is suspended until re-verification succeeds.
 */
export interface OwnershipVerificationState {
  /** Current lifecycle status of the most recent challenge. */
  verificationStatus: OwnershipVerificationStatus;
  /** Most recent challenge record, or null if no challenge has been issued yet. */
  currentChallenge: OwnershipChallenge | null;
  /**
   * ISO string of the last successful verification, or null for new
   * subscriptions that have not yet completed verification.
   */
  lastVerifiedAt: string | null;
  /**
   * ISO string when the next periodic revalidation challenge should be issued.
   * Null until the first successful verification completes.
   */
  nextRevalidationAt: string | null;
}

/**
 * A durable webhook subscription record.
 *
 * Persistence contract:
 * - This record is the source of truth for webhook subscriptions and MUST be
 *   persisted in durable storage (not in-memory) so that it survives process
 *   restarts and redeploys.
 * - Writes are transactional: a subscription is created or updated atomically,
 *   and `updatedAt` is bumped on every successful mutation.
 * - `version` is a monotonically increasing optimistic-concurrency token. Writers
 *   MUST supply the version they read; a mismatch indicates a concurrent update
 *   and the write MUST be rejected (conflict) rather than silently overwritten.
 * - `idempotencyKey` makes creation idempotent: replaying a create with the same
 *   key MUST return the existing record instead of creating a duplicate.
 *
 * Migration implications for existing records:
 * - Records persisted before these fields existed lack `updatedAt`, `version`,
 *   and `idempotencyKey`. On read, backfill `updatedAt` from `createdAt`,
 *   default `version` to `1`, and treat a missing `idempotencyKey` as `null`.
 * - Backfilled records should be written back lazily (on next mutation) or via a
 *   one-time migration; either way the backfill MUST be idempotent.
 */
/** Signature scheme version embedded in every delivery. Currently only "v1". */
export type WebhookSignatureVersion = "v1";

export interface WebhookSubscription {
  id: string;
  accountId: string; // Owning account; used to enforce cross-account isolation
  url: string;
  events: string[]; // e.g., ["stream.status_updated", "milestone.funds_released"] or ["*"]
  secret: string; // Used for HMAC-SHA256 signature
  createdAt: string; // ISO string; set once at creation
  updatedAt: string; // ISO string; bumped on every successful mutation
  version: number; // Optimistic-concurrency token; starts at 1
  idempotencyKey: string | null; // Client-supplied key for idempotent creation

  // ---------------------------------------------------------------------------
  // Destination ownership verification (issue #385)
  // ---------------------------------------------------------------------------
  /**
   * Current verification status of this subscription's destination URL.
   *
   * Delivery invariant: the WebhookService MUST NOT dispatch events to a
   * subscription whose `ownershipVerification.verificationStatus` is not
   * `"verified"`. Subscriptions start in `"pending"` state at registration
   * and after a material URL change.
   *
   * Optional for backward compatibility with records created before this
   * field was introduced. Absent records are treated as `"pending"` on read
   * and backfilled lazily on the next mutation.
   */
  ownershipVerification?: OwnershipVerificationState;
}

/**
 * Public representation of a webhook subscription.
 * The `secret` is intentionally omitted; it is only revealed on creation or rotation.
 */
export type WebhookSubscriptionPublic = Omit<WebhookSubscription, "secret">;

/**
 * Returned only when a subscription is created. This is the sole point (besides
 * rotation) at which the signing secret is disclosed to the caller.
 */
export interface WebhookSubscriptionCreated extends WebhookSubscriptionPublic {
  secret: string;
}

/**
 * Result of rotating a subscription's signing secret. The new secret is disclosed
 * exactly once; subsequent reads of the subscription will not include it.
 */
export interface WebhookSecretRotationResult {
  subscriptionId: string;
  secret: string;
  rotatedAt: string; // ISO string
}

export interface WebhookPayload {
  id: string; // Unique delivery ID (stable across retries of the same event)
  event: string; // Event name (e.g., 'stream.status_updated')
  timestamp: number; // Epoch timestamp (seconds) of delivery, included in signature
  payload: Record<string, unknown>; // Event details
}

/**
 * A durable record of a single webhook delivery attempt.
 *
 * Persistence contract:
 * - Delivery attempts are appended to durable storage so retry state and audit
 *   history survive process restarts.
 * - `id` is unique per attempt and serves as the idempotency key for recording
 *   the attempt; re-recording the same `id` MUST be a no-op.
 */
export interface WebhookDeliveryAttempt {
  id: string; // Unique delivery ID (stable across retries)
  subscriptionId: string;
  event: string;
  url: string;
  payload: Record<string, unknown>;
  timestamp: string; // ISO string
  signatureVersion: WebhookSignatureVersion;
  signatureTimestamp: number; // Epoch seconds used in the signature
  statusCode: number | null;
  success: boolean;
  errorMessage: string | null;
  attempt: number; // Retries count (1 for first try, 2, etc.)
}

/**
 * Per-destination circuit breaker state.
 *
 * - `closed`: deliveries flow normally; failures are counted.
 * - `open`: the destination is failing; deliveries are short-circuited (not
 *   attempted) until `nextProbeAt`, so one failing subscriber cannot starve
 *   healthy destinations.
 * - `half_open`: a single probe delivery is allowed to test recovery; success
 *   transitions back to `closed`, failure returns to `open`.
 */
export type CircuitBreakerState = "closed" | "open" | "half_open";

/**
 * Health record for a single webhook destination (subscription URL).
 *
 * Persistence contract:
 * - Health is tracked per destination so failures are isolated to the failing
 *   subscriber and do not affect delivery to healthy destinations.
 * - `consecutiveFailures` resets to 0 on any successful delivery.
 * - `openedAt` is set when the breaker transitions to `open` and cleared when it
 *   returns to `closed`.
 * - `nextProbeAt` is the earliest time a `half_open` probe may be attempted; it
 *   is `null` while the breaker is `closed`.
 */
export interface WebhookDestinationHealth {
  destination: string; // Subscription URL the health applies to
  state: CircuitBreakerState;
  consecutiveFailures: number;
  openedAt: string | null; // ISO string; set when state becomes 'open'
  nextProbeAt: string | null; // ISO string; earliest half-open probe time
}

/**
 * Outcome of an operator-initiated manual redelivery.
 */
export type OperatorRedeliveryOutcome = "delivered" | "failed" | "short_circuited";

/**
 * Durable audit record for an authorized operator webhook redelivery.
 *
 * Persistence contract:
 * - Records are append-only and MUST be persisted in durable storage.
 * - The original event and signature inputs are preserved verbatim so the
 *   redelivery is verifiable against the payload originally sent to the
 *   subscriber; redelivery MUST NOT re-sign with a new timestamp.
 * - `id` is the idempotency key for recording the audit entry; re-recording the
 *   same `id` MUST be a no-op.
 */
export interface OperatorRedeliveryAuditRecord {
  id: string; // Unique audit record ID (idempotency key)
  operatorId: string; // Authenticated operator who authorized the redelivery
  subscriptionId: string;
  originalEventId: string; // Delivery ID of the original event
  originalSignatureVersion: WebhookSignatureVersion;
  originalSignatureTimestamp: number; // Epoch seconds from the original signature
  attemptNumber: number; // Redelivery attempt count (1 for first manual attempt)
  outcome: OperatorRedeliveryOutcome;
  timestamp: string; // ISO string; when the redelivery was attempted
}