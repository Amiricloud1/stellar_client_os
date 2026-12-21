/**
 * GET /api/campaigns/[id]/freshness — authoritative read-model freshness for
 * campaign details (issue #383).
 *
 * Returns the existing campaign details representation unchanged, with an
 * additive `freshness` section describing the source, ledger sequence,
 * observation time, age, lag, and freshness status of every chain-derived
 * field. Existing clients that ignore unknown fields are unaffected.
 */

import { getCampaign } from "@/services/campaign.service";
import { getCampaignFreshnessReport } from "@/services/campaign-freshness.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store, max-age=0" };

function noStore<T>(body: T, init?: ResponseInit): Response {
  return Response.json(body, {
    ...init,
    headers: { ...NO_STORE_HEADERS, ...(init?.headers ?? {}) },
  });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  const campaign = await getCampaign(id);
  if (!campaign) {
    return noStore({ error: "Campaign not found" }, { status: 404 });
  }

  const url = new URL(request.url);
  const requestedNetwork = url.searchParams.get("network");
  const network = requestedNetwork ?? campaign.network ?? null;

  const freshness = await getCampaignFreshnessReport(campaign, {
    network,
    now: Date.now(),
  });

  return noStore({ ...campaign, freshness });
}
