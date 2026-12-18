// @vitest-environment node
import { describe, expect, it } from "vitest";
import { SessionRegistryService } from "../session-registry.service";

describe("SessionRegistryService", () => {
  it("lists session metadata and marks current session", () => {
    let now = 1000;
    const svc = new SessionRegistryService({ now: () => now, defaultTtlMs: 5000 });
    const a = svc.createSession({ subjectId: "u1", deviceId: "device-raw-1", deviceLabel: "iPhone", walletAddress: "GABC", network: "testnet" });
    now = 2000;
    const b = svc.createSession({ subjectId: "u1", deviceId: "device-raw-2", deviceLabel: "Laptop", walletAddress: "GDEF" });

    const list = svc.listSessions("u1", b.session.id);
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe(b.session.id);
    expect(list[0].isCurrent).toBe(true);
    expect(list[1].isCurrent).toBe(false);
    expect(list[0].deviceIdHash).not.toContain("device-raw");
    expect(list[0]).not.toHaveProperty("sessionToken");
    expect(list[0]).not.toHaveProperty("secret");
    expect(list[0]).not.toHaveProperty("privateKey");
  });

  it("revokes a session and blocks stale access", () => {
    const svc = new SessionRegistryService({ now: () => 1000, defaultTtlMs: 5000 });
    const { session } = svc.createSession({ subjectId: "u1", deviceId: "dev1" });
    expect(svc.assertActiveSession(session.id, "u1").status).toBe("active");

    svc.revokeSession(session.id, "u1");
    expect(() => svc.assertActiveSession(session.id, "u1")).toThrow(/revoked/);
    const listed = svc.listSessions("u1");
    expect(listed[0].status).toBe("revoked");
  });

  it("propagates revocation for all other sessions", () => {
    const svc = new SessionRegistryService({ now: () => 1000, defaultTtlMs: 5000 });
    const a = svc.createSession({ subjectId: "u1", deviceId: "dev1" });
    const b = svc.createSession({ subjectId: "u1", deviceId: "dev2" });
    const c = svc.createSession({ subjectId: "u1", deviceId: "dev3" });

    const count = svc.revokeAllOtherSessions("u1", b.session.id);
    expect(count).toBe(2);
    expect(svc.getSession(a.session.id)?.status).toBe("revoked");
    expect(svc.getSession(c.session.id)?.status).toBe("revoked");
    expect(svc.getSession(b.session.id)?.status).toBe("active");
  });

  it("expires stale sessions and enforces privacy-safe retention", () => {
    let now = 1000;
    const svc = new SessionRegistryService({ now: () => now, defaultTtlMs: 100, retentionMs: 50 });
    const { session } = svc.createSession({ subjectId: "u1", deviceId: "dev1" });
    now = 1200; // expired
    expect(() => svc.assertActiveSession(session.id, "u1")).toThrow(/expired/);
    // still visible briefly? retention cutoff is now-retention=1150; expiredAt 1100 < 1150 so prune removes
    const after = svc.listSessions("u1");
    expect(after.find((s) => s.id === session.id)).toBeUndefined();
  });

  it("never stores raw device identifiers or secrets", () => {
    const svc = new SessionRegistryService({ now: () => 1000 });
    const { session, sessionToken } = svc.createSession({
      subjectId: "u1",
      deviceId: "raw-device-secret",
      deviceLabel: "My Phone\u0000",
      walletAddress: "SBADSECRETSEEDSHOULDNOTBESTOREDXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    });
    expect(session.deviceIdHash).not.toContain("raw-device-secret");
    expect(session.deviceLabel).toBe("My Phone");
    // secret-seed-like value must not be stored as walletAddress
    expect(session.walletAddress).toBeUndefined();
    expect(sessionToken).toContain(session.id);
    const serialized = JSON.stringify(svc.listSessions("u1"));
    expect(serialized).not.toContain("raw-device-secret");
    expect(serialized).not.toContain("SBADSECRET");
    expect(serialized).not.toContain("privateKey");
  });

  it("rejects cross-subject revocation", () => {
    const svc = new SessionRegistryService({ now: () => 1000 });
    const { session } = svc.createSession({ subjectId: "u1", deviceId: "dev1" });
    expect(() => svc.revokeSession(session.id, "u2")).toThrow(/does not belong/);
  });
});
