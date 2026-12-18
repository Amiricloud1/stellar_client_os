// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createEventEnvelope } from "@/lib/events/event-envelope";
import { OutboxService } from "../outbox.service";

function makeEnvelope(id: string) {
  return createEventEnvelope({
    eventId: id,
    eventType: "campaign.updated",
    tenantId: "tenant-1",
    network: "testnet",
    occurredAt: "2026-01-01T00:00:00.000Z",
    trace: { traceId: "trace-" + id },
    payload: { campaignId: "camp-1" },
  });
}

describe("OutboxService", () => {
  it("writes domain state and outbox atomically", async () => {
    const outbox = new OutboxService({ now: () => 1000 });
    const state = { value: 0 };

    const result = await outbox.commit(() => {
      state.value = 1;
      return state;
    }, makeEnvelope("evt-1"));

    expect(result.state.value).toBe(1);
    expect(result.outbox.status).toBe("pending");
    expect(outbox.list()).toHaveLength(1);
  });

  it("does not write outbox when domain mutation fails", async () => {
    const outbox = new OutboxService();
    await expect(
      outbox.commit(() => {
        throw new Error("db fail");
      }, makeEnvelope("evt-2")),
    ).rejects.toThrow("db fail");
    expect(outbox.list()).toHaveLength(0);
  });

  it("is idempotent for duplicate commit/event ids", async () => {
    const outbox = new OutboxService({ now: () => 1000 });
    let calls = 0;
    const mutate = () => {
      calls += 1;
      return { ok: true };
    };
    const e = makeEnvelope("evt-dup");
    const first = await outbox.commit(mutate, e);
    const second = await outbox.commit(mutate, e);
    expect(first.outbox.id).toBe(second.outbox.id);
    expect(outbox.list()).toHaveLength(1);
    expect(calls).toBe(2); // mutation itself may be retried by caller; outbox dedupes
  });

  it("dispatches with bounded retry and marks dead on poison events", async () => {
    const sleep = vi.fn(async () => {});
    const outbox = new OutboxService({ maxAttempts: 3, baseDelayMs: 5, sleep, now: () => 1 });
    const { outbox: record } = await outbox.commit(() => ({ ok: true }), makeEnvelope("evt-poison"));
    const handler = vi.fn(async () => {
      throw new Error("boom");
    });

    const result = await outbox.drain(handler);

    expect(handler).toHaveBeenCalledTimes(3);
    expect(result.dead).toBe(1);
    expect(outbox.get(record.id)?.status).toBe("dead");
    expect(outbox.get(record.id)?.lastError).toContain("boom");
  });

  it("handles crash window after commit but before dispatch (replay delivers)", async () => {
    const outbox = new OutboxService({ now: () => 1 });
    const { outbox: record } = await outbox.commit(() => ({ ok: true }), makeEnvelope("evt-crash"));
    // Simulate crash: no dispatch happened. New dispatcher process drains.
    const handler = vi.fn(async () => {});
    const res = await outbox.drain(handler);
    expect(res.delivered).toBe(1);
    expect(outbox.get(record.id)?.status).toBe("delivered");
  });

  it("dedupes duplicate delivery/replay without duplicate side effects", async () => {
    const outbox = new OutboxService({ now: () => 1 });
    const { outbox: record } = await outbox.commit(() => ({ ok: true }), makeEnvelope("evt-replay"));
    const sideEffect = vi.fn();
    const handler = vi.fn(async () => {
      sideEffect();
    });

    await outbox.dispatch(record.id, handler);
    // replay / duplicate dispatch attempt
    await outbox.dispatch(record.id, handler);
    await outbox.drain(handler);

    expect(sideEffect).toHaveBeenCalledTimes(1);
    expect(outbox.get(record.id)?.status).toBe("delivered");
  });

  it("marks delivered by eventId for external consumer ack", async () => {
    const outbox = new OutboxService({ now: () => 1 });
    const { outbox: record } = await outbox.commit(() => ({ ok: true }), makeEnvelope("evt-ack"));
    outbox.markDelivered("evt-ack");
    const handler = vi.fn(async () => {});
    const res = await outbox.dispatch(record.id, handler);
    expect(res.duplicate).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });
});
