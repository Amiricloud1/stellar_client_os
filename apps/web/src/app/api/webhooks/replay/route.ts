import { NextRequest, NextResponse } from "next/server";
import { authorizeAdminRequest } from "@/lib/admin-auth";
import {
  isWebhookReplayError,
  type ReplayOperator,
  type WebhookReplayErrorCode,
} from "@/lib/webhook-replay";
import {
  FileWebhookReplayStore,
  WebhookReplayService,
} from "@/services/webhook-replay.service";

export const runtime = "nodejs";

/**
 * Webhook delivery replay API (issue #386).
 *
 * `POST` with `action: "request"` validates the operator's reason and scoped
 * authorization, returns a redacted payload preview and issues a single-use
 * approval. `POST` with `action: "execute"` consumes that approval, applies
 * rate limits, preserves the original delivery identity and appends an audit
 * record.
 *
 * Access requires the privileged admin bearer token (`ADMIN_API_KEY`). The
 * caller's operator identity comes from the `X-Operator-Id` header and is
 * resolved against the server-side `WEBHOOK_REPLAY_OPERATORS` allowlist
 * (fail closed when unset).
 */

function getReplayService(): WebhookReplayService {
  return new WebhookReplayService({ store: new FileWebhookReplayStore() });
}

function resolveOperator(request: NextRequest): ReplayOperator | null {
  const operatorId = request.headers.get("x-operator-id")?.trim();
  if (!operatorId) return null;

  const raw = process.env.WEBHOOK_REPLAY_OPERATORS;
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const entry = (parsed as Record<string, unknown>)[operatorId];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    const scopes = Array.isArray(record.scopes)
      ? record.scopes.filter((value): value is string => typeof value === "string")
      : [];
    const accountIds = Array.isArray(record.accountIds)
      ? record.accountIds.filter((value): value is string => typeof value === "string")
      : [];
    return { operatorId, scopes, accountIds };
  } catch {
    return null;
  }
}

const ERROR_STATUS: Record<WebhookReplayErrorCode, number> = {
  MISSING_REASON: 400,
  FORBIDDEN_SCOPE: 403,
  DELIVERY_NOT_FOUND: 404,
  PAYLOAD_EXPIRED: 410,
  DESTINATION_CHANGED: 409,
  INVALID_APPROVAL: 403,
  APPROVAL_EXPIRED: 410,
  APPROVAL_MISMATCH: 409,
  RATE_LIMITED: 429,
  DUPLICATE_REPLAY: 409,
  DELIVERY_FAILED: 502,
};

function errorResponse(
  code: string,
  message: string,
  status: number,
  headers: Record<string, string> = {},
): NextResponse {
  return NextResponse.json({ success: false, error: message, code }, { status, headers });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const unauthorized = authorizeAdminRequest(request);
  if (unauthorized) return unauthorized;

  const operator = resolveOperator(request);
  if (!operator) {
    return errorResponse(
      "FORBIDDEN_SCOPE",
      "A replay operator with configured scopes is required",
      403,
    );
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.json();
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return errorResponse("INVALID_REQUEST", "A JSON object body is required", 400);
    }
    body = raw as Record<string, unknown>;
  } catch {
    return errorResponse("INVALID_REQUEST", "A JSON body is required", 400);
  }

  const action = body.action ?? "request";
  if (action !== "request" && action !== "execute") {
    return errorResponse("INVALID_REQUEST", "action must be request or execute", 400);
  }

  const subscriptionId =
    typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";
  const deliveryId = typeof body.deliveryId === "string" ? body.deliveryId.trim() : "";
  const reason = typeof body.reason === "string" ? body.reason : "";

  if (!subscriptionId || !deliveryId) {
    return errorResponse(
      "INVALID_REQUEST",
      "subscriptionId and deliveryId are required",
      400,
    );
  }

  const service = getReplayService();

  try {
    if (action === "request") {
      const result = await service.requestReplay({
        subscriptionId,
        deliveryId,
        reason,
        operator,
      });
      return NextResponse.json({ success: true, ...result }, { status: 200 });
    }

    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
    if (!approvalId) {
      return errorResponse("INVALID_APPROVAL", "approvalId is required", 400);
    }
    const audit = await service.executeReplay({
      subscriptionId,
      deliveryId,
      reason,
      approvalId,
      operator,
    });
    return NextResponse.json({ success: true, audit }, { status: 200 });
  } catch (error) {
    if (isWebhookReplayError(error)) {
      const headers: Record<string, string> = {};
      if (error.retryAfterMs !== undefined) {
        headers["Retry-After"] = String(Math.ceil(error.retryAfterMs / 1000));
      }
      return errorResponse(
        error.code,
        error.message,
        ERROR_STATUS[error.code] ?? 400,
        headers,
      );
    }
    console.error("Webhook replay failed", error);
    return errorResponse("INTERNAL_ERROR", "Webhook replay failed", 500);
  }
}
