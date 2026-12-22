import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getWalletLinkRegistry,
  isWalletLinkRegistryError,
} from "@/services/wallet-link-registry.service";

export const runtime = "nodejs";

function getSubject(request: NextRequest): string | null {
  return request.headers.get("x-subject-id")?.trim() || null;
}

const ListQuerySchema = z.object({
  includeAudit: z.enum(["true", "false"]).optional(),
});

export async function GET(request: NextRequest) {
  const subjectId = getSubject(request);
  if (!subjectId) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }
  const { searchParams } = new URL(request.url);
  const parsed = ListQuerySchema.safeParse({
    includeAudit: searchParams.get("includeAudit") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid query", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const registry = getWalletLinkRegistry();
    const wallets = registry.listWallets(subjectId);
    // Disclosure boundary: audit is subject-scoped and contains no secrets/signatures.
    const audit = parsed.data.includeAudit === "true" ? registry.getAuditEvents(subjectId) : undefined;
    return NextResponse.json({ data: { wallets, ...(audit ? { audit } : {}) } });
  } catch (error) {
    if (isWalletLinkRegistryError(error)) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
    return NextResponse.json({ error: "Failed to list wallets" }, { status: 500 });
  }
}
