import { describe, it, expect } from "vitest";
import {
  FeeSponsorshipManager,
  isFeeSponsorshipError,
  computeCanonicalAuthSignature,
  type UserAuthorizationProof,
} from "../fee-sponsorship.js";

/**
 * Local-network integration test demonstrating sponsored and unsponsored flows,
 * exhausted-budget fallback, and denied-operation rejection (Issue #331).
 */
describe("Local-Network Fee Sponsorship Integration (#331)", () => {
  const RELAYER_ADDR = "GLOCALRELAYER0000000000000000000000000000000000000000001";
  const USER_ADDR = "GLOCALUSER0000000000000000000000000000000000000000000002";
  const DISTRIBUTOR_CONTRACT = "CDISTRIBUTOR00000000000000000000000000000000000000000003";

  function signAuth(operation: string, nonce: string): UserAuthorizationProof {
    const base = {
      userAddress: USER_ADDR,
      contractId: DISTRIBUTOR_CONTRACT,
      operation,
      payloadHash: `sha256:${operation}:${nonce}`,
      nonce,
      expiresAt: 9_999_999_999,
    };
    return { ...base, signature: computeCanonicalAuthSignature(base) };
  }

  it("executes sponsored flow, rejects denied operation, and falls back to unsponsored when budget is exhausted", () => {
    const manager = new FeeSponsorshipManager({ clock: () => 1_700_000_000 });
    manager.registerRelayer({
      relayerId: "local-relayer-1",
      relayerAddress: RELAYER_ADDR,
      active: true,
      totalBudgetStroops: 150_000n,
      maxFeePerOpStroops: 150_000n,
      maxOpsPerWindow: 10,
      windowSeconds: 60,
      allowedOperations: ["claim_disbursement"],
      allowedContracts: [DISTRIBUTOR_CONTRACT],
    });

    // 1. Sponsored flow succeeds
    const sponsored = manager.sponsorTransaction({
      relayerId: "local-relayer-1",
      estimatedFeeStroops: 150_000n,
      userAuth: signAuth("claim_disbursement", "local-n-1"),
    });
    expect(sponsored.mode).toBe("SPONSORED");
    expect(sponsored.feePayer).toBe(RELAYER_ADDR);
    expect(sponsored.relayerCustody).toBe(false);

    // 2. Denied operation is rejected without consuming user nonce
    try {
      manager.sponsorTransaction({
        relayerId: "local-relayer-1",
        estimatedFeeStroops: 50_000n,
        userAuth: signAuth("set_admin", "local-n-denied"),
      });
      expect.unreachable("Expected OPERATION_DENIED");
    } catch (err) {
      expect(isFeeSponsorshipError(err) && err.code === "OPERATION_DENIED").toBe(true);
    }

    // 3. Exhausted budget rejects sponsored call; user falls back to unsponsored flow
    const authForFallback = signAuth("claim_disbursement", "local-n-2");
    try {
      manager.sponsorTransaction({
        relayerId: "local-relayer-1",
        estimatedFeeStroops: 100_000n,
        userAuth: authForFallback,
      });
      expect.unreachable("Expected BUDGET_EXHAUSTED");
    } catch (err) {
      expect(isFeeSponsorshipError(err) && err.code === "BUDGET_EXHAUSTED").toBe(true);
    }

    const unsponsored = manager.executeUnsponsored({
      estimatedFeeStroops: 100_000n,
      userAuth: authForFallback,
    });
    expect(unsponsored.mode).toBe("UNSPONSORED");
    expect(unsponsored.feePayer).toBe(USER_ADDR);
    expect(unsponsored.userAuthorized).toBe(true);
    expect(manager.getRelayerBudget("local-relayer-1").remainingStroops).toBe(0n);
  });
});
