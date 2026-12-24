import { describe, expect, it } from "vitest";
import {
  MultiBeneficiaryPayoutManager,
  MultiBeneficiaryPayoutError,
  TOTAL_SHARE_BPS,
} from "../multi-beneficiary-payout.js";

describe("MultiBeneficiaryPayoutManager (#340)", () => {
  it("enforces share conservation, quorum approval, and immutable payout snapshot", () => {
    const manager = new MultiBeneficiaryPayoutManager(
      () => new Date("2026-01-01T00:00:00.000Z"),
    );

    manager.createSchedule({
      scheduleId: "sched-1",
      campaignId: "camp-1",
      quorumRequired: 2,
      actor: "GCREATOR",
    });

    manager.enrollBeneficiary(
      "sched-1",
      {
        beneficiaryId: "b1",
        address: "GBEN1",
        label: "Nursery Co-op",
        shareBps: 6000,
      },
      "GCREATOR",
    );
    manager.enrollBeneficiary(
      "sched-1",
      {
        beneficiaryId: "b2",
        address: "GBEN2",
        label: "Field Rangers",
        shareBps: 4000,
      },
      "GCREATOR",
    );

    // Cannot execute before quorum is met
    expect(() => manager.beginExecution("sched-1", 1000n, "GEXEC")).toThrow(
      MultiBeneficiaryPayoutError,
    );

    manager.submitApproval("sched-1", "GCONTRIB1");
    const approved = manager.submitApproval("sched-1", "GCONTRIB2");
    expect(approved.status).toBe("approved");

    const executing = manager.beginExecution("sched-1", 1001n, "GEXEC");
    expect(executing.status).toBe("executing");
    expect(executing.snapshot?.recipients).toHaveLength(2);
    const totalAllocated = executing.snapshot!.recipients.reduce(
      (sum, r) => sum + r.amount,
      0n,
    );
    expect(totalAllocated).toBe(1001n);

    // Snapshot cannot be modified after execution begins
    expect(() =>
      manager.updateBeneficiaryShares("sched-1", { b1: 5000, b2: 5000 }, "GCREATOR"),
    ).toThrow(MultiBeneficiaryPayoutError);
  });

  it("handles beneficiary removal with redistribution and failed transfer retries", () => {
    const manager = new MultiBeneficiaryPayoutManager(
      () => new Date("2026-01-01T00:00:00.000Z"),
    );

    manager.createSchedule({
      scheduleId: "sched-2",
      campaignId: "camp-2",
      quorumRequired: 1,
      actor: "GCREATOR",
    });

    manager.enrollBeneficiary(
      "sched-2",
      { beneficiaryId: "b1", address: "GBEN1", label: "B1", shareBps: 5000 },
      "GCREATOR",
    );
    manager.enrollBeneficiary(
      "sched-2",
      { beneficiaryId: "b2", address: "GBEN2", label: "B2", shareBps: 3000 },
      "GCREATOR",
    );
    manager.enrollBeneficiary(
      "sched-2",
      { beneficiaryId: "b3", address: "GBEN3", label: "B3", shareBps: 2000 },
      "GCREATOR",
    );

    // Removing without conserving TOTAL_SHARE_BPS fails
    expect(() =>
      manager.removeBeneficiary("sched-2", "b3", {}, "GCREATOR"),
    ).toThrow(MultiBeneficiaryPayoutError);

    const afterRemove = manager.removeBeneficiary(
      "sched-2",
      "b3",
      { b1: 6000, b2: 4000 },
      "GCREATOR",
    );
    expect(
      afterRemove.beneficiaries.reduce((s, b) => s + b.shareBps, 0),
    ).toBe(TOTAL_SHARE_BPS);

    manager.submitApproval("sched-2", "GCONTRIB1");
    manager.beginExecution("sched-2", 10_000n, "GEXEC");

    manager.recordTransferResult(
      "sched-2",
      "b1",
      { success: true, txHash: "tx-1" },
      "GEXEC",
    );
    const partial = manager.recordTransferResult(
      "sched-2",
      "b2",
      { success: false, failureReason: "trustline_missing" },
      "GEXEC",
    );
    expect(partial.status).toBe("partially_failed");

    // Retry failed recipient
    const completed = manager.recordTransferResult(
      "sched-2",
      "b2",
      { success: true, txHash: "tx-2" },
      "GEXEC",
    );
    expect(completed.status).toBe("completed");
    expect(completed.auditLog.some((e) => e.action === "transfer_failed")).toBe(
      true,
    );
    expect(
      completed.auditLog.filter((e) => e.action === "transfer_succeeded"),
    ).toHaveLength(2);
  });
});
