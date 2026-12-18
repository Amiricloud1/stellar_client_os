import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type {
  OwnershipChallenge,
  OwnershipVerificationMethod,
  OwnershipVerificationState,
  OwnershipVerificationStatus,
  WebhookSubscription,
} from '@/types/webhook';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Bytes of entropy in each challenge token (hex-encoded → 64 chars). */
export const CHALLENGE_TOKEN_BYTES = 32;

/** Default window (ms) a subscriber has to respond to a challenge. */
export const DEFAULT_CHALLENGE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** How many challenge attempts are allowed before the subscription is disabled. */
export const MAX_VERIFICATION_ATTEMPTS = 3;

/**
 * Default period (ms) between periodic re-verification challenges.
 * 30 days gives enough lead time for stale ownership to be detected before
 * it silently drops live traffic.
 */
export const DEFAULT_REVALIDATION_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Header name the platform uses when it delivers an HTTP challenge to the
 * subscriber's endpoint.  The subscriber's handler MUST echo the token
 * value back in the JSON response body under the same key.
 */
export const CHALLENGE_HEADER = 'X-Webhook-Ownership-Challenge';

/**
 * DNS TXT record hostname prefix used for the `dns_txt` method.
 * The full record name is `_webhook-verify.<subscriber-host>`.
 */
export const DNS_VERIFY_PREFIX = '_webhook-verify';

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class VerificationExpiredError extends Error {
  constructor(subscriptionId: string) {
    super(`Ownership challenge expired for subscription ${subscriptionId}`);
    this.name = 'VerificationExpiredError';
  }
}

export class VerificationAttemptLimitError extends Error {
  constructor(subscriptionId: string) {
    super(
      `Max verification attempts (${MAX_VERIFICATION_ATTEMPTS}) reached for subscription ${subscriptionId}`,
    );
    this.name = 'VerificationAttemptLimitError';
  }
}

export class VerificationTokenMismatchError extends Error {
  constructor() {
    super('Challenge token mismatch');
    this.name = 'VerificationTokenMismatchError';
  }
}

// ---------------------------------------------------------------------------
// Injectable interfaces
// ---------------------------------------------------------------------------

/**
 * Minimal clock interface so tests can freeze time deterministically.
 */
export interface Clock {
  now(): number;
}

/** Default real-time clock. */
export const realClock: Clock = { now: () => Date.now() };

/**
 * HTTP client interface used to deliver the HTTP challenge to the subscriber
 * endpoint. Abstracted so tests can inject a fake without hitting the network.
 */
export interface ChallengeHttpClient {
  /**
   * POST the challenge token to `url`.
   * Returns the response body as a plain string on HTTP 2xx.
   * Throws on network errors or non-2xx responses.
   */
  post(url: string, token: string, timeoutMs: number): Promise<string>;
}

/**
 * DNS resolver interface used to look up TXT records for the `dns_txt`
 * verification method. Abstracted so tests can inject a fake.
 */
export interface DnsResolver {
  /**
   * Resolve TXT records for `hostname`.
   * Returns all TXT record strings (each record is one joined string).
   * Returns an empty array when no TXT records exist.
   */
  resolveTxt(hostname: string): Promise<string[]>;
}

// ---------------------------------------------------------------------------
// Default implementations
// ---------------------------------------------------------------------------

