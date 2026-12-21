import { describe, expect, it } from "vitest";
import { createMemoryStorage } from "../storage";
import {
  WALLET_HANDOFF_SCHEMA_VERSION,
  cancelWalletHandoff,
  clearWalletHandoffs,
  createWalletHandoff,
  createWalletHandoffStore,
  getWalletHandoff,
  listWalletHandoffs,
  resumeWalletHandoff,
} from "../walletHandoff";

const baseInput = {
  handoffId: "handoff-1",
  account: "GACCOUNT123",
  network: "testnet",
  operation: "signTransaction",
  callbackUrl: "fundable://wallet-callback?flow=1",
  originScreen: "donation-confirm",
  context: { campaignId: "camp-1" },
};

describe("walletHandoff", () => {
  it("persists and resumes across simulated restart", async () => {
    const storage = createMemoryStorage();
    const clock = () => 1000;
    const storeA = createWalletHandoffStore(storage, { clock, defaultTtlMs: 5000 });
    const created = await createWalletHandoff(storeA, baseInput);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.deduped).toBe(false);
    expect(created.record.status).toBe("pending");

    const storeB = createWalletHandoffStore(storage, { clock: () => 2000 });
    const resumed = await resumeWalletHandoff(storeB, "handoff-1", {
      account: "GACCOUNT123",
      network: "testnet",
      operation: "signTransaction",
    });

    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.duplicate).toBe(false);
    expect(resumed.record.status).toBe("resumed");
    expect(resumed.record.context).toEqual({ campaignId: "camp-1" });

    const loaded = await getWalletHandoff(storeB, "handoff-1");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.record.status).toBe("resumed");
  });

  it("handles duplicate callback idempotently", async () => {
    const storage = createMemoryStorage();
    const store = createWalletHandoffStore(storage, { clock: () => 1000, defaultTtlMs: 5000 });
    await createWalletHandoff(store, baseInput);

    const first = await resumeWalletHandoff(store, "handoff-1", {
      account: "GACCOUNT123",
      network: "testnet",
      operation: "signTransaction",
    });
    const second = await resumeWalletHandoff(store, "handoff-1", {
      account: "GACCOUNT123",
      network: "testnet",
      operation: "signTransaction",
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.duplicate).toBe(false);
      expect(second.duplicate).toBe(true);
      expect(second.record.status).toBe("resumed");
      expect(second.record.createdAt).toBe(first.record.createdAt);
    }
  });

  it("supports callback loss by resuming pending record from storage", async () => {
    const storage = createMemoryStorage();
    const storeA = createWalletHandoffStore(storage, { clock: () => 1000, defaultTtlMs: 5000 });
    await createWalletHandoff(storeA, baseInput);
    const storeB = createWalletHandoffStore(storage, { clock: () => 4000, defaultTtlMs: 5000 });
    const pending = await getWalletHandoff(storeB, "handoff-1");
    expect(pending.ok).toBe(true);
    if (pending.ok) expect(pending.record.status).toBe("pending");

    const resumed = await resumeWalletHandoff(storeB, "handoff-1", {
      account: "GACCOUNT123",
      network: "testnet",
      operation: "signTransaction",
    });
    expect(resumed.ok).toBe(true);
  });

  it("rejects changed wallet account/network/operation without resuming", async () => {
    const storage = createMemoryStorage();
    const store = createWalletHandoffStore(storage, { clock: () => 1000, defaultTtlMs: 5000 });
    await createWalletHandoff(store, baseInput);

    const account = await resumeWalletHandoff(store, "handoff-1", {
      account: "GOTHER",
      network: "testnet",
      operation: "signTransaction",
    });
    expect(account.ok).toBe(false);
    if (!account.ok) expect(account.error).toBe("account-mismatch");

    const network = await resumeWalletHandoff(store, "handoff-1", {
      account: "GACCOUNT123",
      network: "public",
      operation: "signTransaction",
    });
    expect(network.ok).toBe(false);
    if (!network.ok) expect(network.error).toBe("network-mismatch");

    const operation = await resumeWalletHandoff(store, "handoff-1", {
      account: "GACCOUNT123",
      network: "testnet",
      operation: "signAuthEntry",
    });
    expect(operation.ok).toBe(false);
    if (!operation.ok) expect(operation.error).toBe("operation-mismatch");

    const loaded = await getWalletHandoff(store, "handoff-1");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.record.status).toBe("pending");
  });

  it("handles cancellation and refuses resume", async () => {
    const storage = createMemoryStorage();
    const store = createWalletHandoffStore(storage, { clock: () => 1000, defaultTtlMs: 5000 });
    await createWalletHandoff(store, baseInput);

    const cancelled = await cancelWalletHandoff(store, "handoff-1");
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) expect(cancelled.record.status).toBe("cancelled");

    const resumed = await resumeWalletHandoff(store, "handoff-1", {
      account: "GACCOUNT123",
      network: "testnet",
      operation: "signTransaction",
    });
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) expect(resumed.error).toBe("cancelled");
  });

  it("marks expired handoffs and rejects resume", async () => {
    const storage = createMemoryStorage();
    let t = 1000;
    const store = createWalletHandoffStore(storage, { clock: () => t, defaultTtlMs: 100 });
    await createWalletHandoff(store, { ...baseInput, handoffId: "exp-1" });
    t = 2000;
    const resumed = await resumeWalletHandoff(store, "exp-1", {
      account: "GACCOUNT123",
      network: "testnet",
      operation: "signTransaction",
    });
    expect(resumed.ok).toBe(false);
    if (!resumed.ok) {
      expect(resumed.error).toBe("expired");
      expect(resumed.record?.status).toBe("expired");
    }
  });

  it("rejects corrupted and unsupported version records", async () => {
    const storage = createMemoryStorage();
    await storage.setItem(
      "fundable.offline.walletHandoff.records",
      JSON.stringify({ version: 1, records: [{ bad: true }] }),
    );
    const store = createWalletHandoffStore(storage);
    const corrupt = await getWalletHandoff(store, "handoff-1");
    expect(corrupt.ok).toBe(false);
    if (!corrupt.ok) expect(corrupt.error).toBe("corrupt");

    const storage2 = createMemoryStorage();
    await storage2.setItem(
      "fundable.offline.walletHandoff.records",
      JSON.stringify({
        version: 1,
        records: [
          {
            handoffId: "h1",
            schemaVersion: 99,
            account: "GACCOUNT123",
            network: "testnet",
            operation: "signTransaction",
            createdAt: 1,
            expiresAt: 2,
            status: "pending",
          },
        ],
      }),
    );
    const store2 = createWalletHandoffStore(storage2);
    const unsupported = await getWalletHandoff(store2, "h1");
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.error).toBe("unsupported-version");
  });

  it("validates fields and enforces bounded max records", async () => {
    const storage = createMemoryStorage();
    const store = createWalletHandoffStore(storage, { clock: () => 1000, maxRecords: 2, defaultTtlMs: 5000 });

    const badAccount = await createWalletHandoff(store, { ...baseInput, account: " " });
    expect(badAccount.ok).toBe(false);
    if (!badAccount.ok) expect(badAccount.error).toBe("invalid-account");

    const badUrl = await createWalletHandoff(store, { ...baseInput, callbackUrl: "javascript:alert(1)" });
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) expect(badUrl.error).toBe("invalid-callback");

    await createWalletHandoff(store, { ...baseInput, handoffId: "h1", createdAt: 1, expiresAt: 9999 });
    await createWalletHandoff(store, { ...baseInput, handoffId: "h2", createdAt: 2, expiresAt: 9999 });
    await createWalletHandoff(store, { ...baseInput, handoffId: "h3", createdAt: 3, expiresAt: 9999 });

    const listed = await listWalletHandoffs(store);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.records.map((r) => r.handoffId)).toEqual(["h3", "h2"]);
      expect(listed.records).toHaveLength(2);
    }
  });

  it("create is idempotent for same id and same payload", async () => {
    const store = createWalletHandoffStore(createMemoryStorage(), { clock: () => 1000, defaultTtlMs: 5000 });
    const a = await createWalletHandoff(store, baseInput);
    const b = await createWalletHandoff(store, baseInput);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(b.deduped).toBe(true);
      expect(b.record.createdAt).toBe(a.record.createdAt);
    }
  });

  it("clear removes stored handoffs", async () => {
    const storage = createMemoryStorage();
    const store = createWalletHandoffStore(storage, { clock: () => 1000, defaultTtlMs: 5000 });
    await createWalletHandoff(store, baseInput);
    await clearWalletHandoffs(store);
    const loaded = await getWalletHandoff(store, "handoff-1");
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toBe("missing");
  });

  it("does not store secret-shaped context values beyond bounded strings", async () => {
    const storage = createMemoryStorage();
    const store = createWalletHandoffStore(storage, { clock: () => 1000, defaultTtlMs: 5000 });
    const result = await createWalletHandoff(store, {
      ...baseInput,
      context: { ok: "yes", bad: "line\nbreak" },
    });
    expect(result.ok).toBe(false);
  });

  it("has stable versioned schema constant", () => {
    expect(WALLET_HANDOFF_SCHEMA_VERSION).toBe(1);
  });
});
