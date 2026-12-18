import fs from 'fs/promises';
import type { CampaignWebhookEvent } from "../types/webhook";
import path from 'path';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import type { WebhookSubscription, WebhookDeliveryAttempt, WebhookPayload } from '../types/webhook';
import {
  WebhookOwnershipVerifier,
  type WebhookOwnershipVerifierOptions,
} from './webhook-ownership-verifier';
import {
  getActiveTrace,
  createChildContext,
  extractTraceContext,
  injectTraceHeaders,
  Span,
  sanitizeObject,
  sanitizeString,
  type TraceContext,
} from '@/lib/tracing';
import { ConcurrencyLimiter } from '@/lib/concurrency';

/** Current signature scheme version. Included in the signed canonical string. */
export const WEBHOOK_SIGNATURE_VERSION = 'v1';

/** Default replay window (ms) accepted by {@link verifyWebhookSignature}. */
export const DEFAULT_WEBHOOK_REPLAY_WINDOW_MS = 5 * 60 * 1000;

/** Default bounded retry count for a single delivery. */
export const DEFAULT_WEBHOOK_MAX_RETRIES = 5;

/** Default base delay (ms) for exponential backoff. */
export const DEFAULT_WEBHOOK_BASE_DELAY_MS = 1000;

/** Maximum backoff delay (ms) so retries stay bounded even with large retry counts. */
export const MAX_WEBHOOK_BACKOFF_MS = 60 * 1000;

/** Default per-request HTTP timeout (ms) for a single delivery attempt. */
export const DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS = 10 * 1000;

/** Default maximum number of concurrent in-flight delivery attempts. */
export const DEFAULT_WEBHOOK_MAX_CONCURRENCY = 20;

/** Default consecutive failures before a destination's breaker opens. */
export const DEFAULT_WEBHOOK_BREAKER_FAILURE_THRESHOLD = 5;

/** Default time (ms) an open breaker waits before allowing a probe attempt. */
export const DEFAULT_WEBHOOK_BREAKER_COOLDOWN_MS = 30 * 1000;

/** Explicit breaker states surfaced to operators via {@link WebhookService.getDestinationHealth}. */
export type WebhookBreakerState = 'closed' | 'open' | 'half_open';

/** Operator-facing health snapshot for a single destination. */
export interface WebhookDestinationHealth {
  subscriptionId: string;
  url: string;
  state: WebhookBreakerState;
  consecutiveFailures: number;
  /** Epoch ms when the breaker opened, or null when closed. */
  openedAt: number | null;
  /** Epoch ms when the next probe is allowed while open, or null. */
  nextProbeAt: number | null;
  /** Epoch ms of the last recorded success, or null. */
  lastSuccessAt: number | null;
  /** Epoch ms of the last recorded failure, or null. */
  lastFailureAt: number | null;
  /** Whether a delivery is currently in flight to this destination. */
  inFlight: boolean;
}

interface BreakerRecord {
  state: WebhookBreakerState;
  consecutiveFailures: number;
  openedAt: number | null;
  nextProbeAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  inFlight: number;
  url?: string;
}

/**
 * Build the versioned canonical string that is signed.
 *
 * Format: `<version>.<timestamp>.<deliveryId>.<body>`
 *
 * Binding the delivery ID and timestamp into the signature prevents an
 * attacker from replaying a captured body under a different delivery or
 * timestamp, and the version prefix allows future schemes to coexist.
 */
export function buildWebhookSigningString(
  timestamp: number | string,
  deliveryId: string,
  body: string,
  version: string = WEBHOOK_SIGNATURE_VERSION,
): string {
  return `${version}.${timestamp}.${deliveryId}.${body}`;
}

/** Compute the hex HMAC-SHA256 signature for a delivery. */
export function signWebhookPayload(
  secret: string,
  timestamp: number | string,
  deliveryId: string,
  body: string,
  version: string = WEBHOOK_SIGNATURE_VERSION,
): string {
  return createHmac('sha256', secret)
    .update(buildWebhookSigningString(timestamp, deliveryId, body, version))
    .digest('hex');
}

export interface WebhookSignatureHeaders {
  'X-Webhook-Timestamp': string;
  'X-Webhook-Signature': string;
  'X-Webhook-Signature-Version': string;
  'X-Webhook-Delivery-Id': string;
}

export interface WebhookDeliveryMetadata {
  deliveryId: string;
  timestamp: number;
  signatureVersion: string;
}

export interface VerifyWebhookSignatureOptions {
  /** Raw request body exactly as received (string or Buffer). */
  body: string | Buffer;
  /** Value of the `X-Webhook-Timestamp` header. */
  timestamp: string | number;
  /** Value of the `X-Webhook-Delivery-Id` header. */
  deliveryId: string;
  /** Value of the `X-Webhook-Signature` header (hex). */
  signature: string;
  /** One or more accepted secrets (primary + secondary during rotation). */
  secrets: string | string[];
  /** Accepted signature version. Defaults to the current version. */
  version?: string;
  /** Replay window in ms. Defaults to 5 minutes. */
  replayWindowMs?: number;
  /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
  now?: number;
}

