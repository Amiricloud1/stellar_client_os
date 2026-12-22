import { getCarbonCreditMarketService } from "@/services/carbon-credit-market.service";
import { errorResponse, jsonResponse } from "../../../errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/carbon-credits/trades/:tradeId/reconcile — deterministic trade reconciliation report. */
export async function GET(_request: Request, { params }: { params: Promise<{ tradeId: string }> }) {
  try {
    return jsonResponse(getCarbonCreditMarketService().reconcileTrade((await params).tradeId));
  } catch (error) {
    return errorResponse(error);
  }
}
