import { NextRequest, NextResponse } from "next/server";
import {
  createSelectiveDisclosureClaim,
  isSelectiveDisclosureError,
  verifySelectiveDisclosureClaim,
  type DisclosedFields,
} from "@/lib/selective-disclosure-receipt";

export const runtime = "nodejs";

/**
 * Selective-disclosure donor receipt API (issue #389).
 *
 * `POST` issues a signed, minimal public proof for a contribution. Private
 * inputs (donor reference, full evidence/receipt, scope secret) never appear
 * in the response; the claim carries only an explicit allowlist of disclosed
 * fields, an opaque per-campaign scope, an evidence commitment, audience and
 * expiry. `PUT` verifies a claim using only public information (issuer public
 * key, expected audience, clock and revocation lists).
 *
 * Configuration:
 * - `SELECTIVE_DISCLOSURE_ISSUER_PRIVATE_KEY` — Ed25519 PKCS#8 PEM (POST)
 * - `SELECTIVE_DISCLOSURE_ISSUER_PUBLIC_KEY` — Ed25519 SPKI PEM (PUT)
 * - `SELECTIVE_DISCLOSURE_SCOPE_SECRET` — server secret, >= 16 chars (POST)
 * - `SELECTIVE_DISCLOSURE_ISSUER` — issuer label (default `fundable-donor-receipts`)
 * - `SELECTIVE_DISCLOSURE_REVOKED_CONSENTS` — comma-separated revoked consent ids
 * - `SELECTIVE_DISCLOSURE_REVOKED_CLAIMS` — comma-separated revoked claim ids
 */

const DEFAULT_ISSUER = "fundable-donor-receipts";

type RouteContext = { params: Promise<{ id: string }> };

