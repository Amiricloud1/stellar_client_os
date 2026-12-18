import { describe, it, expect, beforeEach } from 'vitest';
import {
  WebhookOwnershipVerifier,
  VerificationExpiredError,
  VerificationAttemptLimitError,
  VerificationTokenMismatchError,
  MAX_VERIFICATION_ATTEMPTS,
  DEFAULT_CHALLENGE_TTL_MS,
  DEFAULT_REVALIDATION_INTERVAL_MS,
  type ChallengeHttpClient,
  type DnsResolver,
} from './webhook-ownership-verifier';
import type { WebhookSubscription } from '@/types/webhook';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let now = 1_000_000_000_000; // frozen epoch ms
const clock = { now: () => now };

function advance(ms: number) {
  now += ms;
}

function resetClock() {
  now = 1_000_000_000_000;
}

function makeSub(overrides: Partial<WebhookSubscription> = {}): WebhookSubscription {
  return {
    id: 'sub_test01',
    accountId: 'acct_owner',
    url: 'https://example.com/webhooks',
    events: ['payment.succeeded'],
    secret: 'secret_abc123',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    version: 1,
    idempotencyKey: null,
    ...overrides,
  };
}

function makeVerifier(
  httpClient?: ChallengeHttpClient,
  dnsResolver?: DnsResolver,
) {
  return new WebhookOwnershipVerifier({ clock, httpClient, dnsResolver });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WebhookOwnershipVerifier', () => {
  beforeEach(() => {
    resetClock();
  });

  // =========================================================================
  // Challenge issuance
  // =========================================================================

  describe('issueChallenge', () => {
    it('creates a pending challenge with a unique token', () => {
      const verifier = makeVerifier();
      const sub = makeSub();
      const updated = verifier.issueChallenge(sub, 'http_challenge');

      const c = updated.ownershipVerification?.currentChallenge;
      expect(c).toBeDefined();
      expect(c!.status).toBe('pending');
      expect(c!.method).toBe('http_challenge');
      expect(c!.token).toHaveLength(64); // 32 bytes hex
      expect(c!.attemptCount).toBe(1);
      expect(updated.ownershipVerification!.verificationStatus).toBe('pending');
    });

    it('sets expiresAt to now + challenge TTL', () => {
      const verifier = makeVerifier();
      const updated = verifier.issueChallenge(makeSub(), 'http_challenge');
      const c = updated.ownershipVerification!.currentChallenge!;
      const issued = new Date(c.issuedAt).getTime();
      const expires = new Date(c.expiresAt).getTime();
      expect(expires - issued).toBe(DEFAULT_CHALLENGE_TTL_MS);
    });

    it('increments attemptCount on re-issue', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      sub = verifier.issueChallenge(sub, 'http_challenge');
      expect(sub.ownershipVerification!.currentChallenge!.attemptCount).toBe(2);
    });

    it('preserves the challenge ID across re-issuances', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const firstId = sub.ownershipVerification!.currentChallenge!.id;
      sub = verifier.issueChallenge(sub, 'http_challenge');
      expect(sub.ownershipVerification!.currentChallenge!.id).toBe(firstId);
    });

    it('rotates the token on re-issue', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const firstToken = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.issueChallenge(sub, 'http_challenge');
      expect(sub.ownershipVerification!.currentChallenge!.token).not.toBe(firstToken);
    });

    it('throws VerificationAttemptLimitError when limit is reached', () => {
      const verifier = makeVerifier();
      let sub = makeSub();
      for (let i = 0; i < MAX_VERIFICATION_ATTEMPTS; i++) {
        sub = verifier.issueChallenge(sub, 'http_challenge');
      }
      expect(() => verifier.issueChallenge(sub, 'http_challenge')).toThrow(
        VerificationAttemptLimitError,
      );
    });

    it('supports dns_txt method', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'dns_txt');
      expect(sub.ownershipVerification!.currentChallenge!.method).toBe('dns_txt');
    });
  });

  // =========================================================================
  // HTTP challenge verification
  // =========================================================================

  describe('verifyHttpChallenge', () => {
    it('transitions to verified on correct token', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;

      sub = verifier.verifyHttpChallenge(sub, token);

      expect(sub.ownershipVerification!.verificationStatus).toBe('verified');
      expect(sub.ownershipVerification!.currentChallenge!.status).toBe('verified');
      expect(sub.ownershipVerification!.lastVerifiedAt).toBeTruthy();
    });

    it('sets nextRevalidationAt after successful verification', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);

      const nextReval = new Date(sub.ownershipVerification!.nextRevalidationAt!).getTime();
      expect(nextReval - now).toBe(DEFAULT_REVALIDATION_INTERVAL_MS);
    });

    it('throws VerificationTokenMismatchError on wrong token', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      expect(() =>
        verifier.verifyHttpChallenge(sub, 'a'.repeat(64)),
      ).toThrow(VerificationTokenMismatchError);
    });

    it('throws VerificationExpiredError after the challenge window', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;

      advance(DEFAULT_CHALLENGE_TTL_MS + 1);

      expect(() => verifier.verifyHttpChallenge(sub, token)).toThrow(
        VerificationExpiredError,
      );
    });

    it('rejects an empty token', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      expect(() => verifier.verifyHttpChallenge(sub, '')).toThrow(
        VerificationTokenMismatchError,
      );
    });

    it('throws when no pending challenge exists', () => {
      const verifier = makeVerifier();
      expect(() =>
        verifier.verifyHttpChallenge(makeSub(), 'anytoken'),
      ).toThrow('No pending challenge');
    });

    it('rejects a captured token replayed after expiry', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;

      // Advance past expiry, then try to replay the original token.
      advance(DEFAULT_CHALLENGE_TTL_MS + 1);
      expect(() => verifier.verifyHttpChallenge(sub, token)).toThrow(
        VerificationExpiredError,
      );
    });
  });

  // =========================================================================
  // DNS TXT challenge verification
  // =========================================================================

  describe('verifyDnsChallenge', () => {
    it('transitions to verified when the TXT record matches', async () => {
      let sub = makeVerifier().issueChallenge(makeSub(), 'dns_txt');
      const token = sub.ownershipVerification!.currentChallenge!.token;

      const dnsResolver: DnsResolver = {
        resolveTxt: async () => [token],
      };
      const verifier = makeVerifier(undefined, dnsResolver);
      // Re-issue to get the same token into this verifier instance
      sub = verifier.issueChallenge(makeSub(), 'dns_txt');
      const correctToken = sub.ownershipVerification!.currentChallenge!.token;
      const dnsResolverWithToken: DnsResolver = {
        resolveTxt: async () => [correctToken],
      };
      const v2 = makeVerifier(undefined, dnsResolverWithToken);
      const result = await v2.verifyDnsChallenge(sub);
      expect(result.ownershipVerification!.verificationStatus).toBe('verified');
    });

    it('stays unverified when the TXT record is absent', async () => {
      const verifier = makeVerifier(undefined, { resolveTxt: async () => [] });
      const sub = verifier.issueChallenge(makeSub(), 'dns_txt');
      // verifyDnsChallenge with no match resolves challenge as failed internally
      // and throws VerificationTokenMismatchError
      await expect(verifier.verifyDnsChallenge(sub)).rejects.toThrow(
        VerificationTokenMismatchError,
      );
    });

    it('throws VerificationExpiredError when the challenge window elapsed', async () => {
      const verifier = makeVerifier(undefined, { resolveTxt: async () => [] });
      const sub = verifier.issueChallenge(makeSub(), 'dns_txt');
      advance(DEFAULT_CHALLENGE_TTL_MS + 1);
      await expect(verifier.verifyDnsChallenge(sub)).rejects.toThrow(
        VerificationExpiredError,
      );
    });

    it('handles DNS lookup failures as a mismatch (not a crash)', async () => {
      const verifier = makeVerifier(undefined, {
        resolveTxt: async () => { throw new Error('NXDOMAIN'); },
      });
      const sub = verifier.issueChallenge(makeSub(), 'dns_txt');
      await expect(verifier.verifyDnsChallenge(sub)).rejects.toThrow(
        VerificationTokenMismatchError,
      );
    });
  });

  // =========================================================================
  // Deliver-and-verify (HTTP round-trip)
  // =========================================================================

  describe('deliverAndVerifyHttpChallenge', () => {
    it('marks verified when the subscriber echoes the token in JSON', async () => {
      let sub = makeVerifier().issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;

      const httpClient: ChallengeHttpClient = {
        post: async (_url, _tok, _timeout) =>
          JSON.stringify({ challenge: token }),
      };
      const verifier = makeVerifier(httpClient);
      // Fresh issue to get the same token bound to this verifier
      sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const liveToken = sub.ownershipVerification!.currentChallenge!.token;
      const http2: ChallengeHttpClient = {
        post: async () => JSON.stringify({ challenge: liveToken }),
      };
      const v2 = makeVerifier(http2);
      const result = await v2.deliverAndVerifyHttpChallenge(sub);
      expect(result.ownershipVerification!.verificationStatus).toBe('verified');
    });

    it('records failure (not crash) when the subscriber endpoint returns wrong body', async () => {
      const httpClient: ChallengeHttpClient = {
        post: async () => JSON.stringify({ challenge: 'wrong_token' }),
      };
      const verifier = makeVerifier(httpClient);
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const result = await verifier.deliverAndVerifyHttpChallenge(sub);
      // Wrong token → failed
      expect(result.ownershipVerification!.verificationStatus).toBe('failed');
    });

    it('records failure (not crash) on network error', async () => {
      const httpClient: ChallengeHttpClient = {
        post: async () => { throw new Error('ECONNREFUSED'); },
      };
      const verifier = makeVerifier(httpClient);
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const result = await verifier.deliverAndVerifyHttpChallenge(sub);
      expect(result.ownershipVerification!.verificationStatus).toBe('failed');
    });
  });

  // =========================================================================
  // URL-change detection
  // =========================================================================

  describe('handleUrlChange', () => {
    it('resets verificationStatus to pending on URL change', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);
      expect(sub.ownershipVerification!.verificationStatus).toBe('verified');

      const reset = verifier.handleUrlChange(sub, 'https://new.example.com/wh');
      expect(reset.url).toBe('https://new.example.com/wh');
      expect(reset.ownershipVerification!.verificationStatus).toBe('pending');
      expect(reset.ownershipVerification!.currentChallenge).toBeNull();
      expect(reset.ownershipVerification!.nextRevalidationAt).toBeNull();
    });

    it('preserves lastVerifiedAt after URL change', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);
      const verifiedAt = sub.ownershipVerification!.lastVerifiedAt;

      const reset = verifier.handleUrlChange(sub, 'https://new.example.com/wh');
      expect(reset.ownershipVerification!.lastVerifiedAt).toBe(verifiedAt);
    });

    it('no-op when URL is unchanged (caller guards this but verifier state stays stable)', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      const verified = verifier.verifyHttpChallenge(sub, token);
      // Calling handleUrlChange with the SAME url still resets state;
      // the guard "url unchanged → skip" lives in WebhookService.updateSubscriptionUrl.
      const reset = verifier.handleUrlChange(verified, verified.url);
      expect(reset.ownershipVerification!.verificationStatus).toBe('pending');
    });
  });

  // =========================================================================
  // Periodic revalidation
  // =========================================================================

  describe('isDueForRevalidation', () => {
    it('returns false for a pending subscription', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      expect(verifier.isDueForRevalidation(sub)).toBe(false);
    });

    it('returns false before the revalidation window elapses', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);
      expect(verifier.isDueForRevalidation(sub)).toBe(false);
    });

    it('returns true once revalidationInterval has elapsed', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);

      advance(DEFAULT_REVALIDATION_INTERVAL_MS + 1);
      expect(verifier.isDueForRevalidation(sub)).toBe(true);
    });
  });

  describe('scheduledRevalidation', () => {
    it('re-challenges a verified subscription that is past its revalidation window', async () => {
      const httpClient: ChallengeHttpClient = {
        post: async () => JSON.stringify({ challenge: 'will-be-wrong' }),
      };
      const verifier = makeVerifier(httpClient);
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);

      advance(DEFAULT_REVALIDATION_INTERVAL_MS + 1);

      const updated = await verifier.scheduledRevalidation([sub]);
      // HTTP challenge was attempted; wrong body → status is 'failed'
      expect(updated).toHaveLength(1);
      expect(updated[0].ownershipVerification!.verificationStatus).toBe('failed');
    });

    it('skips subscriptions that are not due', async () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);

      // Not yet due
      const updated = await verifier.scheduledRevalidation([sub]);
      expect(updated).toHaveLength(0);
    });

    it('issues dns_txt challenge as pending (no inline delivery)', async () => {
      const dnsResolver: DnsResolver = {
        resolveTxt: async () => [],
      };
      const verifier = makeVerifier(undefined, dnsResolver);
      let sub = verifier.issueChallenge(makeSub(), 'dns_txt');
      // Manually inject a verified state with past nextRevalidationAt
      sub = {
        ...sub,
        ownershipVerification: {
          verificationStatus: 'verified',
          currentChallenge: {
            ...sub.ownershipVerification!.currentChallenge!,
            status: 'verified',
            method: 'dns_txt',
            attemptCount: 0,
          },
          lastVerifiedAt: new Date(now).toISOString(),
          nextRevalidationAt: new Date(now - 1).toISOString(),
        },
      };

      const updated = await verifier.scheduledRevalidation([sub]);
      expect(updated).toHaveLength(1);
      // DNS method: challenge issued as pending, no inline delivery
      expect(updated[0].ownershipVerification!.verificationStatus).toBe('pending');
    });
  });

  // =========================================================================
  // Safe disable
  // =========================================================================

  describe('disableUnverifiedSubscription', () => {
    it('transitions to failed state', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const disabled = verifier.disableUnverifiedSubscription(sub, 'failed');
      expect(disabled.ownershipVerification!.verificationStatus).toBe('failed');
      expect(disabled.ownershipVerification!.currentChallenge!.status).toBe('failed');
      expect(disabled.ownershipVerification!.currentChallenge!.resolvedAt).toBeTruthy();
    });

    it('transitions to expired state', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const disabled = verifier.disableUnverifiedSubscription(sub, 'expired');
      expect(disabled.ownershipVerification!.verificationStatus).toBe('expired');
    });

    it('clears nextRevalidationAt', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);
      // Inject a revalidation due date
      sub = { ...sub, ownershipVerification: { ...sub.ownershipVerification!, nextRevalidationAt: new Date(now + 1000).toISOString() } };

      const disabled = verifier.disableUnverifiedSubscription(sub, 'failed');
      expect(disabled.ownershipVerification!.nextRevalidationAt).toBeNull();
    });
  });

  // =========================================================================
  // Safe reactivation
  // =========================================================================

  describe('reactivateSubscription', () => {
    it('issues a fresh challenge from a failed subscription', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      sub = verifier.disableUnverifiedSubscription(sub, 'failed');

      const reactivated = verifier.reactivateSubscription(sub, 'http_challenge');
      expect(reactivated.ownershipVerification!.verificationStatus).toBe('pending');
      expect(reactivated.ownershipVerification!.currentChallenge!.attemptCount).toBe(1);
    });

    it('issues a fresh challenge from an expired subscription', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      sub = verifier.disableUnverifiedSubscription(sub, 'expired');

      const reactivated = verifier.reactivateSubscription(sub);
      expect(reactivated.ownershipVerification!.verificationStatus).toBe('pending');
    });

    it('preserves delivery history (lastVerifiedAt unchanged)', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);
      const verifiedAt = sub.ownershipVerification!.lastVerifiedAt;

      // Force expiry by exhausting attempts
      sub = verifier.disableUnverifiedSubscription(sub, 'failed');
      const reactivated = verifier.reactivateSubscription(sub);
      expect(reactivated.ownershipVerification!.lastVerifiedAt).toBe(verifiedAt);
    });

    it('throws when subscription is already verified', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);

      expect(() => verifier.reactivateSubscription(sub)).toThrow('already verified');
    });

    it('throws when subscription already has a pending challenge', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      expect(() => verifier.reactivateSubscription(sub)).toThrow('already has a pending challenge');
    });
  });

  // =========================================================================
  // isDeliveryAllowed
  // =========================================================================

  describe('isDeliveryAllowed', () => {
    it('returns false for a subscription with no ownershipVerification field', () => {
      const verifier = makeVerifier();
      expect(verifier.isDeliveryAllowed(makeSub())).toBe(false);
    });

    it('returns false for a pending subscription', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      expect(verifier.isDeliveryAllowed(sub)).toBe(false);
    });

    it('returns true only after successful verification', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);
      expect(verifier.isDeliveryAllowed(sub)).toBe(true);
    });

    it('returns false after the subscription is disabled', () => {
      const verifier = makeVerifier();
      let sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      const token = sub.ownershipVerification!.currentChallenge!.token;
      sub = verifier.verifyHttpChallenge(sub, token);
      sub = verifier.disableUnverifiedSubscription(sub, 'failed');
      expect(verifier.isDeliveryAllowed(sub)).toBe(false);
    });
  });

  // =========================================================================
  // DNS challenge instructions
  // =========================================================================

  describe('getDnsChallengeInstructions', () => {
    it('returns record name and value for a pending dns_txt challenge', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'dns_txt');
      const instructions = verifier.getDnsChallengeInstructions(sub);
      expect(instructions).not.toBeNull();
      expect(instructions!.recordName).toBe('_webhook-verify.example.com');
      expect(instructions!.recordValue).toBe(
        sub.ownershipVerification!.currentChallenge!.token,
      );
    });

    it('returns null for an http_challenge subscription', () => {
      const verifier = makeVerifier();
      const sub = verifier.issueChallenge(makeSub(), 'http_challenge');
      expect(verifier.getDnsChallengeInstructions(sub)).toBeNull();
    });

    it('returns null when no challenge is pending', () => {
      const verifier = makeVerifier();
      expect(verifier.getDnsChallengeInstructions(makeSub())).toBeNull();
    });
  });

  // =========================================================================
  // signChallengeToken (static helper)
  // =========================================================================

  describe('signChallengeToken', () => {
    it('produces a 64-character hex HMAC', () => {
      const sig = WebhookOwnershipVerifier.signChallengeToken('secret', 'token');
      expect(sig).toHaveLength(64);
      expect(sig).toMatch(/^[0-9a-f]+$/);
    });

    it('is deterministic for the same inputs', () => {
      const a = WebhookOwnershipVerifier.signChallengeToken('s', 't');
      const b = WebhookOwnershipVerifier.signChallengeToken('s', 't');
      expect(a).toBe(b);
    });

    it('differs when the secret changes', () => {
      const a = WebhookOwnershipVerifier.signChallengeToken('s1', 't');
      const b = WebhookOwnershipVerifier.signChallengeToken('s2', 't');
      expect(a).not.toBe(b);
    });
  });
});
