/** @vitest-environment node */
import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { Keypair } from "@stellar/stellar-sdk";
import { GET as listWallets } from "./route";
import { POST as issueChallenge } from "./challenges/route";
import { POST as verifyChallenge } from "./challenges/verify/route";
import { setWalletLinkRegistry, WalletLinkRegistryService } from "@/services/wallet-link-registry.service";

function sign(message: string, kp: Keypair): string {
  return Buffer.from(kp.sign(Buffer.from(message, "utf8"))).toString("base64");
}

describe("wallet link API routes", () => {
  const subject = "user-a";
  const kp = Keypair.random();
  const other = Keypair.random();

  beforeEach(() => {
    setWalletLinkRegistry(new WalletLinkRegistryService({ now: () => 1_700_000_000_000 }));
  });

  it("requires auth subject header", async () => {
    const res = await listWallets(new NextRequest("http://localhost/api/me/wallets"));
    expect(res.status).toBe(401);
  });

  it("links wallet via challenge + proof and exposes subject-scoped list", async () => {
    const issueRes = await issueChallenge(new NextRequest("http://localhost/api/me/wallets/challenges", {
      method: "POST",
      headers: { "x-subject-id": subject },
      body: JSON.stringify({ action: "link", address: kp.publicKey() }),
    }));
    expect(issueRes.status).toBe(201);
    const issued = await issueRes.json();
    const challenge = issued.data.challenge;

    const verifyRes = await verifyChallenge(new NextRequest("http://localhost/api/me/wallets/challenges/verify", {
      method: "POST",
      headers: { "x-subject-id": subject },
      body: JSON.stringify({ challengeId: challenge.id, signature: sign(challenge.message, kp) }),
    }));
    expect(verifyRes.status).toBe(200);

    const listRes = await listWallets(new NextRequest("http://localhost/api/me/wallets?includeAudit=true", {
      headers: { "x-subject-id": subject },
    }));
    expect(listRes.status).toBe(200);
    const body = await listRes.json();
    expect(body.data.wallets).toHaveLength(1);
    expect(body.data.wallets[0].address).toBe(kp.publicKey());
    expect(body.data.wallets[0].isPrimary).toBe(true);
    expect(body.data.audit.some((e: any) => e.action === "linked")).toBe(true);
    // disclosure boundary: no signature/secret fields
    expect(JSON.stringify(body)).not.toContain("signature");
    expect(JSON.stringify(body)).not.toContain("secretKey");
  });

  it("rejects takeover proof from wrong signer", async () => {
    const issueRes = await issueChallenge(new NextRequest("http://localhost/api/me/wallets/challenges", {
      method: "POST",
      headers: { "x-subject-id": subject },
      body: JSON.stringify({ action: "link", address: kp.publicKey() }),
    }));
    const challenge = (await issueRes.json()).data.challenge;
    const verifyRes = await verifyChallenge(new NextRequest("http://localhost/api/me/wallets/challenges/verify", {
      method: "POST",
      headers: { "x-subject-id": subject },
      body: JSON.stringify({ challengeId: challenge.id, signature: sign(challenge.message, other) }),
    }));
    expect(verifyRes.status).toBe(401);
  });
});