function errorResponse(
  message: string,
  status: number,
  code?: string,
  extra: Record<string, unknown> = {},
): NextResponse {
  return NextResponse.json(
    { success: false, error: message, ...(code ? { code } : {}), ...extra },
    { status },
  );
}

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function readBody(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export async function POST(
  request: NextRequest,
  context: RouteContext,
): Promise<NextResponse> {
  const { id: campaignId } = await context.params;
  const privateKeyPem = process.env.SELECTIVE_DISCLOSURE_ISSUER_PRIVATE_KEY;
  const scopeSecret = process.env.SELECTIVE_DISCLOSURE_SCOPE_SECRET;
  if (!privateKeyPem || !scopeSecret) {
    return errorResponse(
      "Selective-disclosure issuance is not configured",
      503,
      "policy_unavailable",
    );
  }

  let body: Record<string, unknown> | null;
  try {
    body = readBody(await request.json());
  } catch {
    return errorResponse("A JSON object body is required", 400, "INVALID_INPUT");
  }
  if (!body) {
    return errorResponse("A JSON object body is required", 400, "INVALID_INPUT");
  }

  const donorRef =
    typeof body.donorRef === "string"
      ? body.donorRef
      : typeof body.donorAddress === "string"
        ? body.donorAddress
        : "";
  const evidence = readBody(body.evidence);
  if (!evidence) {
    return errorResponse(
      "evidence must be a non-empty object",
      400,
      "INVALID_EVIDENCE",
    );
  }
  if (
    typeof evidence.campaignId === "string" &&
    evidence.campaignId.trim() !== campaignId
  ) {
    return errorResponse(
      "evidence.campaignId must match the campaign in the URL",
      400,
      "INVALID_EVIDENCE",
    );
  }

  const audience = typeof body.audience === "string" ? body.audience : "";
  const consentId = typeof body.consentId === "string" ? body.consentId : "";
  const disclose =
    body.disclose !== null && typeof body.disclose === "object" && !Array.isArray(body.disclose)
      ? (body.disclose as DisclosedFields)
      : null;
  if (!disclose) {
    return errorResponse(
      "disclose must be an object of explicitly disclosed fields",
      400,
      "INVALID_INPUT",
    );
  }

  try {
    const claim = createSelectiveDisclosureClaim(
      {
        donorRef,
        campaignId,
        evidence: { ...evidence, campaignId },
        issuer:
          typeof body.issuer === "string" && body.issuer.trim().length > 0
            ? body.issuer
            : process.env.SELECTIVE_DISCLOSURE_ISSUER?.trim() || DEFAULT_ISSUER,
        audience,
        consentId,
        disclose,
        scopeSecret,
        ...(typeof body.issuedAt === "string" ? { issuedAt: body.issuedAt } : {}),
        ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
        ...(typeof body.ttlMs === "number" ? { ttlMs: body.ttlMs } : {}),
        ...(typeof body.claimId === "string" ? { claimId: body.claimId } : {}),
      },
      { privateKeyPem },
    );
    return NextResponse.json({ success: true, claim }, { status: 201 });
  } catch (error) {
    if (isSelectiveDisclosureError(error)) {
      if (error.code === "INVALID_KEYS") {
        return errorResponse(error.message, 503, "policy_unavailable");
      }
      return errorResponse(error.message, 400, error.code);
    }
    console.error("Selective-disclosure claim issuance failed", error);
    return errorResponse("Failed to issue selective-disclosure claim", 500);
  }
}

export async function PUT(
  request: NextRequest,
  context: RouteContext,
): Promise<NextResponse> {
  const { id: campaignId } = await context.params;
  const publicKeyPem = process.env.SELECTIVE_DISCLOSURE_ISSUER_PUBLIC_KEY;
  if (!publicKeyPem) {
    return errorResponse(
      "Selective-disclosure verification is not configured",
      503,
      "policy_unavailable",
    );
  }

  let body: Record<string, unknown> | null;
  try {
    body = readBody(await request.json());
  } catch {
    return errorResponse("A JSON object body is required", 400, "INVALID_INPUT");
  }
  if (!body) {
    return errorResponse("A JSON object body is required", 400, "INVALID_INPUT");
  }

  if (body.claim === undefined) {
    return errorResponse("claim is required", 400, "INVALID_INPUT");
  }
  const audience = typeof body.audience === "string" ? body.audience.trim() : "";
  if (!audience) {
    return errorResponse("audience is required", 400, "INVALID_AUDIENCE");
  }

  const claim = body.claim;
  const claimRecord = readBody(claim);
  const disclosed = claimRecord ? readBody(claimRecord.disclosed) : null;
  if (
    disclosed &&
    typeof disclosed.campaignId === "string" &&
    disclosed.campaignId.trim() !== campaignId
  ) {
    return NextResponse.json(
      {
        success: true,
        verified: false,
        code: "CAMPAIGN_SCOPE_MISMATCH",
        reason: "Claim disclosed campaignId does not match the campaign in the URL",
      },
      { status: 200 },
    );
  }

  try {
    const result = verifySelectiveDisclosureClaim(claim, {
      trustedIssuers: [
        {
          issuer: process.env.SELECTIVE_DISCLOSURE_ISSUER?.trim() || DEFAULT_ISSUER,
          publicKeyPem,
        },
      ],
      expectedAudience: audience,
      revokedConsentIds: parseList(process.env.SELECTIVE_DISCLOSURE_REVOKED_CONSENTS),
      revokedClaimIds: parseList(process.env.SELECTIVE_DISCLOSURE_REVOKED_CLAIMS),
      ...(typeof body.expectedCampaignScope === "string"
        ? { expectedCampaignScope: body.expectedCampaignScope }
        : {}),
    });
    return NextResponse.json({ success: true, ...result }, { status: 200 });
  } catch (error) {
    if (isSelectiveDisclosureError(error)) {
      return errorResponse(error.message, 400, error.code);
    }
    console.error("Selective-disclosure claim verification failed", error);
    return errorResponse("Failed to verify selective-disclosure claim", 500);
  }
}
