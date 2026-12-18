import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { WebhookService } from '@/services/webhook.service';
import { VerificationAttemptLimitError } from '@/services/webhook-ownership-verifier';
import { WebhookSubscriptionNotFoundError } from '@/services/webhook.service';

interface RouteParams {
  params: Promise<{ id: string }> | { id: string };
}

const ReactivateBodySchema = z
  .object({
    /** Account ID of the caller; production callers supply this via auth middleware. */
    accountId: z.string().min(1),
    /**
     * Which verification method to use for the fresh challenge.
     * Defaults to `http_challenge`.
     */
    method: z.enum(['http_challenge', 'dns_txt']).default('http_challenge'),
  })
  .strict();

/**
 * POST /api/webhooks/subscriptions/[id]/reactivate
 *
 * Begin the re-activation flow for a `failed` or `expired` subscription.
 *
 * This endpoint resets the attempt count and issues a fresh ownership
 * challenge so the subscriber can re-verify their endpoint.  Delivery history
 * (dead-letter queue entries, audit records) is preserved intact.
 *
 * The subscription transitions to `"pending"` state; the subscriber must
 * then call `POST /verify` with a correct token to re-enable delivery.
 *
 * Response codes:
 * - 200  Fresh challenge issued; subscription is now `"pending"`.
 * - 400  Invalid request body.
 * - 404  Subscription not found or not owned by caller.
 * - 409  Subscription is already `"verified"` (no reactivation needed) or
 *         already `"pending"` (a challenge is already in flight).
 * - 422  Max attempt limit reached (should not happen after a reset, but
 *         surfaced as a safety net).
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

  const parsed = ReactivateBodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { accountId, method } = parsed.data;
  const service = new WebhookService();

  try {
    const all = await service['readAllSubscriptions']();
    const sub = all.find((s) => s.id === id && s.accountId === accountId);
    if (!sub) {
      throw new WebhookSubscriptionNotFoundError(id);
    }

    const updated = service.ownershipVerifier.reactivateSubscription(sub, method);
    await service.updateOwnershipVerification(accountId, updated);

    const challenge = updated.ownershipVerification?.currentChallenge;
    const dnsInstructions = service.ownershipVerifier.getDnsChallengeInstructions(updated);

    return NextResponse.json({
      subscriptionId: id,
      verificationStatus: updated.ownershipVerification?.verificationStatus,
      challenge: challenge
        ? {
            id: challenge.id,
            method: challenge.method,
            expiresAt: challenge.expiresAt,
            attemptCount: challenge.attemptCount,
            // token intentionally omitted from response — delivered to endpoint
          }
        : null,
      ...(dnsInstructions ? { dnsChallengeInstructions: dnsInstructions } : {}),
    });
  } catch (err) {
    if (err instanceof WebhookSubscriptionNotFoundError) {
      return NextResponse.json({ error: 'Subscription not found' }, { status: 404 });
    }
    if (err instanceof VerificationAttemptLimitError) {
      return NextResponse.json(
        { error: 'Attempt limit reached even after reset; contact support' },
        { status: 422 },
      );
    }
    // "already verified" or "already pending" — both are 409 conflicts.
    if (err instanceof Error && err.message.includes('already')) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
