import { describe, it, expect } from "vitest";
import {
  InMemorySep41MockToken,
  runSep41ConformanceSuite,
  SEP41_CONFORMANCE_SCHEMA_VERSION,
} from "../sep41-conformance.js";

describe("SEP-41 Token Integration Conformance Suite (#329)", () => {
  const ALICE = "GALICE00000000000000000000000000000000000000000000000001";
  const BOB = "GBOB0000000000000000000000000000000000000000000000000002";
  const SPENDER = "GSPENDER000000000000000000000000000000000000000000000003";

  it("approves compliant SAC_ISSUED and CUSTOM_SEP41 tokens", async () => {
    const usdc = new InMemorySep41MockToken({
      contractId: "CUSDC000000000000000000000000000000000000000000000000001",
      name: "USD Coin",
      symbol: "USDC",
      decimals: 7,
      initialBalances: { [ALICE]: 100_000n, [BOB]: 0n },
    });

    const report = await runSep41ConformanceSuite(usdc, {
      tokenClass: "SAC_ISSUED",
      alice: ALICE,
      bob: BOB,
      spender: SPENDER,
    });

    expect(report.schemaVersion).toBe(SEP41_CONFORMANCE_SCHEMA_VERSION);
    expect(report.passed).toBe(true);
    expect(report.approvedForFinancialFlows).toBe(true);
    expect(report.violations).toEqual([]);
  });

  it("rejects fee-on-transfer tokens that violate balance conservation", async () => {
    const feeToken = new InMemorySep41MockToken({
      contractId: "CFEE0000000000000000000000000000000000000000000000000001",
      name: "Fee Token",
      symbol: "FEE",
      decimals: 6,
      initialBalances: { [ALICE]: 100_000n },
      faults: { feeOnTransferBps: 100 }, // 1% fee
    });

    const report = await runSep41ConformanceSuite(feeToken, {
      tokenClass: "CUSTOM_SEP41",
      alice: ALICE,
      bob: BOB,
      spender: SPENDER,
    });

    expect(report.passed).toBe(false);
    expect(report.approvedForFinancialFlows).toBe(false);
    expect(report.violations.some((v) => v.includes("transfer.exact_conservation"))).toBe(true);
  });

  it("rejects tokens with mutable decimals or out-of-policy decimal bounds", async () => {
    const badDecimalsToken = new InMemorySep41MockToken({
      contractId: "CBADDEC0000000000000000000000000000000000000000000000001",
      name: "Bad Decimals",
      symbol: "BDEC",
      decimals: 6, // SAC_NATIVE requires 7
      initialBalances: { [ALICE]: 100_000n },
      faults: { mutableDecimals: true },
    });

    const report = await runSep41ConformanceSuite(badDecimalsToken, {
      tokenClass: "SAC_NATIVE",
      alice: ALICE,
      bob: BOB,
      spender: SPENDER,
    });

    expect(report.passed).toBe(false);
    expect(report.violations.some((v) => v.includes("decimals.bounds"))).toBe(true);
    expect(report.violations.some((v) => v.includes("decimals.immutable"))).toBe(true);
  });

  it("rejects tokens that skip authorization or accept negative amounts", async () => {
    const unsafeToken = new InMemorySep41MockToken({
      contractId: "CUNSAFE0000000000000000000000000000000000000000000000001",
      name: "Unsafe Token",
      symbol: "UNSF",
      decimals: 7,
      initialBalances: { [ALICE]: 100_000n },
      faults: {
        skipAuthCheck: true,
        allowNegativeAmount: true,
        ignoreAllowanceExpiry: true,
      },
    });

    const report = await runSep41ConformanceSuite(unsafeToken, {
      tokenClass: "CUSTOM_SEP41",
      alice: ALICE,
      bob: BOB,
      spender: SPENDER,
    });

    expect(report.passed).toBe(false);
    expect(report.violations.some((v) => v.includes("auth.transfer_requires_from"))).toBe(true);
    expect(report.violations.some((v) => v.includes("failure.negative_transfer_rejected"))).toBe(true);
    expect(report.violations.some((v) => v.includes("failure.expired_allowance_rejected"))).toBe(true);
  });
});
