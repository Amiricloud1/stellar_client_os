import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getSessionRegistry,
  isSessionRegistryError,
} from "@/services/session-registry.service";

export const runtime = "nodejs";

const CreateSessionSchema = z.object({
  subjectId: z.string().trim().min(1).max(256),
  deviceId: z.string().trim().min(1).max(256),
  deviceLabel: z.string().trim().max(64).optional(),
  walletAddress: z.string().trim().max(128).optional(),
  network: z.string().trim().max(64).optional(),
});

function getSubject(request: NextRequest): string | null {
  return request.headers.get("x-subject-id")?.trim() || null;
}

function getSessionId(request: NextRequest): string | undefined {
  return request.headers.get("x-session-id")?.trim() || undefined;
}

export async function GET(request: NextRequest) {
  const subjectId = getSubject(request);
  if (!subjectId) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  const registry = getSessionRegistry();
  const sessions = registry.listSessions(subjectId, getSessionId(request));
  return NextResponse.json({ data: sessions });
}

export async function POST(request: NextRequest) {
  const parsed = CreateSessionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid session request", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  // Auth boundary: caller must prove subject identity via authenticated header.
  const subjectHeader = getSubject(request);
  if (!subjectHeader || subjectHeader !== parsed.data.subjectId) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  try {
    const { session, sessionToken } = getSessionRegistry().createSession(parsed.data);
    // Token is returned once. Registry stores no raw token/secret/private key.
    return NextResponse.json({ data: { session, sessionToken } }, { status: 201 });
  } catch (error) {
    if (isSessionRegistryError(error)) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
    return NextResponse.json({ error: "Failed to create session" }, { status: 500 });
  }
}
