import { describe, expect, it, vi } from "vitest";
import {
  applyFieldWorkResolution,
  buildFieldWorkConflictPreview,
  computeFieldWorkIdempotencyKey,
  FieldWorkSyncEngine,
  type FieldWorkConflictPreview,
  type FieldWorkRecord,
  type FieldWorkRemote,
} from "../fieldWorkSync";
import { createMemoryStorage } from "../storage";

type Fields = { notes?: string; status?: string; count?: number };

function record(
  id: string,
  revision: number,
  fields: Fields,
  baseVersion = Math.max(0, revision - 1),
  updatedBy = "field-a",
): FieldWorkRecord<Fields> {
  return {
    id,
    revision,
    baseVersion,
    updatedAt: 1000 + revision,
    updatedBy,
    fields,
  };
}

function conflictOf(
  outcomes: readonly { type: string; preview?: FieldWorkConflictPreview<Fields> }[],
): FieldWorkConflictPreview<Fields> | undefined {
  for (const outcome of outcomes) {
    if (outcome.type === "conflict") return outcome.preview;
  }
  return undefined;
}

describe("field work sync", () => {
  it("derives stable idempotency keys from record identity, revision, author and fields", () => {
    const local = record("r1", 2, { notes: "inspection", count: 4 }, 1, "field-a");
    const same = { ...local, fields: { count: 4, notes: "inspection" } };
    const changedFields = { ...local, fields: { ...local.fields, notes: "updated" } };
    const changedAuthor = { ...local, updatedBy: "field-b" };

    expect(computeFieldWorkIdempotencyKey(local)).toBe(computeFieldWorkIdempotencyKey(same));
    expect(computeFieldWorkIdempotencyKey(local)).not.toBe(
      computeFieldWorkIdempotencyKey(changedFields),
    );
    expect(computeFieldWorkIdempotencyKey(local)).not.toBe(
      computeFieldWorkIdempotencyKey(changedAuthor),
    );
  });

  it("requires review for concurrent field edits before overwriting", async () => {
    const base = record("r1", 1, { notes: "base", status: "open" }, 0, "server");
    const local = record("r1", 2, { notes: "local", status: "open" }, 1, "field-a");
    const remote = record("r1", 2, { notes: "remote", status: "blocked" }, 1, "field-b");
    const preview = buildFieldWorkConflictPreview(local, remote, { base, now: 5000 });

    expect(preview.requiresReview).toBe(true);
    expect(preview.conflicts.map((conflict) => conflict.field)).toEqual(["notes"]);
    expect(() => applyFieldWorkResolution(preview, {})).toThrow(/requires review/);

    const storage = createMemoryStorage();
    const engine = new FieldWorkSyncEngine<Fields>(storage, { clock: () => 5000 });
    await engine.enqueue(local, { base });
    const apply = vi.fn(
      async (_record: FieldWorkRecord<Fields>, _idempotencyKey: string) => undefined,
    );
    const remoteApi: FieldWorkRemote<Fields> = { records: { r1: remote }, apply };

    const blocked = await engine.sync(["r1"], remoteApi);
    expect(blocked.summary.conflicts).toBe(1);
    expect(apply).not.toHaveBeenCalled();
    expect(await engine.pendingIds()).toEqual(["r1"]);

    const storedPreview = conflictOf(blocked.outcomes);
    expect(storedPreview).toBeDefined();
    if (!storedPreview) return;
    const reviewed = await engine.review(storedPreview, { notes: "local" }, {
      updatedAt: 6000,
      updatedBy: "reviewer",
    });
    expect(reviewed.fields.notes).toBe("local");
    expect(reviewed.fields.status).toBe("blocked");

    const applied = await engine.sync(["r1"], remoteApi);
    expect(applied.summary.applied).toBe(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]?.[0].fields.notes).toBe("local");
  });

  it("detects duplicate sync without applying twice", async () => {
    const base = record("r1", 1, { notes: "base", count: 1 }, 0, "server");
    const local = record("r1", 2, { notes: "local", count: 2 }, 1, "field-a");
    const storage = createMemoryStorage();
    const engine = new FieldWorkSyncEngine<Fields>(storage, { clock: () => 5000 });
    await engine.enqueue(local, { base });
    const apply = vi.fn(async () => undefined);
    const remote: FieldWorkRemote<Fields> = { records: { r1: base }, apply };

    const first = await engine.sync(["r1"], remote);
    const second = await engine.sync(["r1"], remote);

    expect(first.summary.applied).toBe(1);
    expect(second.summary.duplicates).toBe(1);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("treats remote deletion and apply 404 as deleted outcomes", async () => {
    const base = record("r4", 1, { notes: "base" }, 0, "server");
    const local = record("r4", 2, { notes: "local" }, 1, "field-a");
    const deletedStorage = createMemoryStorage();
    const deletedEngine = new FieldWorkSyncEngine<Fields>(deletedStorage, { clock: () => 5000 });
    await deletedEngine.enqueue(local, { base });
    await deletedEngine.recordRemoteDelete("r4", { revision: 3, updatedAt: 4000 });
    const applyDeleted = vi.fn(async () => undefined);

    const deleted = await deletedEngine.sync(["r4"], { apply: applyDeleted });
    expect(deleted.summary.deleted).toBe(1);
    expect(applyDeleted).not.toHaveBeenCalled();
    expect(await deletedEngine.pendingIds()).toEqual([]);

    const notFoundStorage = createMemoryStorage();
    const notFoundEngine = new FieldWorkSyncEngine<Fields>(notFoundStorage, { clock: () => 5000 });
    await notFoundEngine.enqueue(local, { base });
    const applyNotFound = vi.fn(async () => {
      throw Object.assign(new Error("gone"), { status: 404 });
    });

    const notFound = await notFoundEngine.sync(["r4"], {
      records: { r4: base },
      apply: applyNotFound,
    });
    expect(notFound.summary.deleted).toBe(1);
    expect(await notFoundEngine.pendingIds()).toEqual([]);
  });

  it("requires review for changed permissions and keeps pending on permission denial", async () => {
    const base = record("r5", 1, { notes: "base" }, 0, "server");
    const local = record("r5", 2, { notes: "local" }, 1, "field-a");

    const changedStorage = createMemoryStorage();
    const changedEngine = new FieldWorkSyncEngine<Fields>(changedStorage, { clock: () => 5000 });
    await changedEngine.enqueue(local, { base });
    const applyChanged = vi.fn(async () => undefined);
    const changed = await changedEngine.sync(["r5"], {
      records: { r5: base },
      apply: applyChanged,
      permissionChanges: { r5: true },
    });
    const changedPreview = conflictOf(changed.outcomes);
    expect(changed.summary.conflicts).toBe(1);
    expect(changedPreview?.conflicts.map((conflict) => conflict.field)).toContain("permissions");
    expect(applyChanged).not.toHaveBeenCalled();

    const deniedStorage = createMemoryStorage();
    const deniedEngine = new FieldWorkSyncEngine<Fields>(deniedStorage, { clock: () => 5000 });
    await deniedEngine.enqueue(local, { base });
    const applyDenied = vi.fn(async () => {
      throw Object.assign(new Error("forbidden"), { status: 403 });
    });
    const denied = await deniedEngine.sync(["r5"], {
      records: { r5: base },
      apply: applyDenied,
    });
    expect(denied.summary.permissionDenied).toBe(1);
    expect(await deniedEngine.pendingIds()).toEqual(["r5"]);
  });

  it("recovers remaining records after a partial sync across restart", async () => {
    const storage = createMemoryStorage();
    const engine = new FieldWorkSyncEngine<Fields>(storage, { clock: () => 5000 });
    const baseA = record("a", 1, { notes: "base-a" }, 0, "server");
    const baseB = record("b", 1, { notes: "base-b" }, 0, "server");
    await engine.enqueue(record("a", 2, { notes: "local-a" }, 1), { base: baseA });
    await engine.enqueue(record("b", 2, { notes: "local-b" }, 1), { base: baseB });
    const remoteRecords = { a: baseA, b: baseB };
    const failA = vi.fn(async (next: FieldWorkRecord<Fields>) => {
      if (next.id === "a") throw new Error("temporarily offline");
    });

    const first = await engine.sync(["a", "b"], { records: remoteRecords, apply: failA });
    expect(first.summary.skipped).toBe(1);
    expect(first.summary.applied).toBe(1);
    expect(first.remainingPendingIds).toEqual(["a"]);

    const restarted = new FieldWorkSyncEngine<Fields>(storage, { clock: () => 7000 });
    const recoverA = vi.fn(async () => undefined);
    const second = await restarted.sync(["a", "b"], {
      records: remoteRecords,
      apply: recoverA,
    });
    expect(second.summary.applied).toBe(1);
    expect(second.summary.duplicates).toBe(1);
    expect(second.remainingPendingIds).toEqual([]);
    expect(recoverA).toHaveBeenCalledTimes(1);
  });

  it("handles empty field sets and bounds the seen-key history", async () => {
    const storage = createMemoryStorage();
    const engine = new FieldWorkSyncEngine<Fields>(storage, {
      clock: () => 5000,
      maxSeenKeys: 1,
    });
    const apply = vi.fn(async () => undefined);
    const emptyBase = record("r1", 1, {}, 0, "server");
    await engine.enqueue(record("r1", 2, {}, 1), { base: emptyBase });
    const empty = await engine.sync(["r1"], { records: { r1: emptyBase }, apply });
    expect(empty.summary.applied).toBe(1);

    const base = record("r2", 1, { notes: "base" }, 0, "server");
    await engine.enqueue(record("r2", 2, { notes: "local" }, 1), { base });
    const second = await engine.sync(["r2"], { records: { r2: base }, apply });

    expect(second.summary.applied).toBe(1);
    expect((await engine.seenKeys()).length).toBeLessThanOrEqual(1);
  });
});
