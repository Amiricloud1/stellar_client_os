import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getWalletLinkRegistry,
  isWalletLinkRegistryError,
} from "@/services/wallet-link-registry.service";

export const runtime = "nodejs";

const VerifyChallengeSchema = z.object({
  challengeId: z.string().trim().min(1).max(128),
  signature: z.string().trim().min(1).max(2048),
  publicKey: z.string().trim().min(1).max(128).optional(),
});

function getSubject(request: NextRequest): string | null {
  return request.headers.get("x-subject-id")?.trim() || null;
}

export async function POST(request: NextRequest) {
  const subjectId = getSubject(request);
  if (!subjectId) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  const parsed = VerifyChallengeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid verification request", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  try {
    const result = getWalletLinkRegistry().verifyChallenge({
      subjectId,
      challengeId: parsed.data.challengeId,
      signature: parsed.data.signature,
      publicKey: parsed.data.publicKey,
    });
    return NextResponse.json({ data: result });
  } catch (error) {
    if (isWalletLinkRegistryError(error)) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
    return NextResponse.json({ error: "Failed to verify wallet challenge" }, { status: 500 });
  }
}
