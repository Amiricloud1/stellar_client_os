import { z } from "zod";
import { isStellarAccount } from "@/lib/admin-auth";
import { CarbonMarketError, type CarbonMarketErrorCode } from "@/services/carbon-credit-market.service";

/** Bearer token for the impact oracle that issues credits from verified campaigns. */
export const ISSUER_TOKEN_ENV = "CARBON_MARKET_ADMIN_TOKEN";

export const NO_STORE_HEADERS = { "Cache-Control": "private, no-store, max-age=0" };

export const stellarAccount = z.string().refine(isStellarAccount, "must be a Stellar account address");

const ERROR_STATUS: Record<CarbonMarketErrorCode, number> = {
  INVALID_INPUT: 400,
  SELF_TRADE: 400,
  DELIVERY_PROOF_REQUIRED: 400,
  NOT_LISTING_OWNER: 403,
  NOT_TRADE_PARTICIPANT: 403,
  LISTING_NOT_FOUND: 404,
  TRADE_NOT_FOUND: 404,
  INSUFFICIENT_CREDITS: 409,
  LISTING_NOT_OPEN: 409,
  INSUFFICIENT_LISTING_QUANTITY: 409,
  INVALID_TRADE_STATE: 409,
  DUPLICATE_DELIVERY_NOTICE: 409,
  DELIVERY_DEADLINE_PASSED: 409,
  DELIVERY_DEADLINE_NOT_REACHED: 409,
  REFUND_NOT_ALLOWED: 409,
  RECONCILIATION_MISMATCH: 409,
};

export function jsonResponse(data: unknown, status = 200, requestId?: string): Response {
  return Response.json(
    { data },
    { status, headers: { ...NO_STORE_HEADERS, ...(requestId ? { "X-Request-Id": requestId } : {}) } },
  );
}

export function badRequest(message: string, requestId?: string): Response {
  return Response.json(
    { error: message, code: "INVALID_INPUT" as const },
    { status: 400, headers: { ...NO_STORE_HEADERS, ...(requestId ? { "X-Request-Id": requestId } : {}) } },
  );
}

export function errorResponse(error: unknown, requestId?: string): Response {
  if (error instanceof CarbonMarketError) {
    return Response.json(
      { error: error.message, code: error.code },
      {
        status: ERROR_STATUS[error.code],
        headers: { ...NO_STORE_HEADERS, ...(requestId ? { "X-Request-Id": requestId } : {}) },
      },
    );
  }
  return Response.json(
    { error: "Carbon credit market request failed", code: "INTERNAL_ERROR" as const },
    { status: 500, headers: { ...NO_STORE_HEADERS, ...(requestId ? { "X-Request-Id": requestId } : {}) } },
  );
}

/** Parses a JSON body against `schema`, returning the data or a 400 response. */
export async function parseBody<T>(
  request: Request,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): Promise<{ data: T } | { response: Response }> {
  const requestId = request.headers.get("x-request-id") ?? undefined;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { response: badRequest("Body must be JSON", requestId) };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return {
      response: Response.json(
        { error: "Invalid carbon credit payload", code: "INVALID_INPUT" as const, details: parsed.error.flatten() },
        { status: 400, headers: { ...NO_STORE_HEADERS, ...(requestId ? { "X-Request-Id": requestId } : {}) } },
      ),
    };
  }
  return { data: parsed.data };
}