export interface VerifyWebhookSignatureResult {
  valid: boolean;
  reason?: 'missing_fields' | 'invalid_timestamp' | 'timestamp_out_of_window' | 'signature_mismatch';
}

/**
 * Verify a webhook signature and enforce a replay window.
 *
 * Accepts multiple secrets so a subscriber can rotate keys without downtime:
 * publish the new secret as secondary, switch the primary, then retire the old
 * one once in-flight deliveries have drained.
 */
export function verifyWebhookSignature(options: VerifyWebhookSignatureOptions): VerifyWebhookSignatureResult {
  const {
    body,
    timestamp,
    deliveryId,
    signature,
    secrets,
    version = WEBHOOK_SIGNATURE_VERSION,
    replayWindowMs = DEFAULT_WEBHOOK_REPLAY_WINDOW_MS,
    now = Date.now(),
  } = options;

  if (!signature || !deliveryId || timestamp === undefined || timestamp === null || timestamp === '') {
    return { valid: false, reason: 'missing_fields' };
  }

  const ts = typeof timestamp === 'number' ? timestamp : Number(timestamp);
  if (!Number.isFinite(ts)) {
    return { valid: false, reason: 'invalid_timestamp' };
  }

  if (Math.abs(now - ts) > replayWindowMs) {
    return { valid: false, reason: 'timestamp_out_of_window' };
  }

  const bodyStr = typeof body === 'string' ? body : body.toString('utf-8');
  const secretList = Array.isArray(secrets) ? secrets : [secrets];
  const provided = Buffer.from(signature, 'hex');

  for (const secret of secretList) {
    if (!secret) continue;
    const expected = Buffer.from(signWebhookPayload(secret, ts, deliveryId, bodyStr, version), 'hex');
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      return { valid: true };
    }
  }

  return { valid: false, reason: 'signature_mismatch' };
}

/**
 * Subscription representation safe to return from read operations.
 * The signing secret is intentionally omitted; it is only ever revealed once,
 * in the result of {@link WebhookService.createSubscription} or
 * {@link WebhookService.rotateSecret}.
 */
export type WebhookSubscriptionPublic = Omit<WebhookSubscription, 'secret'>;

/** Result of creating a subscription: the only time the secret is disclosed. */
export interface WebhookSubscriptionCreated extends WebhookSubscriptionPublic {
  secret: string;
}

/** Result of rotating a subscription secret. */
export interface WebhookSecretRotation {
  subscription: WebhookSubscriptionPublic;
  secret: string;
}

/** Thrown when a subscription does not exist or is not owned by the caller. */
export class WebhookSubscriptionNotFoundError extends Error {
  constructor(id: string) {
    super(`Webhook subscription not found: ${id}`);
    this.name = 'WebhookSubscriptionNotFoundError';
  }
}

function toPublicSubscription(sub: WebhookSubscription): WebhookSubscriptionPublic {
  const { secret: _secret, ...publicSub } = sub;
  return publicSub;
}

function generateSecret(): string {
  return randomUUID().replace(/-/g, '');
}

const IDEMPOTENCY_FIELDS = [
  'idempotencyKey',
  'idempotency_key',
  'eventId',
  'event_id',
  'notificationId',
  'notification_id',
  'verificationId',
  'verification_id',
  'campaignId',
  'campaign_id',
  'campaign',
  'nullifier',
  'txHash',
  'tx_hash',
  'transactionHash',
  'transaction_hash',
] as const;

/**
 * Return the caller-provided identity for an event, if one is available.
 *
 * A generated webhook delivery ID is deliberately not used here: it changes
 * every time the same source event is dispatched and therefore cannot prevent
 * duplicate notifications. Events without a stable identity retain the
 * existing at-least-once delivery behavior.
 */
export function getEventIdempotencyKey(
  event: string,
  eventData: Record<string, unknown>,
): string | null {
  for (const field of IDEMPOTENCY_FIELDS) {
    const value = eventData[field];
    if (typeof value === 'string' && value.length > 0) {
      return `${event}:${field}:${value}`;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
      return `${event}:${field}:${String(value)}`;
    }
  }

  return null;
}

export interface WebhookServiceOptions {
  maxRetries?: number;
  baseDelay?: number; // ms
  subscriptionsPath?: string;
  deadLetterPath?: string;
  /** Persistent store for successfully delivered event identities. */
  deduplicationPath?: string;
  /** Maximum backoff delay (ms). Defaults to {@link MAX_WEBHOOK_BACKOFF_MS}. */
  maxBackoff?: number;
  /** Replay window (ms) advertised to subscribers. Defaults to 5 minutes. */
  replayWindowMs?: number;
  /** Per-request HTTP timeout (ms). Defaults to {@link DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS}. */
  requestTimeoutMs?: number;
  /** Maximum concurrent in-flight delivery attempts. Defaults to {@link DEFAULT_WEBHOOK_MAX_CONCURRENCY}. */
  maxConcurrency?: number;
  /** Consecutive failures before a destination breaker opens. Defaults to 5. */
  breakerFailureThreshold?: number;
  /** Cooldown (ms) before an open breaker allows a probe. Defaults to 30s. */
  breakerCooldownMs?: number;
  /** Injectable clock for deterministic breaker tests. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Options forwarded to the {@link WebhookOwnershipVerifier} that guards
   * delivery to unverified destinations.  When omitted, the verifier uses its
   * own defaults (10-minute challenge TTL, 30-day revalidation interval).
   */
  ownershipVerifier?: WebhookOwnershipVerifierOptions;
}

