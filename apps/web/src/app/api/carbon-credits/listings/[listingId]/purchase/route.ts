import { z } from "zod";
import { getCarbonCreditMarketService } from "@/services/carbon-credit-market.service";
import { errorResponse, jsonResponse, parseBody, stellarAccount } from "../../../errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PurchaseSchema = z.object({
  buyer: stellarAccount,
  quantity: z.number().int().positive(),
  paymentReference: z.string().min(1).max(256).optional(),
  deliveryDeadlineAt: z.string().datetime().optional(),
});

/** POST /api/carbon-credits/listings/:listingId/purchase — authorize purchase into settlement escrow. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ listingId: string }> },
) {
  const body = await parseBody(request, PurchaseSchema);
  if ("response" in body) return body.response;
  try {
    const trade = getCarbonCreditMarketService().authorizePurchase({
      listingId: (await params).listingId,
      buyer: body.data.buyer,
      quantity: body.data.quantity,
      paymentReference: body.data.paymentReference ?? "unreferenced",
      deliveryDeadlineAt: body.data.deliveryDeadlineAt,
    });
    return jsonResponse(trade, 201);
  } catch (error) {
    return errorResponse(error);
  }
}
