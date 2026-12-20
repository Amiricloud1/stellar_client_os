// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  EVENT_SCHEMA_VERSION,
  assertSupportedSchemaVersion,
  createEventEnvelope,
  validateEventEnvelope,
} from "./event-envelope";

const base = {
  eventId: "evt-1",
  eventType: "campaign.milestone_reached",
  occurredAt: "2026-01-01T00:00:00.000Z",
  tenantId: "tenant-a",
  network: "testnet",
  schemaVersion: "v1.0",
  trace: { traceId: "trace-1", spanId: "span-1" },
  payload: { campaignId: "c1" },
};

describe("event envelope", () => {
  it("validates a supported envelope", () => {
    const env = validateEventEnvelope(base);
    expect(env.eventType).toBe("campaign.milestone_reached");
    expect(env.trace.traceId).toBe("trace-1");
  });

  it("rejects unsupported major schema versions explicitly", () => {
    expect(() => validateEventEnvelope({ ...base, schemaVersion: "v2.0" })).toThrow(
      /Unsupported event schema major version 2/,
    );
    expect(() => assertSupportedSchemaVersion("v999.1")).toThrow(/Unsupported/);
  });

  it("rejects malformed envelope fields", () => {
    expect(() => validateEventEnvelope({ ...base, eventId: "" })).toThrow(/eventId/);
    expect(() => validateEventEnvelope({ ...base, trace: {} })).toThrow(/trace.traceId/);
    expect(() => validateEventEnvelope({ ...base, occurredAt: "nope" })).toThrow(/occurredAt/);
  });

  it("creates a versioned envelope with defaults", () => {
    const env = createEventEnvelope({
      eventType: "webhook.dispatched",
      tenantId: "tenant-a",
      network: "testnet",
      payload: { ok: true },
      eventId: "evt-fixed",
      occurredAt: "2026-01-02T00:00:00.000Z",
      trace: { traceId: "t1" },
    });
    expect(env.schemaVersion).toBe(EVENT_SCHEMA_VERSION);
    expect(env.eventId).toBe("evt-fixed");
    expect(env.payload.ok).toBe(true);
  });
});
