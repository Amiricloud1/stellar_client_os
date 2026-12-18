/**
 * GET /api/issuers/[id] — fetch a single issuer profile by id.
 *
 * Issue #352: issuer accreditation and periodic review for environmental claims.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  getIssuerAccreditationService,
  IssuerAccreditationError,
} from "@/services/issuer-accreditation.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store, max-age=0" } as const;

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  try {
    const profile = getIssuerAccreditationService().getIssuer(id);
    return NextResponse.json({ data: profile }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof IssuerAccreditationError && error.code === "ISSUER_NOT_FOUND") {
      return NextResponse.json({ error: error.message }, { status: 404, headers: NO_STORE });
    }
    const message = error instanceof Error ? error.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500, headers: NO_STORE });
  }
}
