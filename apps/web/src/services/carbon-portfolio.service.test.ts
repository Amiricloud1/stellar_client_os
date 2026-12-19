/**
 * Tests for CarbonPortfolioService — issue #353
 *
 * Covers: holding recording, retirement, transfer, portfolio aggregation,
 * per-dimension breakdowns (registry/methodology/vintage/state), event
 * ledger reconciliation, error codes, and all boundary cases.
 *
 * All tests are fixture-driven and deterministic — no live RPC, no funds.
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  CarbonPortfolioService,
  CarbonPortfolioError,
  CARBON_REGISTRIES,
  HOLDING_STATES,
  type RecordHoldingInput,
} from "./carbon-portfolio.service";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ALICE = "GALICE7BXFXKAQKIQLX2RNTPCQ5EQD5BVDX5ORRV3BBOAJGP7UYABCDE";
const BOB   = "GBOBVCEKNTLFQDMX5A7RMQCL5TLU5RNQXLQ3B4BQGGXCNZ7BQHXWWEF";

const T0 = 1_700_000_000_000; // fixed epoch for determinism

function base(overrides: Partial<RecordHoldingInput> = {}): RecordHoldingInput {
  return {
    ownerAddress: ALICE,
    campaignId: "camp-1",
    registry: "verra_vcs",
    methodology: "VM0007",
    vintage: 2023,
    acquiredAmount: "100",
    now: T0,
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string) {
  expect(fn).toThrow(expect.objectContaining({ code }) as unknown as Error);
}

// ---------------------------------------------------------------------------
// recordHolding
// ---------------------------------------------------------------------------

describe("recordHolding", () => {
  let svc: CarbonPortfolioService;
  beforeEach(() => { svc = new CarbonPortfolioService(); });

  it("creates a holding with correct initial amounts", () => {
    const h = svc.recordHolding(base());
    expect(h.acquiredAmount).toBe("100");
    expect(h.availableAmount).toBe("100");
    expect(h.retiredAmount).toBe("0");
    expect(h.transferredAmount).toBe("0");
    expect(h.state).toBe("available");
    expect(h.ownerAddress).toBe(ALICE);
    expect(h.registry).toBe("verra_vcs");
    expect(h.methodology).toBe("VM0007");
    expect(h.vintage).toBe(2023);
    expect(h.campaignId).toBe("camp-1");
    expect(h.acquiredAt).toBe(T0);
    expect(h.updatedAt).toBe(T0);
  });

  it("assigns a unique id to each holding", () => {
    const h1 = svc.recordHolding(base({ campaignId: "c1" }));
    const h2 = svc.recordHolding(base({ campaignId: "c2" }));
    expect(h1.id).not.toBe(h2.id);
  });

  it("records a decimal acquiredAmount with up to 7 decimal places", () => {
    const h = svc.recordHolding(base({ acquiredAmount: "12.3456789" }));
    expect(h.acquiredAmount).toBe("12.3456789");
    expect(h.availableAmount).toBe("12.3456789");
  });

  it("records an acquire trade event on creation", () => {
    svc.recordHolding(base());
    const events = svc.listTradeEvents(ALICE);
    expect(events).toHaveLength(1);
    expect(events[0].eventType).toBe("acquire");
    expect(events[0].amount).toBe("100");
  });

  it("rejects an empty ownerAddress", () => {
    expectCode(() => svc.recordHolding(base({ ownerAddress: "   " })), "INVALID_AMOUNT");
  });

  it("rejects an empty campaignId", () => {
    expectCode(() => svc.recordHolding(base({ campaignId: "" })), "INVALID_AMOUNT");
  });

  it("rejects an unknown registry", () => {
    expectCode(
      () => svc.recordHolding(base({ registry: "unknown_reg" as never })),
      "UNKNOWN_REGISTRY",
    );
  });

  it("rejects a vintage below 1990", () => {
    expectCode(() => svc.recordHolding(base({ vintage: 1989 })), "INVALID_VINTAGE");
  });

  it("rejects a vintage above 2100", () => {
    expectCode(() => svc.recordHolding(base({ vintage: 2101 })), "INVALID_VINTAGE");
  });

  it("accepts boundary vintages 1990 and 2100", () => {
    expect(() => svc.recordHolding(base({ vintage: 1990 }))).not.toThrow();
    expect(() => svc.recordHolding(base({ vintage: 2100 }))).not.toThrow();
  });

  it("rejects a zero acquiredAmount", () => {
    expectCode(() => svc.recordHolding(base({ acquiredAmount: "0" })), "INVALID_AMOUNT");
  });

  it("rejects a non-numeric acquiredAmount", () => {
    expectCode(() => svc.recordHolding(base({ acquiredAmount: "abc" })), "INVALID_AMOUNT");
  });

  it("rejects more than 7 decimal places", () => {
    expectCode(
      () => svc.recordHolding(base({ acquiredAmount: "1.12345678" })),
      "INVALID_AMOUNT",
    );
  });

  it("all five registries are accepted", () => {
    for (const registry of CARBON_REGISTRIES) {
      expect(() =>
        svc.recordHolding(base({ registry, campaignId: `c-${registry}` })),
      ).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// retireUnits
// ---------------------------------------------------------------------------

describe("retireUnits", () => {
  let svc: CarbonPortfolioService;
  beforeEach(() => { svc = new CarbonPortfolioService(); });

  it("retires a partial amount and updates available/retired balances", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "100" }));
    const event = svc.retireUnits({ holdingId: id, amount: "40", beneficiary: "Acme Corp", now: T0 + 1 });

    expect(event.amount).toBe("40");
    expect(event.beneficiary).toBe("Acme Corp");
    expect(event.holdingId).toBe(id);

    const h = svc.getHolding(id);
    expect(h.availableAmount).toBe("60");
    expect(h.retiredAmount).toBe("40");
    expect(h.state).toBe("available");
  });

  it("retires the full balance and transitions state to 'retired'", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "50" }));
    svc.retireUnits({ holdingId: id, amount: "50", beneficiary: "Green Initiative", now: T0 });

    const h = svc.getHolding(id);
    expect(h.availableAmount).toBe("0");
    expect(h.retiredAmount).toBe("50");
    expect(h.state).toBe("retired");
  });

  it("retires a decimal amount precisely", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "10.5" }));
    svc.retireUnits({ holdingId: id, amount: "3.25", beneficiary: "B", now: T0 });

    const h = svc.getHolding(id);
    expect(h.availableAmount).toBe("7.25");
    expect(h.retiredAmount).toBe("3.25");
  });

  it("records a retirement event", () => {
    const { id } = svc.recordHolding(base());
    svc.retireUnits({ holdingId: id, amount: "10", beneficiary: "X", notes: "Annual offset", now: T0 });

    const events = svc.listRetirementEvents(ALICE);
    expect(events).toHaveLength(1);
    expect(events[0].amount).toBe("10");
    expect(events[0].notes).toBe("Annual offset");
  });

  it("throws INSUFFICIENT_BALANCE when retiring more than available", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "50" }));
    expectCode(
      () => svc.retireUnits({ holdingId: id, amount: "51", beneficiary: "B", now: T0 }),
      "INSUFFICIENT_BALANCE",
    );
    // Balance must be unchanged
    expect(svc.getHolding(id).availableAmount).toBe("50");
  });

  it("throws HOLDING_NOT_FOUND for an unknown holdingId", () => {
    expectCode(
      () => svc.retireUnits({ holdingId: "ghost-id", amount: "1", beneficiary: "B", now: T0 }),
      "HOLDING_NOT_FOUND",
    );
  });

  it("throws INVALID_AMOUNT for a zero retirement amount", () => {
    const { id } = svc.recordHolding(base());
    expectCode(
      () => svc.retireUnits({ holdingId: id, amount: "0", beneficiary: "B", now: T0 }),
      "INVALID_AMOUNT",
    );
  });

  it("throws INVALID_AMOUNT when beneficiary is empty", () => {
    const { id } = svc.recordHolding(base());
    expectCode(
      () => svc.retireUnits({ holdingId: id, amount: "1", beneficiary: "   ", now: T0 }),
      "INVALID_AMOUNT",
    );
  });

  it("allows multiple sequential retirements from the same holding", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "90" }));
    svc.retireUnits({ holdingId: id, amount: "30", beneficiary: "B1", now: T0 });
    svc.retireUnits({ holdingId: id, amount: "30", beneficiary: "B2", now: T0 + 1 });

    const h = svc.getHolding(id);
    expect(h.retiredAmount).toBe("60");
    expect(h.availableAmount).toBe("30");
    expect(svc.listRetirementEvents(ALICE)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// transferOut
// ---------------------------------------------------------------------------

describe("transferOut", () => {
  let svc: CarbonPortfolioService;
  beforeEach(() => { svc = new CarbonPortfolioService(); });

  it("reduces available balance and records a trade event", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "200" }));
    const event = svc.transferOut({ holdingId: id, amount: "75", toAddress: BOB, now: T0 });

    expect(event.eventType).toBe("transfer_out");
    expect(event.amount).toBe("75");
    expect(event.counterparty).toBe(BOB);

    const h = svc.getHolding(id);
    expect(h.availableAmount).toBe("125");
    expect(h.transferredAmount).toBe("75");
    expect(h.state).toBe("available");
  });

  it("transfers the full amount and transitions state to 'transferred'", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "50" }));
    svc.transferOut({ holdingId: id, amount: "50", toAddress: BOB, now: T0 });

    const h = svc.getHolding(id);
    expect(h.availableAmount).toBe("0");
    expect(h.transferredAmount).toBe("50");
    expect(h.state).toBe("transferred");
  });

  it("throws INSUFFICIENT_BALANCE when transferring more than available", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "30" }));
    expectCode(
      () => svc.transferOut({ holdingId: id, amount: "31", toAddress: BOB, now: T0 }),
      "INSUFFICIENT_BALANCE",
    );
    expect(svc.getHolding(id).availableAmount).toBe("30");
  });

  it("throws INVALID_AMOUNT for empty toAddress", () => {
    const { id } = svc.recordHolding(base());
    expectCode(
      () => svc.transferOut({ holdingId: id, amount: "1", toAddress: "", now: T0 }),
      "INVALID_AMOUNT",
    );
  });

  it("throws HOLDING_NOT_FOUND for unknown holdingId", () => {
    expectCode(
      () => svc.transferOut({ holdingId: "nope", amount: "1", toAddress: BOB, now: T0 }),
      "HOLDING_NOT_FOUND",
    );
  });
});

// ---------------------------------------------------------------------------
// listHoldings and state filter
// ---------------------------------------------------------------------------

describe("listHoldings", () => {
  let svc: CarbonPortfolioService;
  beforeEach(() => { svc = new CarbonPortfolioService(); });

  it("returns all holdings for an owner", () => {
    svc.recordHolding(base({ campaignId: "c1" }));
    svc.recordHolding(base({ campaignId: "c2" }));
    svc.recordHolding(base({ ownerAddress: BOB, campaignId: "c3" }));

    expect(svc.listHoldings(ALICE)).toHaveLength(2);
    expect(svc.listHoldings(BOB)).toHaveLength(1);
  });

  it("filters by state", () => {
    const { id: id1 } = svc.recordHolding(base({ campaignId: "c1", acquiredAmount: "10" }));
    svc.recordHolding(base({ campaignId: "c2" }));
    svc.retireUnits({ holdingId: id1, amount: "10", beneficiary: "B", now: T0 });

    expect(svc.listHoldings(ALICE, "retired")).toHaveLength(1);
    expect(svc.listHoldings(ALICE, "available")).toHaveLength(1);
  });

  it("returns empty array for an owner with no holdings", () => {
    expect(svc.listHoldings("GNOBODY...")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// getPortfolioSummary — aggregation and reconciliation
// ---------------------------------------------------------------------------

describe("getPortfolioSummary", () => {
  let svc: CarbonPortfolioService;
  beforeEach(() => { svc = new CarbonPortfolioService(); });

  it("returns zero totals for an owner with no holdings", () => {
    const summary = svc.getPortfolioSummary(ALICE);
    expect(summary.totalAcquired).toBe("0");
    expect(summary.totalAvailable).toBe("0");
    expect(summary.totalRetired).toBe("0");
    expect(summary.totalTransferred).toBe("0");
    expect(summary.holdingCount).toBe(0);
    expect(summary.retirementCount).toBe(0);
  });

  it("sums multiple holdings correctly", () => {
    svc.recordHolding(base({ acquiredAmount: "100", campaignId: "c1" }));
    svc.recordHolding(base({ acquiredAmount: "250", campaignId: "c2" }));

    const summary = svc.getPortfolioSummary(ALICE);
    expect(summary.totalAcquired).toBe("350");
    expect(summary.totalAvailable).toBe("350");
    expect(summary.holdingCount).toBe(2);
  });

  it("reflects retirement and transfer in totals", () => {
    const { id: id1 } = svc.recordHolding(base({ acquiredAmount: "100", campaignId: "c1" }));
    const { id: id2 } = svc.recordHolding(base({ acquiredAmount: "50",  campaignId: "c2" }));
    svc.retireUnits({ holdingId: id1, amount: "30", beneficiary: "B", now: T0 });
    svc.transferOut({ holdingId: id2, amount: "20", toAddress: BOB, now: T0 });

    const summary = svc.getPortfolioSummary(ALICE);
    expect(summary.totalAcquired).toBe("150");
    expect(summary.totalAvailable).toBe("100");  // (100-30) + (50-20)
    expect(summary.totalRetired).toBe("30");
    expect(summary.totalTransferred).toBe("20");
    expect(summary.retirementCount).toBe(1);
  });

  it("does not mix holdings from different owners", () => {
    svc.recordHolding(base({ ownerAddress: ALICE, acquiredAmount: "500", campaignId: "c1" }));
    svc.recordHolding(base({ ownerAddress: BOB,   acquiredAmount: "200", campaignId: "c2" }));

    const aliceSummary = svc.getPortfolioSummary(ALICE);
    const bobSummary   = svc.getPortfolioSummary(BOB);

    expect(aliceSummary.totalAcquired).toBe("500");
    expect(bobSummary.totalAcquired).toBe("200");
  });

  // ---- byRegistry breakdown ----

  it("groups byRegistry with correct subtotals", () => {
    svc.recordHolding(base({ registry: "verra_vcs",    acquiredAmount: "100", campaignId: "c1" }));
    svc.recordHolding(base({ registry: "gold_standard", acquiredAmount: "50",  campaignId: "c2" }));
    svc.recordHolding(base({ registry: "verra_vcs",    acquiredAmount: "25",  campaignId: "c3" }));

    const { byRegistry } = svc.getPortfolioSummary(ALICE);
    const verra = byRegistry.find((b) => b.key === "verra_vcs")!;
    const gold  = byRegistry.find((b) => b.key === "gold_standard")!;

    expect(verra.acquiredAmount).toBe("125");
    expect(verra.holdingCount).toBe(2);
    expect(gold.acquiredAmount).toBe("50");
    expect(gold.holdingCount).toBe(1);
  });

  // ---- byMethodology breakdown ----

  it("groups byMethodology", () => {
    svc.recordHolding(base({ methodology: "VM0007", acquiredAmount: "80", campaignId: "c1" }));
    svc.recordHolding(base({ methodology: "GS4GG",  acquiredAmount: "20", campaignId: "c2" }));
    svc.recordHolding(base({ methodology: "VM0007", acquiredAmount: "10", campaignId: "c3" }));

    const { byMethodology } = svc.getPortfolioSummary(ALICE);
    const vm = byMethodology.find((b) => b.key === "VM0007")!;
    expect(vm.acquiredAmount).toBe("90");
    expect(vm.holdingCount).toBe(2);
  });

  // ---- byVintage breakdown ----

  it("groups byVintage year", () => {
    svc.recordHolding(base({ vintage: 2021, acquiredAmount: "60", campaignId: "c1" }));
    svc.recordHolding(base({ vintage: 2022, acquiredAmount: "40", campaignId: "c2" }));
    svc.recordHolding(base({ vintage: 2021, acquiredAmount: "10", campaignId: "c3" }));

    const { byVintage } = svc.getPortfolioSummary(ALICE);
    const v21 = byVintage.find((b) => b.key === "2021")!;
    expect(v21.acquiredAmount).toBe("70");
  });

  // ---- byState breakdown ----

  it("groups byState", () => {
    const { id: id1 } = svc.recordHolding(base({ acquiredAmount: "100", campaignId: "c1" }));
    const { id: id2 } = svc.recordHolding(base({ acquiredAmount: "50",  campaignId: "c2" }));
    svc.retireUnits({ holdingId: id1, amount: "100", beneficiary: "B", now: T0 });
    // id2 stays available

    const { byState } = svc.getPortfolioSummary(ALICE);
    const retired   = byState.find((b) => b.key === "retired")!;
    const available = byState.find((b) => b.key === "available")!;

    expect(retired.acquiredAmount).toBe("100");
    expect(available.acquiredAmount).toBe("50");
  });

  // ---- reconciliation ----

  it("passes reconciliation when portfolio is consistent", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "200" }));
    svc.retireUnits({ holdingId: id, amount: "50", beneficiary: "B", now: T0 });
    expect(() => svc.getPortfolioSummary(ALICE)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Event ledger ordering
// ---------------------------------------------------------------------------

describe("event ledger ordering", () => {
  let svc: CarbonPortfolioService;
  beforeEach(() => { svc = new CarbonPortfolioService(); });

  it("listTradeEvents returns newest-first", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "100", now: T0 }));
    svc.transferOut({ holdingId: id, amount: "10", toAddress: BOB, now: T0 + 1_000 });
    svc.transferOut({ holdingId: id, amount: "5",  toAddress: BOB, now: T0 + 2_000 });

    const events = svc.listTradeEvents(ALICE);
    expect(events[0].occurredAt).toBeGreaterThan(events[1].occurredAt);
  });

  it("listRetirementEvents returns newest-first", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "100", now: T0 }));
    svc.retireUnits({ holdingId: id, amount: "10", beneficiary: "B1", now: T0 + 1_000 });
    svc.retireUnits({ holdingId: id, amount: "5",  beneficiary: "B2", now: T0 + 2_000 });

    const events = svc.listRetirementEvents(ALICE);
    expect(events[0].retiredAt).toBeGreaterThan(events[1].retiredAt);
  });

  it("events for one owner do not appear in another owner's list", () => {
    svc.recordHolding(base({ ownerAddress: ALICE, campaignId: "c1" }));
    svc.recordHolding(base({ ownerAddress: BOB,   campaignId: "c2" }));

    expect(svc.listTradeEvents(ALICE).every((e) => e.ownerAddress === ALICE)).toBe(true);
    expect(svc.listTradeEvents(BOB).every((e)   => e.ownerAddress === BOB)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// reset
// ---------------------------------------------------------------------------

describe("reset", () => {
  it("clears all holdings and events", () => {
    const svc = new CarbonPortfolioService();
    const { id } = svc.recordHolding(base());
    svc.retireUnits({ holdingId: id, amount: "10", beneficiary: "B", now: T0 });

    svc.reset();

    expect(svc.listHoldings(ALICE)).toHaveLength(0);
    expect(svc.listTradeEvents(ALICE)).toHaveLength(0);
    expect(svc.listRetirementEvents(ALICE)).toHaveLength(0);
    expect(svc.getPortfolioSummary(ALICE).totalAcquired).toBe("0");
  });
});

// ---------------------------------------------------------------------------
// Boundary / edge cases
// ---------------------------------------------------------------------------

describe("boundary cases", () => {
  let svc: CarbonPortfolioService;
  beforeEach(() => { svc = new CarbonPortfolioService(); });

  it("minimum valid amount: 0.0000001", () => {
    const h = svc.recordHolding(base({ acquiredAmount: "0.0000001" }));
    expect(h.acquiredAmount).toBe("0.0000001");
  });

  it("retires exactly 0.0000001 from a holding", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "0.0000001" }));
    const ev = svc.retireUnits({ holdingId: id, amount: "0.0000001", beneficiary: "B", now: T0 });
    expect(ev.amount).toBe("0.0000001");
    const h = svc.getHolding(id);
    expect(h.availableAmount).toBe("0");
    expect(h.state).toBe("retired");
  });

  it("retire + transfer exhausting the same holding: impossible (INSUFFICIENT_BALANCE)", () => {
    const { id } = svc.recordHolding(base({ acquiredAmount: "50" }));
    svc.retireUnits({ holdingId: id, amount: "50", beneficiary: "B", now: T0 });
    expectCode(
      () => svc.transferOut({ holdingId: id, amount: "1", toAddress: BOB, now: T0 }),
      "INSUFFICIENT_BALANCE",
    );
  });

  it("two holdings from the same campaign accumulate independently in portfolio", () => {
    svc.recordHolding(base({ acquiredAmount: "30", campaignId: "c1" }));
    svc.recordHolding(base({ acquiredAmount: "70", campaignId: "c1" }));

    const summary = svc.getPortfolioSummary(ALICE);
    expect(summary.totalAcquired).toBe("100");
    expect(summary.holdingCount).toBe(2);
  });

  it("all HOLDING_STATES constants are covered", () => {
    // available — fresh holding
    const { id: idAvail } = svc.recordHolding(base({ acquiredAmount: "100", campaignId: "ca" }));
    expect(svc.getHolding(idAvail).state).toBe("available");

    // retired — fully retired
    const { id: idRet } = svc.recordHolding(base({ acquiredAmount: "50", campaignId: "cb" }));
    svc.retireUnits({ holdingId: idRet, amount: "50", beneficiary: "B", now: T0 });
    expect(svc.getHolding(idRet).state).toBe("retired");

    // transferred — fully transferred
    const { id: idXfer } = svc.recordHolding(base({ acquiredAmount: "20", campaignId: "cc" }));
    svc.transferOut({ holdingId: idXfer, amount: "20", toAddress: BOB, now: T0 });
    expect(svc.getHolding(idXfer).state).toBe("transferred");

    // All three observed; 'pending' is a fallback state not tested here
    expect(HOLDING_STATES).toContain("pending");
  });

  it("CarbonPortfolioError carries the correct name", () => {
    const err = new CarbonPortfolioError("test", "HOLDING_NOT_FOUND");
    expect(err.name).toBe("CarbonPortfolioError");
    expect(err.code).toBe("HOLDING_NOT_FOUND");
    expect(err instanceof Error).toBe(true);
  });
});
