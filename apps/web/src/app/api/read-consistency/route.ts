import { NextResponse } from "next/server";
import {
  READ_CONSISTENCY_HEADERS,
  listReadConsistencyContracts,
  listReadEndpointRoutes,
} from "@/lib/read-consistency";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store, max-age=0" };

/**
 * GET /api/read-consistency — Declared read consistency contracts and the
 * endpoint routing table (issue #382).
 *
 * Exposes the public read policy only: consistency classes, replica
 * eligibility, lag bounds, settlement confirmation rules, response header
 * names, and the endpoint-to-class mapping. No replica topology, hostnames,
 * credentials, or live lag data are returned.
 */
export async function GET() {
  return NextResponse.json(
    {
      classes: listReadConsistencyContracts(),
      endpoints: listReadEndpointRoutes(),
      headers: READ_CONSISTENCY_HEADERS,
    },
    { headers: NO_STORE_HEADERS },
  );
}
