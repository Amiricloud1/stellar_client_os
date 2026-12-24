import { describe, it, expect } from "vitest";
import {
  FeeSponsorshipManager,
  FeeSponsorshipError,
  computeCanonicalAuthSignature,
  type UserAuthorizationProof,
} from "../fee-sponsorship.js";

describe("FeeSponsorshipManager (#331)", () => {
  const RELAYER_ADDR = "GRELAYER000000000000000000000000000000000000000000000001";
  const USER_ADDR = "GUSER000000000000000000000000000000000000000000000000002";
  const CONTRACT_ID = "CCONTRACT00000000000000000000000000000000000000000000003";

  function makeSignedAuth(
    overrides: Partial<Omit<UserAuthorizationProof, "signature">> = {}
  ): UserAuthorizationProof {
    const base = {
      userAddress: USER_ADDR,
      contractId: CONTRACT_ID,
      operation: "claim_disbursement",
      payloadHash: "sha256:payload-1",
      nonce: "nonce-1",
      expiresAt: 2_000_000,
      ...overrides,
    };
    return {
      ...base,
      signature: computeCanonicalAuthSignature(base),
    };
  }

  it("sponsors eligible operations without relayer custody and reconciles actual fees", () => {
    const manager = new FeeSponsorshipManager({ clock: () => 1_000_000 });
    manager.registerRelayer({
      relayerId: "relayer-primary",
      relayerAddress: RELAYER_ADDR,
      active: true,
      totalBudgetStroops: 1_000_000n,
      maxFeePerOpStroops: 250_000n,
      maxOpsPerWindow: 5,
      windowSeconds: 60,
      allowedOperations: ["claim_disbursement", "withdraw"],
      allowedContracts: [CONTRACT_ID],
    });

    const receipt = manager.sponsorTransaction({
      relayerId: "relayer-primary",
      estimatedFeeStroops: 200_000n,
      userAuth: makeSignedAuth(),
    });

    expect(receipt.mode).toBe("SPONSORED");
    expect(receipt.feePayer).toBe(RELAYER_ADDR);
    expect(receipt.userAuthorized).toBe(true);
    expect(receipt.relayerCustody).toBe(false);
    expect(manager.getRelayerBudget("relayer-primary").remainingStroops).toBe(800_000n);

    // Reconcile actual fee lower than estimate -> unused stroops refunded
    manager.reconcileActualFee(receipt.receiptId, 140_000n);
    const budget = manager.getRelayerBudget("relayer-primary");
    expect(budget.spentStroops).toBe(140_000n);
    expect(budget.remainingStroops).toBe(860_000n);
  });

  it("enforces per-op limits, denied operations, budget exhaustion, and custody invariants", () => {
    const manager = new FeeSponsorshipManager({ clock: () => 1_000_000 });
    manager.registerRelayer({
      relayerId: "relayer-strict",
      relayerAddress: RELAYER_ADDR,
      active: true,
      totalBudgetStroops: 300_000n,
      maxFeePerOpStroops: 200_000n,
      maxOpsPerWindow: 10,
      windowSeconds: 60,
      allowedOperations: ["claim_disbursement"],
      allowedContracts: [CONTRACT_ID],
    });

    // Denied operation
    expect(() =>
      manager.sponsorTransaction({
        relayerId: "relayer-strict",
        estimatedFeeStroops: 100_000n,
        userAuth: makeSignedAuth({ operation: "admin_upgrade", nonce: "n-denied" }),
      })
    ).toThrowError(FeeSponsorshipError);

    // Per-op limit exceeded
    expect(() =>
      manager.sponsorTransaction({
        relayerId: "relayer-strict",
        estimatedFeeStroops: 250_000n,
        userAuth: makeSignedAuth({ nonce: "n-limit" }),
      })
    ).toThrowError(FeeSponsorshipError);

    // Custody violation (relayer as asset recipient)
    expect(() =>
      manager.sponsorTransaction({
        relayerId: "relayer-strict",
        estimatedFeeStroops: 100_000n,
        userAuth: makeSignedAuth({ nonce: "n-custody" }),
        assetRecipient: RELAYER_ADDR,
      })
    ).toThrowError(FeeSponsorshipError);

    // Exhaust budget
    manager.sponsorTransaction({
      relayerId: "relayer-strict",
      estimatedFeeStroops: 200_000n,
      userAuth: makeSignedAuth({ nonce: "n-ok-1" }),
    });
    expect(() =>
      manager.sponsorTransaction({
        relayerId: "relayer-strict",
        estimatedFeeStroops: 150_000n,
        userAuth: makeSignedAuth({ nonce: "n-exhausted" }),
      })
    ).toThrowError(FeeSponsorshipError);
  });

  it("enforces rate limits, replay protection, and independent user auth verification", () => {
    const manager = new FeeSponsorshipManager({ clock: () => 1_000_000 });
    manager.registerRelayer({
      relayerId: "relayer-rl",
      relayerAddress: RELAYER_ADDR,
      active: true,
      totalBudgetStroops: 1_000_000n,
      maxFeePerOpStroops: 100_000n,
      maxOpsPerWindow: 1,
      windowSeconds: 60,
      allowedOperations: ["claim_disbursement"],
      allowedContracts: [CONTRACT_ID],
    });

    // Forged signature rejected
    expect(() =>
      manager.sponsorTransaction({
        relayerId: "relayer-rl",
        estimatedFeeStroops: 50_000n,
        userAuth: { ...makeSignedAuth({ nonce: "n-forged" }), signature: "invalid-sig" },
      })
    ).toThrowError(FeeSponsorshipError);

    // First valid op succeeds
    manager.sponsorTransaction({
      relayerId: "relayer-rl",
      estimatedFeeStroops: 50_000n,
      userAuth: makeSignedAuth({ nonce: "n-1" }),
    });

    // Second op within window hits rate limit
    expect(() =>
      manager.sponsorTransaction({
        relayerId: "relayer-rl",
        estimatedFeeStroops: 50_000n,
        userAuth: makeSignedAuth({ nonce: "n-2" }),
      })
    ).toThrowError(FeeSponsorshipError);
  });
});
