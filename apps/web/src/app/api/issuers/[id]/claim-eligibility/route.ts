/**
 * GET /api/issuers/[id]/claim-eligibility
 *
 * Public read-only endpoint. Returns whether the issuer is currently eligible
 * to sign a new verified environmental claim.
 *
 * Response body:
 *   { eligible: true }                             — issuer may sign new claims
 *   { eligible: false, code: string, reason: string } — issuer is blocked
 *
 * An optional `?scope=` query param narrows the check to a specific credential
 * scope (carbon_offset | biodiversity | reforestation | soil_carbon | blue_carbon).
 *
 * Returns 404 when the issuer id is not found.
 *
 * Issue #352: issuer accreditation and periodic review for environmental claims.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  getIssuerAccreditationService,
  IssuerAccreditationError,
  ISSUER_CREDENTIAL_SCOPES,
  type IssuerCredentialScope,
} from "@/services/issuer-accreditation.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store, max-age=0" } as const;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;

  const scopeParam = request.nextUrl.searchParams.get("scope");
  if (scopeParam !== null && !(ISSUER_CREDENTIAL_SCOPES as readonly string[]).includes(scopeParam)) {
    return NextResponse.json(
      { error: `scope must be one of: ${ISSUER_CREDENTIAL_SCOPES.join(", ")}` },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    getIssuerAccreditationService().assertClaimEligible(
      id,
      scopeParam ? (scopeParam as IssuerCredentialScope) : undefined,
    );
    return NextResponse.json({ data: { eligible: true } }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof IssuerAccreditationError) {
      if (error.code === "ISSUER_NOT_FOUND") {
        return NextResponse.json({ error: error.message }, { status: 404, headers: NO_STORE });
      }
      return NextResponse.json(
        { data: { eligible: false, code: error.code, reason: error.message } },
        { headers: NO_STORE },
      );
    }
    const message = error instanceof Error ? error.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500, headers: NO_STORE });
  }
}
