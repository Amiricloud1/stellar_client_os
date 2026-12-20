import { NextRequest, NextResponse } from 'next/server';
import { WebhookService } from '@/services/webhook.service';
import { WebhookSubscriptionNotFoundError } from '@/services/webhook.service';

interface RouteParams {
  params: Promise<{ id: string }> | { id: string };
}

/**
 * GET /api/webhooks/subscriptions/[id]/verification-status
 *
 * Return the current ownership verification state for a subscription.
 *
 * The response includes:
 * - `verificationStatus`  — `"pending"` | `"verified"` | `"failed"` | `"expired"`
 * - `currentChallenge`    — the active challenge record (token is NOT returned)
 * - `lastVerifiedAt`      — ISO string of the last successful verification
 * - `nextRevalidationAt`  — ISO string when the next periodic challenge is due
 * - `dnsChallengeInstructions` — present when method is `dns_txt` and status
 *   is `pending`; contains `recordName` and `recordValue` to publish
 *
 * Response codes:
 * - 200  State returned successfully.
 * - 400  Missing subscription ID.
 * - 404  Subscription not found or not owned by caller.
 */
export async function GET(req: NextRequest, { params }: RouteParams) {
  const resolvedParams = params instanceof Promise ? await params : params;
  const { id } = resolvedParams;

  if (!id) {
    return NextResponse.json({ error: 'Missing subscription ID' }, { status: 400 });
  }

  // accountId supplied via query param; production callers use auth middleware.
  const accountId = req.nextUrl.searchParams.get('accountId') ?? '';
  if (!accountId) {
    return NextResponse.json({ error: 'Missing accountId' }, { status: 400 });
  }

  const service = new WebhookService();

  try {
    const all = await service['readAllSubscriptions']();
    const sub = all.find((s) => s.id === id && s.accountId === accountId);
    if (!sub) {
      throw new WebhookSubscriptionNotFoundError(id);
    }

    const v = sub.ownershipVerification;

    // Strip the challenge token from the public response — it must only be
    // known to the subscriber and the platform; never returned via API.
    const challengePublic = v?.currentChallenge
      ? {
          id: v.currentChallenge.id,
          method: v.currentChallenge.method,
          status: v.currentChallenge.status,
          issuedAt: v.currentChallenge.issuedAt,
          expiresAt: v.currentChallenge.expiresAt,
          resolvedAt: v.currentChallenge.resolvedAt,
          attemptCount: v.currentChallenge.attemptCount,
          // token intentionally omitted
        }
      : null;

    const dnsChallengeInstructions = service.ownershipVerifier.getDnsChallengeInstructions(sub);

    return NextResponse.json({
      subscriptionId: id,
      verificationStatus: v?.verificationStatus ?? 'pending',
      currentChallenge: challengePublic,
      lastVerifiedAt: v?.lastVerifiedAt ?? null,
      nextRevalidationAt: v?.nextRevalidationAt ?? null,
      ...(dnsChallengeInstructions ? { dnsChallengeInstructions } : {}),
    });
  } catch (err) {
    if (err instanceof WebhookSubscriptionNotFoundError) {
      return NextResponse.json({ error: 'Subscription not found' }, { status: 404 });
    }
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
