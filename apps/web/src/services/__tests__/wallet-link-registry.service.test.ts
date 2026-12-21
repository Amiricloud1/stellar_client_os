/** @vitest-environment node */
import { describe, expect, it, beforeEach } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  WalletLinkRegistryService,
  buildWalletLinkMessage,
} from "@/services/wallet-link-registry.service";

function signChallenge(challenge: { message: string }, kp: Keypair): string {
  return Buffer.from(kp.sign(Buffer.from(challenge.message, "utf8"))).toString("base64");
}

describe("WalletLinkRegistryService", () => {
  let svc: WalletLinkRegistryService;
  let now: number;
  const kpA = Keypair.random();
  const kpB = Keypair.random();
  const attacker = Keypair.random();
  const subjectA = "user-a";
  const subjectB = "user-b";

  beforeEach(() => {
    now = 1_700_000_000_000;
    svc = new WalletLinkRegistryService({ now: () => now, challengeTtlMs: 60_000, maxAttempts: 3 });
  });

  it("issues deterministic challenge message fields and links wallet on valid proof", () => {
    const challenge = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    expect(challenge.action).toBe("link");
    expect(challenge.status).toBe("pending");
    expect(challenge.message).toContain("fundable:wallet-link:v1");
    expect(challenge.message).toContain(`subject:${subjectA}`);
    expect(challenge.message).toContain(`address:${kpA.publicKey()}`);
    expect(challenge.message).toContain(`challenge:${challenge.id}`);
    expect(challenge.message).toContain(`nonce:${challenge.nonce}`);

    const rebuilt = buildWalletLinkMessage({
      domain: "fundable:wallet-link:v1",
      subjectId: subjectA,
      action: "link",
      address: kpA.publicKey(),
      network: "stellar",
      challengeId: challenge.id,
      nonce: challenge.nonce,
      expiresAt: challenge.expiresAt,
    });
    expect(challenge.message).toBe(rebuilt);

    const res = svc.verifyChallenge({
      subjectId: subjectA,
      challengeId: challenge.id,
      signature: signChallenge(challenge, kpA),
    });
    expect(res.challenge.status).toBe("verified");
    expect(res.wallet?.address).toBe(kpA.publicKey());
    expect(res.wallet?.isPrimary).toBe(true);

    const list = svc.listWallets(subjectA);
    expect(list).toHaveLength(1);
    expect(list[0].address).toBe(kpA.publicKey());
  });

  it("rejects invalid signature (takeover attempt) and records audit", () => {
    const challenge = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    expect(() =>
      svc.verifyChallenge({
        subjectId: subjectA,
        challengeId: challenge.id,
        signature: signChallenge(challenge, attacker),
      }),
    ).toThrow(/Invalid wallet ownership proof/);
    expect(svc.listWallets(subjectA)).toHaveLength(0);
    const events = svc.getAuditEvents(subjectA);
    expect(events.some((e) => e.action === "challenge_issued")).toBe(true);
    expect(events.some((e) => e.action === "link_rejected")).toBe(true);
  });

  it("prevents replay of a verified challenge", () => {
    const challenge = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    const sig = signChallenge(challenge, kpA);
    svc.verifyChallenge({ subjectId: subjectA, challengeId: challenge.id, signature: sig });
    expect(() =>
      svc.verifyChallenge({ subjectId: subjectA, challengeId: challenge.id, signature: sig }),
    ).toThrow(/already been used/);
  });

  it("rejects expired challenges (boundary)", () => {
    const challenge = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    now += 60_001;
    expect(() =>
      svc.verifyChallenge({ subjectId: subjectA, challengeId: challenge.id, signature: signChallenge(challenge, kpA) }),
    ).toThrow(/expired/);
  });

  it("enforces max attempts then fails terminally", () => {
    const challenge = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    for (let i = 0; i < 2; i++) {
      expect(() =>
        svc.verifyChallenge({ subjectId: subjectA, challengeId: challenge.id, signature: "AAAA" }),
      ).toThrow(/Invalid wallet ownership proof/);
    }
    expect(() =>
      svc.verifyChallenge({ subjectId: subjectA, challengeId: challenge.id, signature: "AAAA" }),
    ).toThrow(/Invalid wallet ownership proof|attempt limit/);
    // even a valid signature after terminal failure is rejected
    expect(() =>
      svc.verifyChallenge({ subjectId: subjectA, challengeId: challenge.id, signature: signChallenge(challenge, kpA) }),
    ).toThrow();
  });

  it("blocks duplicate link across subjects (takeover/duplicate claim)", () => {
    const c1 = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    svc.verifyChallenge({ subjectId: subjectA, challengeId: c1.id, signature: signChallenge(c1, kpA) });

    expect(() =>
      svc.issueChallenge({ subjectId: subjectB, address: kpA.publicKey(), action: "link" }),
    ).toThrow(/already linked/);
  });

  it("supports wallet rotation with canonical primary policy and unlink audit", () => {
    const c1 = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    svc.verifyChallenge({ subjectId: subjectA, challengeId: c1.id, signature: signChallenge(c1, kpA) });
    const c2 = svc.issueChallenge({ subjectId: subjectA, address: kpB.publicKey(), action: "link" });
    svc.verifyChallenge({ subjectId: subjectA, challengeId: c2.id, signature: signChallenge(c2, kpB) });

    let list = svc.listWallets(subjectA);
    expect(list.map((w) => [w.address, w.isPrimary])).toEqual([
      [kpA.publicKey(), true],
      [kpB.publicKey(), false],
    ]);

    // cannot unlink primary while others linked
    expect(() => svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "unlink" })).toThrow(
      /Primary wallet cannot be unlinked/,
    );

    const promote = svc.issueChallenge({ subjectId: subjectA, address: kpB.publicKey(), action: "set_primary" });
    svc.verifyChallenge({ subjectId: subjectA, challengeId: promote.id, signature: signChallenge(promote, kpB) });

    const unlink = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "unlink" });
    svc.verifyChallenge({ subjectId: subjectA, challengeId: unlink.id, signature: signChallenge(unlink, kpA) });

    list = svc.listWallets(subjectA);
    expect(list).toHaveLength(1);
    expect(list[0].address).toBe(kpB.publicKey());
    expect(list[0].isPrimary).toBe(true);

    const audit = svc.getAuditEvents(subjectA);
    expect(audit.some((e) => e.action === "primary_changed" && e.address === kpB.publicKey())).toBe(true);
    expect(audit.some((e) => e.action === "unlinked" && e.address === kpA.publicKey())).toBe(true);
  });

  it("scopes listing/audit disclosure by subject (no cross-account leakage)", () => {
    const c1 = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    svc.verifyChallenge({ subjectId: subjectA, challengeId: c1.id, signature: signChallenge(c1, kpA) });
    const c2 = svc.issueChallenge({ subjectId: subjectB, address: kpB.publicKey(), action: "link" });
    svc.verifyChallenge({ subjectId: subjectB, challengeId: c2.id, signature: signChallenge(c2, kpB) });

    expect(svc.listWallets(subjectA).map((w) => w.address)).toEqual([kpA.publicKey()]);
    expect(svc.listWallets(subjectB).map((w) => w.address)).toEqual([kpB.publicKey()]);
    expect(svc.getAuditEvents(subjectA).every((e) => e.subjectId === subjectA)).toBe(true);
    expect(svc.getAuditEvents(subjectA).some((e) => e.address === kpB.publicKey())).toBe(false);
  });

  it("rejects malformed address input", () => {
    expect(() => svc.issueChallenge({ subjectId: subjectA, address: "not-a-key", action: "link" })).toThrow(
      /valid Stellar public key/,
    );
  });

  it("rejects challenge verification for wrong subject", () => {
    const challenge = svc.issueChallenge({ subjectId: subjectA, address: kpA.publicKey(), action: "link" });
    expect(() =>
      svc.verifyChallenge({
        subjectId: subjectB,
        challengeId: challenge.id,
        signature: signChallenge(challenge, kpA),
      }),
    ).toThrow(/does not belong to subject/);
  });
});
