import { NextRequest, NextResponse } from "next/server";
import {
  getSessionRegistry,
  isSessionRegistryError,
} from "@/services/session-registry.service";

export const runtime = "nodejs";

function getSubject(request: NextRequest): string | null {
  return request.headers.get("x-subject-id")?.trim() || null;
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const subjectId = getSubject(request);
  if (!subjectId) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  const { id } = await params;
  try {
    const revoked = getSessionRegistry().revokeSession(id, subjectId);
    return NextResponse.json({ data: { id: revoked.id, status: revoked.status, revokedAt: revoked.revokedAt } });
  } catch (error) {
    if (isSessionRegistryError(error)) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
    return NextResponse.json({ error: "Failed to revoke session" }, { status: 500 });
  }
}
