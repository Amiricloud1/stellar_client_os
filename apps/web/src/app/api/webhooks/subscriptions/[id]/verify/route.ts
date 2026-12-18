import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { WebhookService } from '@/services/webhook.service';
import {
  VerificationExpiredError,
  VerificationAttemptLimitError,
  VerificationTokenMismatchError,
} from '@/services/webhook-ownership-verifier';
import { WebhookSubscriptionNotFoundError } from '@/services/webhook.service';

interface RouteParams {
  params: Promise<{ id: string }> | { id: string };
}

const VerifyBodySchema = z
  .object({
    /**
     * Required for `http_challenge`: the token the subscriber echoes back.
     * Omitted (or null) when using `dns_txt` — the platform resolves the
     * TXT record directly.
     */
    token: z.string().min(1).optional(),
    /**
     * Which verification method to complete.  Defaults to `http_challenge`.
     * For `dns_txt` the platform polls DNS and does not need a token from the
     * request body.
     */
    method: z.enum(['http_challenge', 'dns_txt']).default('http_challenge'),
    /** Account ID of the caller; production callers supply this via auth middleware. */
    accountId: z.string().min(1),
  })
  .strict();

/**
 * POST /api/webhooks/subscriptions/[id]/verify
 *
 * Complete an outstanding ownership challenge.
 *
 * For `http_challenge`: the subscriber supplies the echoed token in the
 * request body.  The platform verifies it in constant time and transitions
 * the subscription to `"verified"` on success.
 *
 * For `dns_txt`: the platform resolves `_webhook-verify.<host>` and checks
 * whether the stored token appears as a TXT record.
 *
 * Response codes:
 * - 200  Verification succeeded; delivery will resume.
 * - 400  Invalid request body / method mismatch.
 * - 404  Subscription not found or not owned by caller.
 * - 409  Challenge expired — caller must request a new one.
 * - 410  Attempt limit reached — subscription disabled; use /reactivate.
 * - 422  Token mismatch — verification failed; attempt count incremented.
 */
export async function POST(req: NextRequest, { params }: RouteParams) {
  const resolvedParams = params instanceof Promise ? await params : params;
  const { id } = resolvedParams;

  if (!id) {
    return NextResponse.json({ error: 'Missing subscription ID' }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = VerifyBodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { accountId, method, token } = parsed.data;

  if (method === 'http_challenge' && !token) {
    return NextResponse.json(
      { error: 'token is required for http_challenge method' },
      { status: 400 },
    );
  }

  const service = new WebhookService();

  try {
    // Load the full subscription (with secret) to pass to the verifier.
    const all = await service['readAllSubscriptions']();
    const sub = all.find((s) => s.id === id && s.accountId === accountId);
    if (!sub) {
      throw new WebhookSubscriptionNotFoundError(id);
    }

    let updated =
      method === 'dns_txt'
        ? await service.ownershipVerifier.verifyDnsChallenge(sub)
        : service.ownershipVerifier.verifyHttpChallenge(sub, token!);

    const publicSub = await service.updateOwnershipVerification(accountId, updated);
    return NextResponse.json({
      subscriptionId: id,
      verificationStatus: updated.ownershipVerification?.verificationStatus,
      lastVerifiedAt: updated.ownershipVerification?.lastVerifiedAt,
      nextRevalidationAt: updated.ownershipVerification?.nextRevalidationAt,
    });
  } catch (err) {
    if (err instanceof WebhookSubscriptionNotFoundError) {
      return NextResponse.json({ error: 'Subscription not found' }, { status: 404 });
    }
    if (err instanceof VerificationExpiredError) {
      return NextResponse.json(
        { error: 'Challenge expired; request a new challenge to retry' },
        { status: 409 },
      );
    }
    if (err instanceof VerificationAttemptLimitError) {
      return NextResponse.json(
        { error: 'Max verification attempts reached; use the reactivate endpoint' },
        { status: 410 },
      );
    }
    if (err instanceof VerificationTokenMismatchError) {
      return NextResponse.json(
        { error: 'Token mismatch; verification failed' },
        { status: 422 },
      );
    }
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
