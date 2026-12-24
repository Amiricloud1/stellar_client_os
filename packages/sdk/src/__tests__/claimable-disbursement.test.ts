import { describe, it, expect } from "vitest";
import {
  ClaimableDisbursementManager,
  ClaimableDisbursementError,
} from "../claimable-disbursement.js";

describe("ClaimableDisbursementManager (#330)", () => {
  const AUTHORITY = "GAUTH000000000000000000000000000000000000000000000000001";
  const TREASURY = "GTREAS00000000000000000000000000000000000000000000000002";
  const ALICE = "GALICE00000000000000000000000000000000000000000000000003";
  const BOB = "GBOB0000000000000000000000000000000000000000000000000004";
  const TOKEN = "CUSDC000000000000000000000000000000000000000000000000005";

  it("supports partial claims, enforces replay protection, and proves conservation", () => {
    let now = 1_000_000;
    const manager = new ClaimableDisbursementManager({ clock: () => now });

    manager.createCohort({
      cohortId: "cohort-2026-q1",
      tokenAddress: TOKEN,
      fundedAmount: 10_000n,
      revocationAuthority: AUTHORITY,
      unclaimedDisposition: "RETURN_TO_TREASURY",
      treasuryAddress: TREASURY,
    });

    manager.createAllocation({
      allocationId: "alloc-1",
      cohortId: "cohort-2026-q1",
      recipient: ALICE,
      amount: 6_000n,
      expiresAt: now + 10_000,
    });

    const partial1 = manager.claim({
      allocationId: "alloc-1",
      caller: ALICE,
      amount: 2_500n,
      claimNonce: "nonce-1",
    });
    expect(partial1.claimedAmount).toBe(2_500n);
    expect(partial1.remainingAmount).toBe(3_500n);

    // Duplicate / replay claim with same nonce must fail
    expect(() =>
      manager.claim({
        allocationId: "alloc-1",
        caller: ALICE,
        amount: 1_000n,
        claimNonce: "nonce-1",
      })
    ).toThrowError(ClaimableDisbursementError);

    const partial2 = manager.claim({
      allocationId: "alloc-1",
      caller: ALICE,
      amount: 3_500n,
      claimNonce: "nonce-2",
    });
    expect(partial2.remainingAmount).toBe(0n);

    const proof = manager.verifyConservation("cohort-2026-q1");
    expect(proof.conserved).toBe(true);
    expect(proof.totalClaimed).toBe(6_000n);
    expect(proof.unallocatedPool).toBe(4_000n);
  });

  it("rejects expired claims and sweeps unclaimed funds to treasury", () => {
    let now = 2_000_000;
    const manager = new ClaimableDisbursementManager({ clock: () => now });

    manager.createCohort({
      cohortId: "cohort-exp",
      tokenAddress: TOKEN,
      fundedAmount: 5_000n,
      revocationAuthority: AUTHORITY,
      unclaimedDisposition: "RETURN_TO_TREASURY",
      treasuryAddress: TREASURY,
    });

    manager.createAllocation({
      allocationId: "alloc-exp",
      cohortId: "cohort-exp",
      recipient: ALICE,
      amount: 5_000n,
      expiresAt: now + 5_000,
    });

    // Partial claim before expiry
    manager.claim({
      allocationId: "alloc-exp",
      caller: ALICE,
      amount: 1_000n,
      claimNonce: "n-1",
    });

    // Advance past expiry
    now += 6_000;

    expect(() =>
      manager.claim({
        allocationId: "alloc-exp",
        caller: ALICE,
        amount: 1_000n,
        claimNonce: "n-2",
      })
    ).toThrowError(ClaimableDisbursementError);

    const sweep = manager.sweepUnclaimed("cohort-exp");
    expect(sweep.totalSwept).toBe(4_000n);
    expect(sweep.destination).toBe(TREASURY);

    const proof = manager.verifyConservation("cohort-exp");
    expect(proof.conserved).toBe(true);
    expect(proof.totalClaimed).toBe(1_000n);
    expect(proof.totalSweptUnclaimed).toBe(4_000n);
    expect(proof.totalActiveRemaining).toBe(0n);
  });

  it("supports authorized recipient changes and revocation", () => {
    const now = 3_000_000;
    const manager = new ClaimableDisbursementManager({ clock: () => now });

    manager.createCohort({
      cohortId: "cohort-rec",
      tokenAddress: TOKEN,
      fundedAmount: 8_000n,
      revocationAuthority: AUTHORITY,
      unclaimedDisposition: "ROLLOVER_TO_NEXT_COHORT",
      treasuryAddress: TREASURY,
    });

    manager.createAllocation({
      allocationId: "alloc-rec",
      cohortId: "cohort-rec",
      recipient: ALICE,
      amount: 4_000n,
      expiresAt: now + 10_000,
    });

    // Unauthorized recipient change fails
    expect(() =>
      manager.changeRecipient({
        allocationId: "alloc-rec",
        authority: ALICE,
        newRecipient: BOB,
      })
    ).toThrowError(ClaimableDisbursementError);

    // Authorized recipient change succeeds
    manager.changeRecipient({
      allocationId: "alloc-rec",
      authority: AUTHORITY,
      newRecipient: BOB,
    });

    // Old recipient denied
    expect(() =>
      manager.claim({
        allocationId: "alloc-rec",
        caller: ALICE,
        amount: 1_000n,
        claimNonce: "n-alice",
      })
    ).toThrowError(ClaimableDisbursementError);

    // New recipient succeeds
    const receipt = manager.claim({
      allocationId: "alloc-rec",
      caller: BOB,
      amount: 1_500n,
      claimNonce: "n-bob",
    });
    expect(receipt.recipient).toBe(BOB);

    // Revoke remaining and sweep
    manager.revokeAllocation({ allocationId: "alloc-rec", authority: AUTHORITY });
    const sweep = manager.sweepUnclaimed("cohort-rec");
    expect(sweep.totalSwept).toBe(2_500n);
    expect(manager.verifyConservation("cohort-rec").conserved).toBe(true);
  });
});
