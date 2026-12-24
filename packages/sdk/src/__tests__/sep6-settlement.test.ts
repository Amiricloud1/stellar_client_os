import { describe, it, expect } from "vitest";
import {
  Sep6SettlementAdapter,
  Sep6AdapterError,
  SEP6_SETTLEMENT_EVENT_VERSION,
  mapSep6Status,
} from "../sep6-settlement.js";

describe("Sep6SettlementAdapter (#327)", () => {
  const fixedClock = () => new Date("2026-01-15T12:00:00.000Z");

  it("maps SEP-6 statuses to versioned internal settlement domain events", () => {
    expect(mapSep6Status("incomplete")).toBe("INITIATED");
    expect(mapSep6Status("pending_user")).toBe("PENDING_USER");
    expect(mapSep6Status("pending_anchor")).toBe("PENDING_ANCHOR");
    expect(mapSep6Status("pending_stellar")).toBe("SETTLING");
    expect(mapSep6Status("completed")).toBe("SETTLED");
    expect(mapSep6Status("error")).toBe("FAILED");
    expect(mapSep6Status("refunded")).toBe("REFUNDED");
    expect(mapSep6Status("expired")).toBe("EXPIRED");

    const adapter = new Sep6SettlementAdapter({ clock: fixedClock });
    const res = adapter.ingest({
      id: "sep6-tx-001",
      anchorDomain: "anchor.example.org",
      status: "pending_anchor",
      amountIn: "100.00",
      amountInAsset: "stellar:USDC:GISSUER",
      amountOut: "99.50",
      amountOutAsset: "iso4217:USD",
      externalTransactionId: "ext-001",
      updatedAt: "2026-01-15T11:55:00.000Z",
    });

    expect(res.applied).toBe(true);
    expect(res.reason).toBe("applied");
    expect(res.event?.schemaVersion).toBe(SEP6_SETTLEMENT_EVENT_VERSION);
    expect(res.event?.status).toBe("PENDING_ANCHOR");
    expect(res.event?.previousStatus).toBeNull();
    expect(res.event?.sequence).toBe(1);
  });

  it("handles duplicate status responses idempotently", () => {
    const adapter = new Sep6SettlementAdapter({ clock: fixedClock });
    const payload = {
      id: "sep6-tx-dup",
      anchorDomain: "anchor.example.org",
      status: "pending_stellar",
      amountOut: "50.00",
      updatedAt: "2026-01-15T11:50:00.000Z",
    };

    const first = adapter.ingest(payload);
    const second = adapter.ingest(payload);

    expect(first.applied).toBe(true);
    expect(second.applied).toBe(false);
    expect(second.reason).toBe("duplicate");
    expect(second.event).toBeNull();
    expect(adapter.getState("anchor.example.org", "sep6-tx-dup")?.history).toHaveLength(1);
  });

  it("rejects out-of-order and stale status responses and records anomalies", () => {
    const adapter = new Sep6SettlementAdapter({ clock: fixedClock });

    adapter.ingest({
      id: "sep6-tx-ooo",
      anchorDomain: "anchor.example.org",
      status: "pending_stellar",
      updatedAt: "2026-01-15T11:55:00.000Z",
    });

    const stale = adapter.ingest({
      id: "sep6-tx-ooo",
      anchorDomain: "anchor.example.org",
      status: "pending_anchor",
      updatedAt: "2026-01-15T11:50:00.000Z",
    });

    expect(stale.applied).toBe(false);
    expect(stale.reason).toBe("out_of_order");
    expect(stale.anomaly?.kind).toBe("out_of_order");
    expect(adapter.getState("anchor.example.org", "sep6-tx-ooo")?.status).toBe("SETTLING");
    expect(adapter.getAnomalies()).toHaveLength(1);
  });

  it("locks terminal states except explicit SETTLED -> REFUNDED transition", () => {
    const adapter = new Sep6SettlementAdapter({ clock: fixedClock });

    adapter.ingest({
      id: "sep6-tx-term",
      anchorDomain: "anchor.example.org",
      status: "completed",
      updatedAt: "2026-01-15T11:55:00.000Z",
    });

    const latePending = adapter.ingest({
      id: "sep6-tx-term",
      anchorDomain: "anchor.example.org",
      status: "pending_external",
      updatedAt: "2026-01-15T11:56:00.000Z",
    });
    expect(latePending.applied).toBe(false);
    expect(latePending.reason).toBe("terminal_state_locked");

    const refunded = adapter.ingest({
      id: "sep6-tx-term",
      anchorDomain: "anchor.example.org",
      status: "refunded",
      updatedAt: "2026-01-15T11:58:00.000Z",
    });
    expect(refunded.applied).toBe(true);
    expect(refunded.state?.status).toBe("REFUNDED");
  });

  it("handles missing and unknown status responses safely", () => {
    const adapter = new Sep6SettlementAdapter({ clock: fixedClock });

    const missing = adapter.ingest({
      id: "sep6-tx-missing",
      anchorDomain: "anchor.example.org",
    });
    expect(missing.applied).toBe(false);
    expect(missing.reason).toBe("missing_status");
    expect(missing.anomaly?.recoveryHint).toContain("GET /transaction");

    const strictAdapter = new Sep6SettlementAdapter({
      clock: fixedClock,
      strictMissingStatus: true,
    });
    expect(() =>
      strictAdapter.ingest({
        id: "sep6-tx-missing",
        anchorDomain: "anchor.example.org",
      })
    ).toThrow(Sep6AdapterError);

    expect(() =>
      adapter.ingest({
        id: "sep6-tx-unknown",
        anchorDomain: "anchor.example.org",
        status: "mystery_state",
      })
    ).toThrow(Sep6AdapterError);
  });

  it("reconciles normalized SEP-6 records with offramp callbacks", () => {
    const adapter = new Sep6SettlementAdapter({ clock: fixedClock });

    adapter.ingest({
      id: "sep6-tx-rec",
      anchorDomain: "anchor.example.org",
      status: "completed",
      externalTransactionId: "offramp-ext-99",
      amountOut: "250.00",
      amountOutAsset: "iso4217:USD",
      updatedAt: "2026-01-15T11:55:00.000Z",
    });

    const matched = adapter.reconcileWithOfframpCallback({
      callbackId: "cb-1",
      anchorDomain: "anchor.example.org",
      externalTransactionId: "offramp-ext-99",
      status: "SETTLED",
      amountOut: "250.00",
      amountOutAsset: "iso4217:USD",
    });
    expect(matched.reconciliationStatus).toBe("MATCHED");

    const amountMismatch = adapter.reconcileWithOfframpCallback({
      callbackId: "cb-2",
      anchorDomain: "anchor.example.org",
      sep6TransactionId: "sep6-tx-rec",
      status: "SETTLED",
      amountOut: "249.00",
    });
    expect(amountMismatch.reconciliationStatus).toBe("AMOUNT_MISMATCH");

    const missingRecord = adapter.reconcileWithOfframpCallback({
      callbackId: "cb-3",
      anchorDomain: "anchor.example.org",
      sep6TransactionId: "does-not-exist",
      status: "SETTLED",
    });
    expect(missingRecord.reconciliationStatus).toBe("MISSING_SEP6_RECORD");
  });
});