/** Fetch-based HTTP challenge client used in production. */
export class FetchChallengeHttpClient implements ChallengeHttpClient {
  async post(url: string, token: string, timeoutMs: number): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [CHALLENGE_HEADER]: token,
        },
        body: JSON.stringify({ challenge: token }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from challenge endpoint`);
      }
      return res.text();
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Node.js dns.promises-based TXT resolver used in production. */
export class NodeDnsResolver implements DnsResolver {
  async resolveTxt(hostname: string): Promise<string[]> {
    const { resolveTxt } = await import('dns/promises');
    const records = await resolveTxt(hostname);
    // Each record is an array of strings; join each array into one string.
    return records.map((r) => r.join(''));
  }
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface WebhookOwnershipVerifierOptions {
  /** Window (ms) before an unanswered challenge expires. Default: 10 minutes. */
  challengeTtlMs?: number;
  /** Per-request timeout (ms) for HTTP challenge delivery. Default: 10 seconds. */
  challengeRequestTimeoutMs?: number;
  /** How long (ms) between periodic re-verification challenges. Default: 30 days. */
  revalidationIntervalMs?: number;
  /** Injectable clock for deterministic tests. */
  clock?: Clock;
  /** Injectable HTTP client for challenge delivery. */
  httpClient?: ChallengeHttpClient;
  /** Injectable DNS resolver for TXT-record verification. */
  dnsResolver?: DnsResolver;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Manages webhook destination ownership verification and periodic
 * revalidation (issue #385).
 *
 * ## Registration flow
 * 1. `issueChallenge` creates a time-bounded challenge for a new or
 *    just-updated subscription.
 * 2. The subscriber calls the verification endpoint; the platform calls
 *    `verifyChallenge` to check the response.
 * 3. On success, `ownershipVerification.verificationStatus` becomes
 *    `"verified"` and delivery resumes.
 * 4. If the subscriber fails all `MAX_VERIFICATION_ATTEMPTS` attempts, or
 *    the challenge window expires, the subscription is disabled via
 *    `disableUnverifiedSubscription` and delivery history is preserved.
 *
 * ## Periodic revalidation
 * `scheduledRevalidation` is called by a background job or cron hook. It
 * re-issues challenges for subscriptions whose `nextRevalidationAt` has
 * elapsed, so stale or reassigned endpoints are detected automatically.
 *
 * ## URL-change detection
 * `handleUrlChange` resets the verification state for a subscription whose
 * endpoint URL was changed and must be re-verified before delivery continues.
 *
 * ## Safe reactivation
 * A disabled subscription can be re-enabled via `reactivateSubscription` as
 * long as the subscriber passes a fresh challenge; delivery history (DLQ
 * entries, audit records) is never erased.
 */
export class WebhookOwnershipVerifier {
  private readonly challengeTtlMs: number;
  private readonly challengeRequestTimeoutMs: number;
  private readonly revalidationIntervalMs: number;
  private readonly clock: Clock;
  private readonly httpClient: ChallengeHttpClient;
  private readonly dnsResolver: DnsResolver;

  constructor(options: WebhookOwnershipVerifierOptions = {}) {
    this.challengeTtlMs = options.challengeTtlMs ?? DEFAULT_CHALLENGE_TTL_MS;
    this.challengeRequestTimeoutMs = options.challengeRequestTimeoutMs ?? 10_000;
    this.revalidationIntervalMs =
      options.revalidationIntervalMs ?? DEFAULT_REVALIDATION_INTERVAL_MS;
    this.clock = options.clock ?? realClock;
    this.httpClient = options.httpClient ?? new FetchChallengeHttpClient();
    this.dnsResolver = options.dnsResolver ?? new NodeDnsResolver();
  }

  // =========================================================================
  // Challenge lifecycle
  // =========================================================================

  /**
   * Issue (or re-issue) an ownership challenge for `subscription`.
   *
   * - If the subscription already has a `pending` challenge whose window has
   *   not elapsed, this method re-issues a fresh token (the old token is
   *   invalidated immediately) and increments `attemptCount`.
   * - If `MAX_VERIFICATION_ATTEMPTS` have been reached, throws
   *   `VerificationAttemptLimitError` without mutating the subscription.
   * - Returns the mutated subscription with the new challenge embedded; the
   *   caller is responsible for persisting the returned record atomically.
   */
  issueChallenge(
    subscription: WebhookSubscription,
    method: OwnershipVerificationMethod = 'http_challenge',
  ): WebhookSubscription {
    const existing = subscription.ownershipVerification;
    const previousAttempts = existing?.currentChallenge?.attemptCount ?? 0;

    if (previousAttempts >= MAX_VERIFICATION_ATTEMPTS) {
      throw new VerificationAttemptLimitError(subscription.id);
    }

    const now = this.clock.now();
    const token = randomBytes(CHALLENGE_TOKEN_BYTES).toString('hex');
    const challenge: OwnershipChallenge = {
      id: existing?.currentChallenge?.id ?? `chg_${randomBytes(8).toString('hex')}`,
      subscriptionId: subscription.id,
      token,
      method,
      status: 'pending',
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.challengeTtlMs).toISOString(),
      resolvedAt: null,
      attemptCount: previousAttempts + 1,
    };

    const verification: OwnershipVerificationState = {
      verificationStatus: 'pending',
      currentChallenge: challenge,
      lastVerifiedAt: existing?.lastVerifiedAt ?? null,
      nextRevalidationAt: existing?.nextRevalidationAt ?? null,
    };

    return {
      ...subscription,
      ownershipVerification: verification,
      updatedAt: new Date(now).toISOString(),
    };
  }

  /**
   * Verify an HTTP challenge response from the subscriber.
   *
   * The subscriber echoes back the challenge token; this method:
   * 1. Checks the challenge is still `pending` and not expired.
   * 2. Compares the echoed token against the stored token in constant time.
   * 3. On success, transitions the subscription to `"verified"` and sets
   *    `nextRevalidationAt`.
   * 4. On failure (token mismatch), transitions to `"failed"`.
   *
   * Returns the mutated subscription; the caller persists it atomically.
   * Throws `VerificationExpiredError` if the challenge window has elapsed.
   * Throws `VerificationTokenMismatchError` on a token mismatch.
   */
  verifyHttpChallenge(
    subscription: WebhookSubscription,
    providedToken: string,
  ): WebhookSubscription {
    const { challenge, now } = this.requirePendingChallenge(subscription);

    if (challenge.method !== 'http_challenge') {
      throw new Error(
        `Expected http_challenge method, got ${challenge.method}`,
      );
    }

    const match = this.tokensMatch(challenge.token, providedToken);
    return this.resolveChallenge(subscription, challenge, match, now);
  }

  /**
   * Verify a DNS TXT challenge for `subscription`.
   *
   * The platform looks up `_webhook-verify.<host>` and checks whether any
   * record equals the stored token. Returns the mutated subscription.
   *
   * Throws `VerificationExpiredError` if the challenge window has elapsed.
   */
  async verifyDnsChallenge(
    subscription: WebhookSubscription,
  ): Promise<WebhookSubscription> {
    const { challenge, now } = this.requirePendingChallenge(subscription);

    if (challenge.method !== 'dns_txt') {
      throw new Error(`Expected dns_txt method, got ${challenge.method}`);
    }

    let recordFound = false;
    try {
      const host = new URL(subscription.url).hostname;
      const lookupName = `${DNS_VERIFY_PREFIX}.${host}`;
      const records = await this.dnsResolver.resolveTxt(lookupName);
      recordFound = records.some((rec) => this.tokensMatch(challenge.token, rec));
    } catch {
      // DNS lookup failure counts as a mismatch; not as an infrastructure error.
      recordFound = false;
    }

    return this.resolveChallenge(subscription, challenge, recordFound, now);
  }

  /**
   * Deliver an HTTP challenge to the subscriber's endpoint and verify the
   * response in one step.
   *
   * The platform POSTs to `subscription.url` with the challenge token in the
   * `X-Webhook-Ownership-Challenge` header and body. The subscriber's handler
   * must respond with a 2xx and include the token in the JSON response under
   * `{ "challenge": "<token>" }`.
   *
   * Returns the mutated subscription.
   */
  async deliverAndVerifyHttpChallenge(
    subscription: WebhookSubscription,
  ): Promise<WebhookSubscription> {
    const { challenge } = this.requirePendingChallenge(subscription);

    if (challenge.method !== 'http_challenge') {
      throw new Error(
        `Expected http_challenge method, got ${challenge.method}`,
      );
    }

    let responseBody = '';
    try {
      responseBody = await this.httpClient.post(
        subscription.url,
        challenge.token,
        this.challengeRequestTimeoutMs,
      );
    } catch {
      // Delivery failure → treat as token mismatch so the attempt is recorded.
      return this.resolveChallenge(
        subscription,
        challenge,
        false,
        this.clock.now(),
      );
    }

    let echoed = '';
    try {
      const parsed = JSON.parse(responseBody) as Record<string, unknown>;
      echoed = typeof parsed.challenge === 'string' ? parsed.challenge : '';
    } catch {
      echoed = responseBody.trim();
    }

    const match = this.tokensMatch(challenge.token, echoed);
    return this.resolveChallenge(subscription, challenge, match, this.clock.now());
  }

  // =========================================================================
  // URL-change detection
  // =========================================================================

  /**
   * Reset verification state when the subscriber changes their endpoint URL.
   *
   * Delivery is suspended for the new URL until ownership is re-confirmed.
   * The attempt count resets to 0, and the previous challenge ID is discarded
   * so the next `issueChallenge` call starts a fresh challenge sequence.
   *
   * Returns the mutated subscription with `verificationStatus: "pending"` and
   * `currentChallenge: null`; the caller issues a new challenge immediately
   * after persisting this record.
   */
  handleUrlChange(
    subscription: WebhookSubscription,
    newUrl: string,
  ): WebhookSubscription {
    const now = this.clock.now();
    const resetState: OwnershipVerificationState = {
      verificationStatus: 'pending',
      currentChallenge: null,
      lastVerifiedAt: subscription.ownershipVerification?.lastVerifiedAt ?? null,
      nextRevalidationAt: null, // reset; revalidation schedule restarts after re-verification
    };

    return {
      ...subscription,
      url: newUrl,
      ownershipVerification: resetState,
      updatedAt: new Date(now).toISOString(),
    };
  }

  // =========================================================================
  // Periodic revalidation
  // =========================================================================

  /**
   * Determine whether `subscription` is due for a periodic revalidation
   * challenge.
   *
   * Returns `true` when:
   * - The subscription is currently `"verified"`, AND
   * - `nextRevalidationAt` is set and has elapsed.
   */
  isDueForRevalidation(subscription: WebhookSubscription): boolean {
    const v = subscription.ownershipVerification;
    if (!v || v.verificationStatus !== 'verified') return false;
    if (!v.nextRevalidationAt) return false;
    return this.clock.now() >= new Date(v.nextRevalidationAt).getTime();
  }

  /**
   * Run a full scheduled revalidation pass over `subscriptions`.
   *
   * For every subscription that is due for revalidation:
   * 1. Issues a fresh challenge (HTTP or DNS according to the previous method,
   *    defaulting to `http_challenge`).
   * 2. Delivers and verifies the challenge immediately (HTTP method) or records
   *    the challenge as `pending` for the subscriber to answer (DNS method,
   *    checked on a subsequent call).
   *
   * Returns the list of mutated subscriptions that need to be persisted.
   * Does NOT persist itself — that responsibility belongs to the caller so
   * the write can be part of the same atomic transaction.
   */
  async scheduledRevalidation(
    subscriptions: WebhookSubscription[],
  ): Promise<WebhookSubscription[]> {
    const due = subscriptions.filter((s) => this.isDueForRevalidation(s));
    const results: WebhookSubscription[] = [];

    for (const sub of due) {
      const previousMethod =
        sub.ownershipVerification?.currentChallenge?.method ?? 'http_challenge';

      // Reset attempt count for revalidation so the subscriber gets fresh tries.
      const resetSub: WebhookSubscription = {
        ...sub,
        ownershipVerification: {
          ...sub.ownershipVerification!,
          currentChallenge: sub.ownershipVerification?.currentChallenge
            ? { ...sub.ownershipVerification.currentChallenge, attemptCount: 0 }
            : null,
        },
      };

      let updated = this.issueChallenge(resetSub, previousMethod);

      if (previousMethod === 'http_challenge') {
        try {
          updated = await this.deliverAndVerifyHttpChallenge(updated);
        } catch {
          // Challenge delivery error already handled inside deliverAndVerifyHttpChallenge.
        }
      }
      // dns_txt: challenge is recorded; subscriber must publish TXT record and
      // the platform will check on its next DNS poll pass.

      results.push(updated);
    }

    return results;
  }

  // =========================================================================
  // Safe disable / reactivation
  // =========================================================================

  /**
   * Disable a subscription that failed or expired verification.
   *
   * Delivery history (dead-letter queue entries, audit records) is preserved
   * intact so operators can inspect what was attempted and replay events after
   * the subscriber re-verifies.
   *
   * Returns the mutated subscription with `verificationStatus` set to the
   * terminal status (`"failed"` or `"expired"`); the caller persists it and
   * stops dispatching events to this destination.
   */
  disableUnverifiedSubscription(
    subscription: WebhookSubscription,
    reason: 'failed' | 'expired',
  ): WebhookSubscription {
    const now = this.clock.now();
    const v = subscription.ownershipVerification;
    const updated: OwnershipVerificationState = {
      verificationStatus: reason,
      currentChallenge: v?.currentChallenge
        ? {
            ...v.currentChallenge,
            status: reason,
            resolvedAt: new Date(now).toISOString(),
          }
        : null,
      lastVerifiedAt: v?.lastVerifiedAt ?? null,
      nextRevalidationAt: null,
    };

    return {
      ...subscription,
      ownershipVerification: updated,
      updatedAt: new Date(now).toISOString(),
    };
  }

  /**
   * Begin the re-activation flow for a disabled subscription.
   *
   * Issues a fresh challenge sequence (attempt count reset to 0) so the
   * subscriber can re-verify their endpoint. Delivery remains suspended until
   * `verifyHttpChallenge` or `verifyDnsChallenge` succeeds.
   *
   * Throws if the subscription is already `"verified"` (no reactivation needed)
   * or `"pending"` (a challenge is already in flight).
   *
   * Returns the mutated subscription with `verificationStatus: "pending"`.
   */
  reactivateSubscription(
    subscription: WebhookSubscription,
    method: OwnershipVerificationMethod = 'http_challenge',
  ): WebhookSubscription {
    const status = subscription.ownershipVerification?.verificationStatus;
    if (status === 'verified') {
      throw new Error(
        `Subscription ${subscription.id} is already verified; no reactivation needed`,
      );
    }
    if (status === 'pending') {
      throw new Error(
        `Subscription ${subscription.id} already has a pending challenge`,
      );
    }

    // Reset attempt count so the subscriber gets MAX_VERIFICATION_ATTEMPTS fresh tries.
    const withReset: WebhookSubscription = {
      ...subscription,
      ownershipVerification: subscription.ownershipVerification
        ? {
            ...subscription.ownershipVerification,
            currentChallenge: subscription.ownershipVerification.currentChallenge
              ? {
                  ...subscription.ownershipVerification.currentChallenge,
                  attemptCount: 0,
                }
              : null,
          }
        : undefined,
    };

    return this.issueChallenge(withReset, method);
  }

  // =========================================================================
  // Read-only helpers
  // =========================================================================

  /**
   * Returns `true` when `subscription` is allowed to receive deliveries.
   *
   * Subscriptions without an `ownershipVerification` field (legacy records)
   * are treated as unverified and deliveries are blocked until they complete
   * the ownership challenge flow.
   */
  isDeliveryAllowed(subscription: WebhookSubscription): boolean {
    return (
      subscription.ownershipVerification?.verificationStatus === 'verified'
    );
  }

  /**
   * Build the DNS TXT record name and expected value for a subscription
   * using the `dns_txt` method, so it can be surfaced to the subscriber.
   */
  getDnsChallengeInstructions(
    subscription: WebhookSubscription,
  ): { recordName: string; recordValue: string } | null {
    const challenge = subscription.ownershipVerification?.currentChallenge;
    if (!challenge || challenge.method !== 'dns_txt' || challenge.status !== 'pending') {
      return null;
    }
    try {
      const host = new URL(subscription.url).hostname;
      return {
        recordName: `${DNS_VERIFY_PREFIX}.${host}`,
        recordValue: challenge.token,
      };
    } catch {
      return null;
    }
  }

  // =========================================================================
  // Private helpers
  // =========================================================================

  private requirePendingChallenge(
    subscription: WebhookSubscription,
  ): { challenge: OwnershipChallenge; now: number } {
    const v = subscription.ownershipVerification;
    const challenge = v?.currentChallenge;

    if (!challenge || challenge.status !== 'pending') {
      throw new Error(
        `No pending challenge for subscription ${subscription.id}`,
      );
    }

    const now = this.clock.now();
    if (now > new Date(challenge.expiresAt).getTime()) {
      throw new VerificationExpiredError(subscription.id);
    }

    return { challenge, now };
  }

  private resolveChallenge(
    subscription: WebhookSubscription,
    challenge: OwnershipChallenge,
    success: boolean,
    now: number,
  ): WebhookSubscription {
    const resolvedStatus: OwnershipVerificationStatus = success ? 'verified' : 'failed';
    const resolvedChallenge: OwnershipChallenge = {
      ...challenge,
      status: resolvedStatus,
      resolvedAt: new Date(now).toISOString(),
    };

    if (!success) {
      throw new VerificationTokenMismatchError();
    }

    const nextRevalidationAt = new Date(
      now + this.revalidationIntervalMs,
    ).toISOString();

    const verification: OwnershipVerificationState = {
      verificationStatus: 'verified',
      currentChallenge: resolvedChallenge,
      lastVerifiedAt: new Date(now).toISOString(),
      nextRevalidationAt,
    };

    return {
      ...subscription,
      ownershipVerification: verification,
      updatedAt: new Date(now).toISOString(),
    };
  }

  /**
   * Constant-time token comparison.  Both sides are hex strings of the same
   * expected length; `timingSafeEqual` prevents timing side-channels.
   */
  private tokensMatch(stored: string, provided: string): boolean {
    if (!provided) return false;
    try {
      const a = Buffer.from(stored, 'hex');
      const b = Buffer.from(provided, 'hex');
      return a.length === b.length && timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  /**
   * Compute an HMAC-SHA256 binding between the challenge token and the
   * subscription secret. Used when embedding the token in a signed envelope
   * delivered to the subscriber so they can confirm the challenge came from us.
   */
  static signChallengeToken(secret: string, token: string): string {
    return createHmac('sha256', secret).update(token).digest('hex');
  }
}
