/**
 * GET  /api/issuers          — list all issuer profiles (optionally filtered by status)
 * POST /api/issuers          — register a new issuer profile (admin-only)
 *
 * Issue #352: issuer accreditation and periodic review for environmental claims.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeAdminRequest } from "@/lib/admin-auth";
import {
  getIssuerAccreditationService,
  IssuerAccreditationError,
  ISSUER_CREDENTIAL_SCOPES,
  ISSUER_STATUSES,
  type IssuerStatus,
} from "@/services/issuer-accreditation.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store, max-age=0" } as const;

const RegisterSchema = z.object({
  name: z.string().trim().min(1).max(200),
  credentialScopes: z
    .array(z.enum(ISSUER_CREDENTIAL_SCOPES))
    .min(1, "at least one credentialScope is required"),
  issuerEvidence: z.array(z.string().trim().min(1)).optional(),
  reviewIntervalDays: z.number().int().positive().optional(),
});

function issuerErrorResponse(error: unknown): NextResponse {
  if (error instanceof IssuerAccreditationError) {
    const status =
      error.code === "ISSUER_NOT_FOUND"
        ? 404
        : error.code === "ISSUER_ALREADY_EXISTS"
          ? 409
          : error.code === "INVALID_INPUT"
            ? 400
            : error.code === "WRONG_STATUS"
              ? 409
              : 400;
    return NextResponse.json({ error: error.message, code: error.code }, { status, headers: NO_STORE });
  }
  const message = error instanceof Error ? error.message : "Internal server error";
  return NextResponse.json({ error: message }, { status: 500, headers: NO_STORE });
}

/**
 * GET /api/issuers
 *
 * Returns all issuer profiles. Accepts an optional `?status=` query param to
 * filter to a specific lifecycle status (pending | accredited | suspended | revoked).
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const statusParam = request.nextUrl.searchParams.get("status");

  if (statusParam !== null && !(ISSUER_STATUSES as readonly string[]).includes(statusParam)) {
    return NextResponse.json(
      { error: `status must be one of: ${ISSUER_STATUSES.join(", ")}` },
      { status: 400, headers: NO_STORE },
    );
  }

  const issuers = getIssuerAccreditationService().listIssuers(
    statusParam ? (statusParam as IssuerStatus) : undefined,
  );
  return NextResponse.json({ data: issuers }, { headers: NO_STORE });
}

/**
 * POST /api/issuers
 *
 * Registers a new issuer profile in `pending` state. Requires admin
 * authorization (`Authorization: Bearer $ADMIN_API_KEY`).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const authError = authorizeAdminRequest(request);
  if (authError) return authError;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON" }, { status: 400, headers: NO_STORE });
  }

  const parsed = RegisterSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const profile = getIssuerAccreditationService().registerIssuer(parsed.data);
    return NextResponse.json({ data: profile }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return issuerErrorResponse(error);
  }
}