interface DedupeState {
  delivered: string[];
}

/**
 * Source-of-truth model
 * ---------------------
 * All webhook state is durable on disk and survives process restarts:
 *
 * - `subscriptionsPath`  -> `WebhookSubscription[]` (source of truth for who
 *   receives which events). Mutated only by `createSubscription` /
 *   `deleteSubscription`.
 * - `deadLetterPath`     -> `WebhookDeliveryAttempt[]` (append-only log of
 *   deliveries that exhausted all retries). This is the source of truth for
 *   permanently failed deliveries; it is never rewritten except to append.
 * - `deduplicationPath`  -> `DedupeState` (set of event identities that were
 *   successfully delivered). This is the source of truth for idempotency and
 *   is what prevents duplicate delivery after a restart.
 *
 * Transaction boundaries
 * ----------------------
 * Each file is written with `writeJsonAtomic` (write temp file + rename), so a
 * single file mutation is atomic: readers observe either the previous or the
 * new complete document, never a partial write. There is no cross-file
 * transaction; the guarantees are per-file:
 *
 * 1. Subscription mutations: read -> mutate -> atomic write. Concurrent
 *    mutations are serialized by the caller-facing API contract (one
 *    operation at a time per service instance).
 * 2. Idempotency: `reserveEvent` (in-flight reservation) and `completeEvent`
 *    (persist delivered key) are serialized through `withDeduplicationLock`.
 *    The delivered key is only persisted after a successful delivery, so a
 *    crash mid-delivery leaves the event un-deduplicated and it may be
 *    retried (at-least-once). A crash after persistence means the event is
 *    never delivered again (effectively-once for stable identities).
 * 3. Dead-letter append: read -> push -> atomic write. A failure to write the
 *    DLQ is logged but does not fail the dispatch (best-effort durability of
 *    the failure record).
 */
=======

export class WebhookService {
  private readonly maxRetries: number;
  private readonly baseDelay: number;
  private readonly maxBackoff: number;
  private readonly replayWindowMs: number;
  private readonly subscriptionsPath: string;
  private readonly deadLetterPath: string;
  private readonly deduplicationPath: string;
  private readonly requestTimeoutMs: number;
  private readonly breakerFailureThreshold: number;
  private readonly breakerCooldownMs: number;
  private readonly now: () => number;
  private readonly limiter: ConcurrencyLimiter;
  private readonly breakers = new Map<string, BreakerRecord>();
  private readonly pendingDeliveries: Set<Promise<unknown>> = new Set();
  private readonly inFlightEventKeys = new Set<string>();
  private readonly deliveredEventKeys = new Set<string>();
  private deduplicationLoaded = false;
  private deduplicationLock: Promise<void> = Promise.resolve();
  /** Ownership verifier — guards delivery and re-verification. */
  readonly ownershipVerifier: WebhookOwnershipVerifier;

