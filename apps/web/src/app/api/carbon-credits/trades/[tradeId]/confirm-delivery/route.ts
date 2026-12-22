import { z } from "zod";
import { getCarbonCreditMarketService } from "@/services/carbon-credit-market.service";
import { errorResponse, jsonResponse, parseBody, stellarAccount } from "../../../errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ConfirmDeliverySchema = z.object({
  actor: stellarAccount,
  proof: z.object({
    provider: z.string().min(1).max(128),
    reference: z.string().min(1).max(256),
    proofHash: z.string().min(8).max(256),
    submittedAt: z.string().datetime().optional(),
    metadata: z.record(z.string(), z.string().max(256)).optional(),
  }),
});

/** POST /api/carbon-credits/trades/:tradeId/confirm-delivery — confirm proof and settle credits. */
export async function POST(request: Request, { params }: { params: Promise<{ tradeId: string }> }) {
  const body = await parseBody(request, ConfirmDeliverySchema);
  if ("response" in body) return body.response;
  try {
    const trade = getCarbonCreditMarketService().confirmDelivery({
      tradeId: (await params).tradeId,
      actor: body.data.actor,
      proof: body.data.proof,
    });
    return jsonResponse(trade);
  } catch (error) {
    return errorResponse(error);
  }
}
