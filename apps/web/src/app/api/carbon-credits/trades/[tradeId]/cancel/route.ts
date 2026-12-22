import { z } from "zod";
import { getCarbonCreditMarketService } from "@/services/carbon-credit-market.service";
import { errorResponse, jsonResponse, parseBody, stellarAccount } from "../../../errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CancelTradeSchema = z.object({
  actor: stellarAccount,
  reason: z.string().min(1).max(500),
});

/** POST /api/carbon-credits/trades/:tradeId/cancel — cancel/refund before delivery per policy. */
export async function POST(request: Request, { params }: { params: Promise<{ tradeId: string }> }) {
  const body = await parseBody(request, CancelTradeSchema);
  if ("response" in body) return body.response;
  try {
    const trade = getCarbonCreditMarketService().cancelTrade({
      tradeId: (await params).tradeId,
      actor: body.data.actor,
      reason: body.data.reason,
    });
    return jsonResponse(trade);
  } catch (error) {
    return errorResponse(error);
  }
}
