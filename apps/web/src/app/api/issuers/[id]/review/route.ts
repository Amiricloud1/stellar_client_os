/**
 * POST /api/issuers/[id]/review
 *
 * Records a completed periodic review and advances reviewDueAt. Admin-only.
 *
 * Body: { reviewIntervalDays?: number, adminNote?: string }
 *   reviewIntervalDays — override the interval for the *next* review cycle.
 *                        Omit to reuse the issuer's stored interval.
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

const ReviewSchema = z.object({
  reviewIntervalDays: z.number().int().positive().optional(),
  adminNote: z.string().trim().optional(),
});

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
    return NextResponse.json({ error: "Request body must be valid JSON" }, { status: 400, headers: NO_STORE });
  }

  const parsed = ReviewSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const profile = getIssuerAccreditationService().scheduleReview(id, parsed.data);
    return NextResponse.json({ data: profile }, { headers: NO_STORE });
  } catch (error) {
    return issuerErrorResponse(error);
  }
}
