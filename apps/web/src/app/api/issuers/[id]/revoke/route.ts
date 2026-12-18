/**
 * POST /api/issuers/[id]/revoke
 *
 * Permanently revokes an issuer from any non-revoked state. Historical claims
 * retain their issuer attribution; only new claims are blocked. Admin-only.
 *
 * Body: { adminNote?: string }
 *
 * Issue #352: issuer accreditation and periodic review for environmental claims.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeAdminRequest } from "@/lib/admin-auth";
import {
  getIssuerAccreditationService,
  IssuerAccreditationError,
} from "@/services/issuer-accreditation.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store, max-age=0" } as const;

const NoteSchema = z.object({ adminNote: z.string().trim().optional() });

function issuerErrorResponse(error: unknown): NextResponse {
  if (error instanceof IssuerAccreditationError) {
    const status =
      error.code === "ISSUER_NOT_FOUND" ? 404
      : error.code === "WRONG_STATUS" ? 409
      : 400;
    return NextResponse.json({ error: error.message, code: error.code }, { status, headers: NO_STORE });
  }
  const message = error instanceof Error ? error.message : "Internal server error";
  return NextResponse.json({ error: message }, { status: 500, headers: NO_STORE });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const authError = authorizeAdminRequest(request);
  if (authError) return authError;

  const { id } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = NoteSchema.safeParse(body);
  const adminNote = parsed.success ? parsed.data.adminNote : undefined;

  try {
    const profile = getIssuerAccreditationService().revokeIssuer(id, adminNote);
    return NextResponse.json({ data: profile }, { headers: NO_STORE });
  } catch (error) {
    return issuerErrorResponse(error);
  }
}
