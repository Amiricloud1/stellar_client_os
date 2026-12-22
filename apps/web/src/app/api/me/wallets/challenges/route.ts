import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getWalletLinkRegistry,
  isWalletLinkRegistryError,
} from "@/services/wallet-link-registry.service";

export const runtime = "nodejs";

const IssueChallengeSchema = z.object({
  action: z.enum(["link", "unlink", "set_primary"]),
  address: z.string().trim().min(1).max(128),
  network: z.string().trim().min(1).max(64).optional(),
});

function getSubject(request: NextRequest): string | null {
  return request.headers.get("x-subject-id")?.trim() || null;
}

export async function POST(request: NextRequest) {
  const subjectId = getSubject(request);
  if (!subjectId) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  const parsed = IssueChallengeSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid challenge request", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  try {
    const challenge = getWalletLinkRegistry().issueChallenge({
      subjectId,
      action: parsed.data.action,
      address: parsed.data.address,
      network: parsed.data.network,
    });
    return NextResponse.json({ data: { challenge } }, { status: 201 });
  } catch (error) {
    if (isWalletLinkRegistryError(error)) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
    return NextResponse.json({ error: "Failed to issue wallet challenge" }, { status: 500 });
  }
}