  constructor(options: WebhookServiceOptions = {}) {
    this.maxRetries = Math.max(1, options.maxRetries ?? DEFAULT_WEBHOOK_MAX_RETRIES);
    this.baseDelay = options.baseDelay ?? DEFAULT_WEBHOOK_BASE_DELAY_MS;
    this.maxBackoff = options.maxBackoff ?? MAX_WEBHOOK_BACKOFF_MS;
    this.replayWindowMs = options.replayWindowMs ?? DEFAULT_WEBHOOK_REPLAY_WINDOW_MS;
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS);
    this.breakerFailureThreshold = Math.max(
      1,
      options.breakerFailureThreshold ?? DEFAULT_WEBHOOK_BREAKER_FAILURE_THRESHOLD,
    );
    this.breakerCooldownMs = Math.max(0, options.breakerCooldownMs ?? DEFAULT_WEBHOOK_BREAKER_COOLDOWN_MS);
    this.now = options.now ?? Date.now;
    this.limiter = new ConcurrencyLimiter(Math.max(1, options.maxConcurrency ?? DEFAULT_WEBHOOK_MAX_CONCURRENCY));
    this.subscriptionsPath = options.subscriptionsPath ?? path.join(process.cwd(), 'data', 'webhook_subscriptions.json');
    this.deadLetterPath = options.deadLetterPath ?? path.join(process.cwd(), 'data', 'webhook_dead_letter.json');
    this.deduplicationPath = options.deduplicationPath ?? path.join(process.cwd(), 'data', 'webhook_delivered_events.json');
    this.ownershipVerifier = new WebhookOwnershipVerifier({
      ...(options.ownershipVerifier ?? {}),
      // Share the same injectable clock so tests that freeze time for the
      // breaker also see the same time in ownership challenge windows.
      clock: options.ownershipVerifier?.clock ?? { now: this.now },
    });
  }

  /** Replay window (ms) that subscribers should enforce. */
  getReplayWindowMs(): number {
    return this.replayWindowMs;
  }

  // ============================================
  // Per-Destination Breaker Methods
  // ============================================

  private getBreaker(sub: WebhookSubscription): BreakerRecord {
    let record = this.breakers.get(sub.id);
    if (!record) {
      record = {
        state: 'closed',
        consecutiveFailures: 0,
        openedAt: null,
        nextProbeAt: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        inFlight: 0,
        url: sub.url,
      };
      this.breakers.set(sub.id, record);
    } else {
      record.url = sub.url;
    }
    return record;
  }

  /**
   * Decide whether a delivery attempt may proceed for this destination.
   *
   * A closed breaker always allows. An open breaker allows a single probe once
   * the cooldown has elapsed, transitioning to `half_open`; otherwise it
   * rejects so the failing destination cannot consume retry budget or
   * concurrency slots from healthy destinations.
   */
  private canAttempt(sub: WebhookSubscription): boolean {
    const record = this.getBreaker(sub);
    if (record.state === 'closed') return true;

    if (record.state === 'open') {
      if (record.nextProbeAt !== null && this.now() >= record.nextProbeAt) {
        record.state = 'half_open';
        return true;
      }
      return false;
    }

    // half_open: allow the probe only when nothing else is in flight.
    return record.inFlight === 0;
  }

  private recordSuccess(sub: WebhookSubscription): void {
    const record = this.getBreaker(sub);
    record.state = 'closed';
    record.consecutiveFailures = 0;
    record.openedAt = null;
    record.nextProbeAt = null;
    record.lastSuccessAt = this.now();
  }

  private recordFailure(sub: WebhookSubscription): void {
    const record = this.getBreaker(sub);
    record.consecutiveFailures += 1;
    record.lastFailureAt = this.now();

    if (record.state === 'half_open' || record.consecutiveFailures >= this.breakerFailureThreshold) {
      record.state = 'open';
      record.openedAt = this.now();
      record.nextProbeAt = this.now() + this.breakerCooldownMs;
    }
  }

  /**
   * Operator-facing health snapshot for every destination the service has
   * observed. States are explicit: `closed` (healthy), `open` (failing, being
   * skipped) and `half_open` (probing recovery).
   */
  getDestinationHealth(): WebhookDestinationHealth[] {
    return Array.from(this.breakers.entries()).map(([subscriptionId, record]) => ({
      subscriptionId,
      url: record.url ?? '',
      state: record.state,
      consecutiveFailures: record.consecutiveFailures,
      openedAt: record.openedAt,
      nextProbeAt: record.nextProbeAt,
      lastSuccessAt: record.lastSuccessAt,
      lastFailureAt: record.lastFailureAt,
      inFlight: record.inFlight > 0,
    }));
  }

  // ============================================
  // Storage Methods (Subscriptions)
  // ============================================

  /**
   * Helper to write JSON file atomically
   */
  private async writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });

    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf-8');
      await fs.rename(tempPath, filePath);
    } catch (err) {
      // Clean up temp file on failure
      try {
        await fs.unlink(tempPath);
      } catch {}
      throw err;
    }
  }

  /**
   * Load all subscriptions from the file-based database.
   *
   * This is the durable source of truth for subscriptions; it is re-read on
   * every call so a fresh process observes state written by a previous one.
   */
  async getSubscriptions(): Promise<WebhookSubscription[]> {
    try {
      const data = await fs.readFile(this.subscriptionsPath, 'utf-8');
      const parsed = JSON.parse(data) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('Webhook subscriptions store is corrupt: expected an array');
      }
      return parsed as WebhookSubscription[];
    } catch (err: unknown) {
      if ((err as { code?: string }).code === 'ENOENT') {
        return [];
      }
      console.error('Failed to read webhook subscriptions:', err);
      throw err;
    }
  }

  /**
   * Register a new subscription owned by `accountId`.
   *
   * After the subscription record is persisted an ownership challenge is issued
   * immediately.  Deliveries to this destination are blocked until the
   * subscriber completes the challenge (via the verification API endpoints).
   *
   * The returned object is the only place the signing secret is disclosed.
   * Subsequent reads return {@link WebhookSubscriptionPublic} without it.
   */
  async createSubscription(
    accountId: string,
    url: string,
    events: string[],
    secret?: string,
  ): Promise<WebhookSubscriptionCreated> {
    if (!accountId) {
      throw new Error('Subscription must be associated with an account');
    }

    // Validate URL
    try {
      new URL(url);
    } catch {
      throw new Error('Invalid subscriber URL format');
    }

    if (!events || events.length === 0) {
      throw new Error('Subscription must specify at least one event type');
    }

    const subscriptions = await this.getSubscriptions();
    const bare: WebhookSubscription = {
      id: 'sub_' + randomUUID().replace(/-/g, '').slice(0, 16),
      accountId,
      url,
      events,
      secret: secret || generateSecret(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      version: 1,
      idempotencyKey: null,
    };

    // Issue the initial ownership challenge so the subscriber starts in
    // `pending` state. Delivery is blocked until they verify.
    const withChallenge = this.ownershipVerifier.issueChallenge(bare, 'http_challenge');

    subscriptions.push(withChallenge);
    await this.writeJsonAtomic(this.subscriptionsPath, subscriptions);
    return { ...toPublicSubscription(withChallenge), secret: withChallenge.secret };
  }

  /**
   * List subscriptions owned by `accountId`. Secrets are never included.
   */
  async getSubscriptions(accountId: string): Promise<WebhookSubscriptionPublic[]> {
    const subscriptions = await this.readAllSubscriptions();
    return subscriptions
      .filter((sub) => sub.accountId === accountId)
      .map(toPublicSubscription);
  }

  /**
   * Fetch a single subscription owned by `accountId`. Secrets are never included.
   * Throws {@link WebhookSubscriptionNotFoundError} for unknown or foreign IDs so
   * cross-account probes cannot distinguish "missing" from "not yours".
   */
  async getSubscription(accountId: string, id: string): Promise<WebhookSubscriptionPublic> {
    const sub = await this.findOwnedSubscription(accountId, id);
    return toPublicSubscription(sub);
  }

  // ============================================
  // Ownership Verification Methods (issue #385)
  // ============================================

  /**
   * Persist an updated ownership verification state for a subscription.
   *
   * Called by the verification API routes after the verifier has mutated the
   * subscription record (e.g. `verifyHttpChallenge`, `reactivateSubscription`).
   * The write is atomic; the caller supplies the already-mutated subscription.
   *
   * Throws {@link WebhookSubscriptionNotFoundError} if the subscription no
   * longer exists or is not owned by `accountId`.
   */
  async updateOwnershipVerification(
    accountId: string,
    updatedSub: WebhookSubscription,
  ): Promise<WebhookSubscriptionPublic> {
    const subscriptions = await this.readAllSubscriptions();
    const index = subscriptions.findIndex(
      (s) => s.id === updatedSub.id && s.accountId === accountId,
    );
    if (index === -1) {
      throw new WebhookSubscriptionNotFoundError(updatedSub.id);
    }
    subscriptions[index] = updatedSub;
    await this.writeJsonAtomic(this.subscriptionsPath, subscriptions);
    return toPublicSubscription(updatedSub);
  }

  /**
   * Change the destination URL of a subscription.
   *
   * Whenever the URL changes, ownership of the new endpoint is unconfirmed.
   * This method resets verification state to `"pending"` and immediately issues
   * a fresh challenge so the subscriber must re-verify before deliveries resume.
   *
   * Returns the public subscription (secret omitted) with the new URL and the
   * pending challenge embedded.
   *
   * Throws {@link WebhookSubscriptionNotFoundError} for unknown / foreign IDs.
   */
  async updateSubscriptionUrl(
    accountId: string,
    id: string,
    newUrl: string,
  ): Promise<WebhookSubscriptionPublic> {
    // Validate the new URL first.
    try {
      new URL(newUrl);
    } catch {
      throw new Error('Invalid subscriber URL format');
    }

    const sub = await this.findOwnedSubscription(accountId, id);

    // No-op if the URL is unchanged.
    if (sub.url === newUrl) {
      return toPublicSubscription(sub);
    }

    // Reset verification state for the new endpoint.
    const withReset = this.ownershipVerifier.handleUrlChange(sub, newUrl);
    // Issue a fresh challenge for the new URL.
    const withChallenge = this.ownershipVerifier.issueChallenge(withReset, 'http_challenge');

    const subscriptions = await this.readAllSubscriptions();
    const index = subscriptions.findIndex((s) => s.id === id && s.accountId === accountId);
    if (index === -1) {
      throw new WebhookSubscriptionNotFoundError(id);
    }
    subscriptions[index] = withChallenge;
    await this.writeJsonAtomic(this.subscriptionsPath, subscriptions);
    return toPublicSubscription(withChallenge);
  }

  /**
   * Run the periodic revalidation pass and persist any subscriptions whose
   * state changed.
   *
   * Intended to be called by a background job or cron hook. Subscriptions
   * whose `nextRevalidationAt` has elapsed receive a fresh challenge; for
   * `http_challenge` subscriptions the platform delivers and verifies the
   * challenge in-line. `dns_txt` subscriptions are set to `pending` and await
   * the subscriber's DNS update.
   *
   * Returns the number of subscriptions that were re-challenged.
   */
  async runPeriodicRevalidation(): Promise<number> {
    const all = await this.readAllSubscriptions();
    const updated = await this.ownershipVerifier.scheduledRevalidation(all);

    if (updated.length === 0) return 0;

    // Merge the updated records back into the full list atomically.
    const updatedById = new Map(updated.map((s) => [s.id, s]));
    const merged = all.map((s) => updatedById.get(s.id) ?? s);
    await this.writeJsonAtomic(this.subscriptionsPath, merged);
    return updated.length;
  }
   * Returns false when the subscription does not exist or belongs to another account.
   */
  async deleteSubscription(accountId: string, id: string): Promise<boolean> {
    const subscriptions = await this.readAllSubscriptions();
    const index = subscriptions.findIndex(
      (sub) => sub.id === id && sub.accountId === accountId,
    );
    if (index === -1) {
      return false;
    }

    subscriptions.splice(index, 1);
    await this.writeJsonAtomic(this.subscriptionsPath, subscriptions);
    return true;
  }

  /**
   * Revoke a subscription owned by `accountId`.
   *
   * Revocation is a hard delete: the subscription stops receiving deliveries and
   * its secret can no longer be used. Throws {@link WebhookSubscriptionNotFoundError}
   * when the subscription is unknown or owned by another account.
   */
  async revokeSubscription(accountId: string, id: string): Promise<void> {
    const deleted = await this.deleteSubscription(accountId, id);
    if (!deleted) {
      throw new WebhookSubscriptionNotFoundError(id);
    }
  }

  /**
   * Rotate the signing secret for a subscription owned by `accountId`.
   *
   * The previous secret is invalidated immediately: deliveries are signed with
   * the new secret from the next dispatch onward. The new secret is returned
   * exactly once. Throws {@link WebhookSubscriptionNotFoundError} on cross-account
   * access.
   */
  async rotateSecret(accountId: string, id: string): Promise<WebhookSecretRotation> {
    const subscriptions = await this.readAllSubscriptions();
    const index = subscriptions.findIndex(
      (sub) => sub.id === id && sub.accountId === accountId,
    );
    if (index === -1) {
      throw new WebhookSubscriptionNotFoundError(id);
    }

    const rotated: WebhookSubscription = {
      ...subscriptions[index],
      secret: generateSecret(),
      secretRotatedAt: new Date().toISOString(),
    };
    subscriptions[index] = rotated;
    await this.writeJsonAtomic(this.subscriptionsPath, subscriptions);

    return { subscription: toPublicSubscription(rotated), secret: rotated.secret };
  }

  /** Read the raw subscription records (including secrets) from storage. */
  private async readAllSubscriptions(): Promise<WebhookSubscription[]> {
    try {
      const data = await fs.readFile(this.subscriptionsPath, 'utf-8');
      return JSON.parse(data) as WebhookSubscription[];
    } catch (err: unknown) {
      if ((err as { code?: string }).code === 'ENOENT') {
        return [];
      }
      console.error('Failed to read webhook subscriptions:', err);
      throw err;
    }
  }

  /** Resolve a subscription only when it is owned by `accountId`. */
  private async findOwnedSubscription(
    accountId: string,
    id: string,
  ): Promise<WebhookSubscription> {
    const subscriptions = await this.readAllSubscriptions();
    const sub = subscriptions.find(
      (candidate) => candidate.id === id && candidate.accountId === accountId,
    );
    if (!sub) {
      throw new WebhookSubscriptionNotFoundError(id);
    }
    return sub;
  }

  // ============================================
  // Idempotency Methods
  // ============================================

  /** Serialize mutations to the persistent idempotency store. */
  private async withDeduplicationLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.deduplicationLock;
    let release!: () => void;
    this.deduplicationLock = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async loadDeduplicationState(): Promise<void> {
    if (this.deduplicationLoaded) return;

    try {
      const data = await fs.readFile(this.deduplicationPath, 'utf-8');
      const state = JSON.parse(data) as DedupeState;
      if (Array.isArray(state.delivered)) {
        for (const key of state.delivered) {
          if (typeof key === 'string') this.deliveredEventKeys.add(key);
        }
      }
    } catch (err: unknown) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
    }

    this.deduplicationLoaded = true;
  }

  /**
   * Force a reload of the persisted idempotency state from disk.
   *
   * Useful after an external writer (or a previous process) updated the
   * deduplication store. Serialized through the deduplication lock so it
   * cannot interleave with an in-flight reservation.
   */
  async reloadDeduplicationState(): Promise<void> {
    await this.withDeduplicationLock(async () => {
      this.deduplicationLoaded = false;
      this.deliveredEventKeys.clear();
      await this.loadDeduplicationState();
    });
  }

  private async persistDeduplicationState(): Promise<void> {
    const state: DedupeState = {
      delivered: Array.from(this.deliveredEventKeys),
    };
    await this.writeJsonAtomic(this.deduplicationPath, state);
  }

  /** Reserve an event identity so concurrent dispatches cannot deliver twice. */
  private async reserveEvent(eventKey: string | null): Promise<boolean> {
    if (!eventKey) return true;

    return this.withDeduplicationLock(async () => {
      await this.loadDeduplicationState();
      if (this.deliveredEventKeys.has(eventKey) || this.inFlightEventKeys.has(eventKey)) {
        return false;
      }
      this.inFlightEventKeys.add(eventKey);
      return true;
    });
  }

  private async completeEvent(eventKey: string | null, delivered: boolean): Promise<void> {
    if (!eventKey) return;

    await this.withDeduplicationLock(async () => {
      this.inFlightEventKeys.delete(eventKey);
      if (!delivered) return;

      this.deliveredEventKeys.add(eventKey);
      await this.persistDeduplicationState();
    });
  }

  // ============================================
  // Log / Dead-Letter Queue (DLQ) Methods
  // ============================================

  /**
   * Append a failed delivery attempt to the dead-letter log.
   *
   * Transaction boundary: read -> push -> atomic write. The DLQ is the durable
   * source of truth for permanently failed deliveries and is append-only.
   * Write failures are logged but swallowed so a DLQ outage cannot crash the
   * dispatcher; callers that need strict durability should inspect
   * `getDeadLetters()` after `awaitPendingDeliveries()`.
   */
  async logToDeadLetter(attempt: WebhookDeliveryAttempt): Promise<void> {
    try {
      let deadLetters: WebhookDeliveryAttempt[] = [];
      try {
        const data = await fs.readFile(this.deadLetterPath, 'utf-8');
        const parsed = JSON.parse(data) as unknown;
        if (Array.isArray(parsed)) {
          deadLetters = parsed as WebhookDeliveryAttempt[];
        } else {
          console.error('Dead-letter log is corrupt: expected an array; starting fresh');
        }
      } catch (err: unknown) {
        if ((err as { code?: string }).code !== 'ENOENT') {
          console.error('Failed to read dead-letter log:', err);
        }
      }

      deadLetters.push(attempt);
      await this.writeJsonAtomic(this.deadLetterPath, deadLetters);
    } catch (err) {
      console.error('Critical failure writing to dead-letter log:', err);
    }
  }

  /**
   * Read all dead-letter deliveries.
   *
   * Re-reads from disk so a fresh process observes failures recorded by a
   * previous one.
   */
  async getDeadLetters(): Promise<WebhookDeliveryAttempt[]> {
    try {
      const data = await fs.readFile(this.deadLetterPath, 'utf-8');
      const parsed = JSON.parse(data) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('Dead-letter log is corrupt: expected an array');
      }
      return parsed as WebhookDeliveryAttempt[];
    } catch (err: unknown) {
      if ((err as { code?: string }).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  // ============================================
  // Webhook Dispatcher Methods
  // ============================================

  /**
   * Wait for all pending deliveries (and scheduled retries) to complete
   */
  async awaitPendingDeliveries(): Promise<void> {
    while (this.pendingDeliveries.size > 0) {
      const promises = Array.from(this.pendingDeliveries);
      await Promise.all(promises);
    }
  }

  /**
   * Dispatch an event to all interested subscribers.
   *
   * Idempotency semantics: for each matching subscription, a stable source
   * identity (see `getEventIdempotencyKey`) is reserved before delivery and
   * persisted only after a successful delivery. This yields at-least-once
   * delivery for events without a stable identity and effectively-once
   * delivery for events with one, including across process restarts.
   */
  async dispatchEvent(
    event: string,
    eventData: Record<string, unknown>,
    traceContext?: TraceContext
  ): Promise<void> {
    const parentTrace = traceContext ?? getActiveTrace();
    const subscriptions = await this.getSubscriptions();
    const matchingSubs = subscriptions.filter(
      (sub) => sub.events.includes(event) || sub.events.includes('*')
    );

    for (const sub of matchingSubs) {
      // Ownership gate (issue #385): do not deliver to destinations that have
      // not completed ownership verification. A missing `ownershipVerification`
      // field is treated as unverified so legacy records are gated until they
      // complete the challenge flow.
      if (!this.ownershipVerifier.isDeliveryAllowed(sub)) {
        console.warn(
          sanitizeString(
            `[Webhook skipped] Sub ${sub.id} destination not ownership-verified (status: ${sub.ownershipVerification?.verificationStatus ?? 'missing'}); skipping delivery of ${event}`,
          ),
        );
        continue;
      }

      // Dedupe per subscription: one subscriber must not suppress delivery to
      // another subscriber that is also listening for the same source event.
      const sourceKey = getEventIdempotencyKey(event, eventData);
      const eventKey = sourceKey ? `${sub.id}:${sourceKey}` : null;
      if (!(await this.reserveEvent(eventKey))) continue;

      const deliveryPromise = this.deliverWithRetry(sub, event, eventData, 1, undefined, parentTrace).then(
        (delivered) => this.completeEvent(eventKey, delivered),
        async () => {
          await this.completeEvent(eventKey, false);
        },
      );
      this.pendingDeliveries.add(deliveryPromise);
      deliveryPromise.finally(() => {
        this.pendingDeliveries.delete(deliveryPromise);
      });
    }
  }

  /**
   * Compute the bounded exponential backoff delay for a given attempt.
   * Attempt 1 -> baseDelay, attempt 2 -> 2*baseDelay, ... capped at maxBackoff.
   */
  private computeBackoffDelay(attemptNum: number): number {
    const exponential = this.baseDelay * Math.pow(2, attemptNum - 1);
    return Math.min(exponential, this.maxBackoff);
  }

  /**
   * Internal method to orchestrate delivery with backoff retries.
   *
   * A single delivery ID and timestamp are generated per logical delivery and
   * reused across retries so subscribers can deduplicate retried attempts.
   */
  private async deliverWithRetry(
    sub: WebhookSubscription,
    event: string,
    eventData: Record<string, unknown>,
    attemptNum = 1,
    delivery?: WebhookDeliveryMetadata,
    traceContext?: TraceContext,
  ): Promise<boolean> {
    const metadata: WebhookDeliveryMetadata = delivery ?? {
      deliveryId: 'del_' + randomUUID().replace(/-/g, ''),
      timestamp: Date.now(),
      signatureVersion: WEBHOOK_SIGNATURE_VERSION,
    };
    const { deliveryId, timestamp, signatureVersion } = metadata;

    // Trace context and span propagation
    const active = traceContext ?? getActiveTrace();
    const traceCtx = active ? createChildContext(active) : extractTraceContext({});
    const span = new Span(traceCtx, 'webhook.deliver', {
      'webhook.subscription_id': sub.id,
      'webhook.event': event,
      'webhook.attempt': attemptNum,
      'webhook.url': sub.url,
      'webhook.delivery_id': deliveryId,
    });

    const payload: WebhookPayload = {
      id: deliveryId,
      event,
      timestamp,
      payload: eventData,
    };

    const payloadStr = JSON.stringify(payload);
    const signature = signWebhookPayload(sub.secret, timestamp, deliveryId, payloadStr, signatureVersion);

    let success = false;
    let statusCode: number | null = null;
    let errorMessage: string | null = null;
    let skipped = false;

    const breaker = this.getBreaker(sub);
    if (!this.canAttempt(sub)) {
      skipped = true;
      errorMessage = `Destination circuit breaker is ${breaker.state}; delivery skipped`;
      span.setAttribute('webhook.breaker_state', breaker.state);
      span.setAttribute('webhook.skipped', true);
      span.end('ok');
      console.warn(sanitizeString(`[Webhook skipped] ${sub.url} breaker ${breaker.state}`));
      return false;
    }

    breaker.inFlight += 1;
    try {
      await this.limiter.run(async () => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.requestTimeoutMs);

        try {
          const outgoingHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
            'X-Webhook-Timestamp': timestamp.toString(),
            'X-Webhook-Signature': signature,
            'X-Webhook-Signature-Version': signatureVersion,
            'X-Webhook-Event': event,
            'X-Webhook-Delivery-Id': deliveryId,
          };
          injectTraceHeaders(traceCtx, outgoingHeaders);

          const response = await fetch(sub.url, {
            method: 'POST',
            headers: outgoingHeaders,
            body: payloadStr,
            signal: controller.signal,
          });

          statusCode = response.status;
          success = response.ok;

          if (!success) {
            errorMessage = `HTTP failure status: ${response.status}`;
          }
        } catch (err: unknown) {
          success = false;
          errorMessage = err instanceof Error ? err.message : String(err);
        } finally {
          clearTimeout(timeoutId);
        }
      });
    } finally {
      breaker.inFlight = Math.max(0, breaker.inFlight - 1);
    }

    if (!skipped) {
      if (success) {
        this.recordSuccess(sub);
      } else {
        this.recordFailure(sub);
      }
    }

    span.setAttribute('http.status_code', statusCode ?? 0);
    if (success) {
      span.end('ok');
    } else {
      if (errorMessage) span.setAttribute('error.message', sanitizeString(errorMessage));
      span.end('error');
    }

    const attemptRecord: WebhookDeliveryAttempt = {
      id: deliveryId,
      subscriptionId: sub.id,
      event,
      url: sub.url,
      payload: sanitizeObject(eventData),
      timestamp: new Date().toISOString(),
      statusCode,
      success,
      errorMessage: errorMessage ? sanitizeString(errorMessage) : null,
      attempt: attemptNum,
    };

    if (success) {
      console.log(sanitizeString(`[Webhook success] Event: ${event}, Sub: ${sub.id}, Url: ${sub.url}`));
      return true;
    }

    console.warn(
      sanitizeString(
        `[Webhook failure] Attempt ${attemptNum}/${this.maxRetries} to ${sub.url} failed. Error: ${errorMessage}`
      )
    );

    if (attemptNum < this.maxRetries) {
      const backoffDelay = this.computeBackoffDelay(attemptNum);

      const retryPromise = new Promise<boolean>((resolve) => {
        setTimeout(() => {
          this.deliverWithRetry(sub, event, eventData, attemptNum + 1, metadata, traceCtx).then(resolve, () => resolve(false));
        }, backoffDelay);
      });

      this.pendingDeliveries.add(retryPromise);
      retryPromise.finally(() => {
        this.pendingDeliveries.delete(retryPromise);
      });

      return retryPromise;
    } else {
      console.error(
        sanitizeString(
          `[Webhook dead-letter] All retries (${this.maxRetries}) exhausted for ${sub.url}. Writing to DLQ.`
        )
      );
      await this.logToDeadLetter(attemptRecord);
      return false;
    }
  }
}


/** Dispatch one of the campaign integration events through the signed delivery pipeline. */
export async function dispatchCampaignWebhook(
  event: CampaignWebhookEvent,
  payload: Record<string, unknown>,
  service = new WebhookService(),
): Promise<void> {
  if (!payload.eventId && !payload.verificationId && !payload.treeId && !payload.campaignId) {
    throw new Error("Campaign webhook payload must include a stable eventId, verificationId, treeId, or campaignId");
  }
  await service.dispatchEvent(event, payload);
}
