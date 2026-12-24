/**
 * Multi-beneficiary campaign payouts with contributor approval (issue #340).
 *
 * Supports beneficiary enrollment, share changes, contributor approval quorum,
 * an immutable payout snapshot once execution begins, per-recipient transfer
 * tracking (including failed transfer attribution/retry), and full audit logs.
 */

export const MULTI_BENEFICIARY_PAYOUT_SCHEMA_VERSION = "1.0.0" as const;
export const TOTAL_SHARE_BPS = 10_000 as const;

export type MultiBeneficiaryPayoutErrorCode =
  | "INVALID_PAYOUT_INPUT"
  | "SCHEDULE_NOT_FOUND"
  | "DUPLICATE_SCHEDULE"
  | "BENEFICIARY_NOT_FOUND"
  | "DUPLICATE_BENEFICIARY"
  | "SHARE_CONSERVATION_VIOLATION"
  | "QUORUM_NOT_MET"
  | "SNAPSHOT_IMMUTABLE"
  | "INVALID_STATE_TRANSITION";

export class MultiBeneficiaryPayoutError extends Error {
  public readonly code: MultiBeneficiaryPayoutErrorCode;

  constructor(code: MultiBeneficiaryPayoutErrorCode, message: string) {
    super(message);
    this.name = "MultiBeneficiaryPayoutError";
    this.code = code;
  }
}

export function isMultiBeneficiaryPayoutError(
  err: unknown,
): err is MultiBeneficiaryPayoutError {
  return err instanceof MultiBeneficiaryPayoutError;
}

export type PayoutScheduleStatus =
  | "draft"
  | "approved"
  | "executing"
  | "completed"
  | "partially_failed";

export interface BeneficiaryEntry {
  readonly beneficiaryId: string;
  readonly address: string;
  readonly label: string;
  readonly shareBps: number;
  readonly enrolledAt: string;
  readonly enrolledBy: string;
}

export interface ContributorApproval {
  readonly contributorAddress: string;
  readonly approvedAt: string;
}

export type TransferStatus = "pending" | "succeeded" | "failed";

export interface PayoutSnapshotRecipient {
  readonly beneficiaryId: string;
  readonly address: string;
  readonly shareBps: number;
  readonly amount: bigint;
  readonly status: TransferStatus;
  readonly txHash?: string;
  readonly failureReason?: string;
  readonly attempts: number;
  readonly lastUpdatedAt?: string;
}

export interface PayoutSnapshot {
  readonly snapshotId: string;
  readonly frozenAt: string;
  readonly frozenBy: string;
  readonly totalPayoutAmount: bigint;
  readonly recipients: readonly PayoutSnapshotRecipient[];
}

export type PayoutAuditAction =
  | "schedule_created"
  | "beneficiary_enrolled"
  | "shares_updated"
  | "beneficiary_removed"
  | "contributor_approved"
  | "execution_started"
  | "transfer_succeeded"
  | "transfer_failed";

export interface PayoutAuditEntry {
  readonly action: PayoutAuditAction;
  readonly actor: string;
  readonly timestamp: string;
  readonly details: Readonly<Record<string, string | number>>;
}

export interface MultiBeneficiaryPayoutSchedule {
  readonly schemaVersion: typeof MULTI_BENEFICIARY_PAYOUT_SCHEMA_VERSION;
  readonly scheduleId: string;
  readonly campaignId: string;
  readonly version: number;
  readonly quorumRequired: number;
  readonly status: PayoutScheduleStatus;
  readonly beneficiaries: readonly BeneficiaryEntry[];
  readonly approvals: readonly ContributorApproval[];
  readonly snapshot?: PayoutSnapshot;
  readonly auditLog: readonly PayoutAuditEntry[];
}

export type PayoutClock = () => Date;

function assertMutable(schedule: MultiBeneficiaryPayoutSchedule): void {
  if (
    schedule.status === "executing" ||
    schedule.status === "completed" ||
    schedule.status === "partially_failed" ||
    schedule.snapshot !== undefined
  ) {
    throw new MultiBeneficiaryPayoutError(
      "SNAPSHOT_IMMUTABLE",
      `Payout schedule ${schedule.scheduleId} cannot be modified after execution begins`,
    );
  }
}

function assertTotalShareConservation(
  beneficiaries: readonly BeneficiaryEntry[],
): void {
  if (beneficiaries.length === 0) {
    throw new MultiBeneficiaryPayoutError(
      "SHARE_CONSERVATION_VIOLATION",
      "At least one beneficiary is required",
    );
  }
  let sum = 0;
  for (const b of beneficiaries) {
    if (!Number.isInteger(b.shareBps) || b.shareBps <= 0) {
      throw new MultiBeneficiaryPayoutError(
        "INVALID_PAYOUT_INPUT",
        `Beneficiary ${b.beneficiaryId} shareBps must be a positive integer`,
      );
    }
    sum += b.shareBps;
  }
  if (sum !== TOTAL_SHARE_BPS) {
    throw new MultiBeneficiaryPayoutError(
      "SHARE_CONSERVATION_VIOLATION",
      `Total beneficiary shareBps must equal ${TOTAL_SHARE_BPS}, got ${sum}`,
    );
  }
}

function computeRecipientAmounts(
  totalAmount: bigint,
  beneficiaries: readonly BeneficiaryEntry[],
): bigint[] {
  const shares: bigint[] = [];
  const remainders: { index: number; remainder: bigint }[] = [];
  let allocated = 0n;

  for (let i = 0; i < beneficiaries.length; i++) {
    const bps = BigInt(beneficiaries[i]!.shareBps);
    const numerator = totalAmount * bps;
    const floor = numerator / BigInt(TOTAL_SHARE_BPS);
    const remainder = numerator % BigInt(TOTAL_SHARE_BPS);
    shares.push(floor);
    remainders.push({ index: i, remainder });
    allocated += floor;
  }

  let leftover = totalAmount - allocated;
  remainders.sort((a, b) => {
    if (b.remainder > a.remainder) return 1;
    if (b.remainder < a.remainder) return -1;
    return a.index - b.index;
  });

  for (let i = 0; leftover > 0n && i < remainders.length; i++) {
    shares[remainders[i]!.index]! += 1n;
    leftover -= 1n;
  }

  return shares;
}

export class MultiBeneficiaryPayoutManager {
  private readonly schedules = new Map<string, MultiBeneficiaryPayoutSchedule>();
  private readonly clock: PayoutClock;

  constructor(clock: PayoutClock = () => new Date()) {
    this.clock = clock;
  }

  public createSchedule(input: {
    scheduleId: string;
    campaignId: string;
    quorumRequired: number;
    actor: string;
  }): MultiBeneficiaryPayoutSchedule {
    if (
      !input.scheduleId.trim() ||
      !input.campaignId.trim() ||
      !input.actor.trim()
    ) {
      throw new MultiBeneficiaryPayoutError(
        "INVALID_PAYOUT_INPUT",
        "scheduleId, campaignId, and actor are required",
      );
    }
    if (!Number.isInteger(input.quorumRequired) || input.quorumRequired <= 0) {
      throw new MultiBeneficiaryPayoutError(
        "INVALID_PAYOUT_INPUT",
        "quorumRequired must be a positive integer",
      );
    }
    if (this.schedules.has(input.scheduleId)) {
      throw new MultiBeneficiaryPayoutError(
        "DUPLICATE_SCHEDULE",
        `Schedule ${input.scheduleId} already exists`,
      );
    }

    const nowIso = this.clock().toISOString();
    const schedule: MultiBeneficiaryPayoutSchedule = {
      schemaVersion: MULTI_BENEFICIARY_PAYOUT_SCHEMA_VERSION,
      scheduleId: input.scheduleId,
      campaignId: input.campaignId,
      version: 1,
      quorumRequired: input.quorumRequired,
      status: "draft",
      beneficiaries: [],
      approvals: [],
      auditLog: [
        {
          action: "schedule_created",
          actor: input.actor,
          timestamp: nowIso,
          details: { quorumRequired: input.quorumRequired },
        },
      ],
    };

    this.schedules.set(schedule.scheduleId, schedule);
    return schedule;
  }

  public getSchedule(scheduleId: string): MultiBeneficiaryPayoutSchedule {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule) {
      throw new MultiBeneficiaryPayoutError(
        "SCHEDULE_NOT_FOUND",
        `Schedule ${scheduleId} not found`,
      );
    }
    return schedule;
  }

  public enrollBeneficiary(
    scheduleId: string,
    beneficiary: {
      beneficiaryId: string;
      address: string;
      label: string;
      shareBps: number;
    },
    actor: string,
  ): MultiBeneficiaryPayoutSchedule {
    const current = this.getSchedule(scheduleId);
    assertMutable(current);

    if (
      !beneficiary.beneficiaryId.trim() ||
      !beneficiary.address.trim() ||
      !beneficiary.label.trim() ||
      !actor.trim()
    ) {
      throw new MultiBeneficiaryPayoutError(
        "INVALID_PAYOUT_INPUT",
        "Beneficiary fields and actor are required",
      );
    }
    if (!Number.isInteger(beneficiary.shareBps) || beneficiary.shareBps <= 0) {
      throw new MultiBeneficiaryPayoutError(
        "INVALID_PAYOUT_INPUT",
        "shareBps must be a positive integer",
      );
    }
    if (
      current.beneficiaries.some(
        (b) => b.beneficiaryId === beneficiary.beneficiaryId,
      )
    ) {
      throw new MultiBeneficiaryPayoutError(
        "DUPLICATE_BENEFICIARY",
        `Beneficiary ${beneficiary.beneficiaryId} is already enrolled`,
      );
    }

    const nowIso = this.clock().toISOString();
    const entry: BeneficiaryEntry = {
      ...beneficiary,
      enrolledAt: nowIso,
      enrolledBy: actor,
    };

    // Changing beneficiaries invalidates prior approvals so contributors review the new split.
    const updated: MultiBeneficiaryPayoutSchedule = {
      ...current,
      version: current.version + 1,
      status: "draft",
      approvals: [],
      beneficiaries: [...current.beneficiaries, entry],
      auditLog: [
        ...current.auditLog,
        {
          action: "beneficiary_enrolled",
          actor,
          timestamp: nowIso,
          details: {
            beneficiaryId: beneficiary.beneficiaryId,
            shareBps: beneficiary.shareBps,
          },
        },
      ],
    };

    this.schedules.set(updated.scheduleId, updated);
    return updated;
  }

  public updateBeneficiaryShares(
    scheduleId: string,
    shareUpdates: Readonly<Record<string, number>>,
    actor: string,
  ): MultiBeneficiaryPayoutSchedule {
    const current = this.getSchedule(scheduleId);
    assertMutable(current);

    const nextBeneficiaries = current.beneficiaries.map((b) => {
      const updatedShare = shareUpdates[b.beneficiaryId];
      if (updatedShare === undefined) return b;
      return { ...b, shareBps: updatedShare };
    });

    for (const id of Object.keys(shareUpdates)) {
      if (!current.beneficiaries.some((b) => b.beneficiaryId === id)) {
        throw new MultiBeneficiaryPayoutError(
          "BENEFICIARY_NOT_FOUND",
          `Beneficiary ${id} not found`,
        );
      }
    }

    assertTotalShareConservation(nextBeneficiaries);

    const nowIso = this.clock().toISOString();
    const updated: MultiBeneficiaryPayoutSchedule = {
      ...current,
      version: current.version + 1,
      status: "draft",
      approvals: [],
      beneficiaries: nextBeneficiaries,
      auditLog: [
        ...current.auditLog,
        {
          action: "shares_updated",
          actor,
          timestamp: nowIso,
          details: { updatedCount: Object.keys(shareUpdates).length },
        },
      ],
    };

    this.schedules.set(updated.scheduleId, updated);
    return updated;
  }

  public removeBeneficiary(
    scheduleId: string,
    beneficiaryId: string,
    redistribution: Readonly<Record<string, number>>,
    actor: string,
  ): MultiBeneficiaryPayoutSchedule {
    const current = this.getSchedule(scheduleId);
    assertMutable(current);

    if (!current.beneficiaries.some((b) => b.beneficiaryId === beneficiaryId)) {
      throw new MultiBeneficiaryPayoutError(
        "BENEFICIARY_NOT_FOUND",
        `Beneficiary ${beneficiaryId} not found`,
      );
    }

    const remaining = current.beneficiaries
      .filter((b) => b.beneficiaryId !== beneficiaryId)
      .map((b) => {
        const nextShare = redistribution[b.beneficiaryId];
        return nextShare !== undefined ? { ...b, shareBps: nextShare } : b;
      });

    assertTotalShareConservation(remaining);

    const nowIso = this.clock().toISOString();
    const updated: MultiBeneficiaryPayoutSchedule = {
      ...current,
      version: current.version + 1,
      status: "draft",
      approvals: [],
      beneficiaries: remaining,
      auditLog: [
        ...current.auditLog,
        {
          action: "beneficiary_removed",
          actor,
          timestamp: nowIso,
          details: { beneficiaryId },
        },
      ],
    };

    this.schedules.set(updated.scheduleId, updated);
    return updated;
  }

  public submitApproval(
    scheduleId: string,
    contributorAddress: string,
  ): MultiBeneficiaryPayoutSchedule {
    const current = this.getSchedule(scheduleId);
    assertMutable(current);
    assertTotalShareConservation(current.beneficiaries);

    if (!contributorAddress.trim()) {
      throw new MultiBeneficiaryPayoutError(
        "INVALID_PAYOUT_INPUT",
        "contributorAddress is required",
      );
    }

    if (
      current.approvals.some((a) => a.contributorAddress === contributorAddress)
    ) {
      return current;
    }

    const nowIso = this.clock().toISOString();
    const nextApprovals: ContributorApproval[] = [
      ...current.approvals,
      { contributorAddress, approvedAt: nowIso },
    ];
    const nextStatus: PayoutScheduleStatus =
      nextApprovals.length >= current.quorumRequired ? "approved" : "draft";

    const updated: MultiBeneficiaryPayoutSchedule = {
      ...current,
      status: nextStatus,
      approvals: nextApprovals,
      auditLog: [
        ...current.auditLog,
        {
          action: "contributor_approved",
          actor: contributorAddress,
          timestamp: nowIso,
          details: {
            approvalCount: nextApprovals.length,
            quorumRequired: current.quorumRequired,
          },
        },
      ],
    };

    this.schedules.set(updated.scheduleId, updated);
    return updated;
  }

  public beginExecution(
    scheduleId: string,
    totalPayoutAmount: bigint,
    actor: string,
  ): MultiBeneficiaryPayoutSchedule {
    const current = this.getSchedule(scheduleId);
    assertMutable(current);

    if (current.status !== "approved") {
      throw new MultiBeneficiaryPayoutError(
        "QUORUM_NOT_MET",
        `Schedule ${scheduleId} requires ${current.quorumRequired} approvals (has ${current.approvals.length})`,
      );
    }
    if (totalPayoutAmount <= 0n) {
      throw new MultiBeneficiaryPayoutError(
        "INVALID_PAYOUT_INPUT",
        "totalPayoutAmount must be greater than zero",
      );
    }

    assertTotalShareConservation(current.beneficiaries);

    const amounts = computeRecipientAmounts(
      totalPayoutAmount,
      current.beneficiaries,
    );
    const nowIso = this.clock().toISOString();

    const snapshot: PayoutSnapshot = {
      snapshotId: `${scheduleId}-v${current.version}-snapshot`,
      frozenAt: nowIso,
      frozenBy: actor,
      totalPayoutAmount,
      recipients: current.beneficiaries.map((b, idx) => ({
        beneficiaryId: b.beneficiaryId,
        address: b.address,
        shareBps: b.shareBps,
        amount: amounts[idx]!,
        status: "pending",
        attempts: 0,
      })),
    };

    const updated: MultiBeneficiaryPayoutSchedule = {
      ...current,
      status: "executing",
      snapshot,
      auditLog: [
        ...current.auditLog,
        {
          action: "execution_started",
          actor,
          timestamp: nowIso,
          details: {
            snapshotId: snapshot.snapshotId,
            recipientCount: snapshot.recipients.length,
          },
        },
      ],
    };

    this.schedules.set(updated.scheduleId, updated);
    return updated;
  }

  public recordTransferResult(
    scheduleId: string,
    beneficiaryId: string,
    result: { success: boolean; txHash?: string; failureReason?: string },
    actor: string,
  ): MultiBeneficiaryPayoutSchedule {
    const current = this.getSchedule(scheduleId);
    if (!current.snapshot) {
      throw new MultiBeneficiaryPayoutError(
        "INVALID_STATE_TRANSITION",
        "Execution has not started for this schedule",
      );
    }

    const nowIso = this.clock().toISOString();
    let found = false;
    const nextRecipients: PayoutSnapshotRecipient[] =
      current.snapshot.recipients.map((r) => {
        if (r.beneficiaryId !== beneficiaryId) return r;
        found = true;
        if (r.status === "succeeded") {
          throw new MultiBeneficiaryPayoutError(
            "INVALID_STATE_TRANSITION",
            `Transfer for beneficiary ${beneficiaryId} already succeeded`,
          );
        }
        return {
          ...r,
          status: result.success ? "succeeded" : "failed",
          txHash: result.success ? result.txHash : r.txHash,
          failureReason: result.success
            ? undefined
            : (result.failureReason ?? "transfer_failed"),
          attempts: r.attempts + 1,
          lastUpdatedAt: nowIso,
        };
      });

    if (!found) {
      throw new MultiBeneficiaryPayoutError(
        "BENEFICIARY_NOT_FOUND",
        `Beneficiary ${beneficiaryId} not found in payout snapshot`,
      );
    }

    const allSucceeded = nextRecipients.every((r) => r.status === "succeeded");
    const anyFailed = nextRecipients.some((r) => r.status === "failed");
    const nextStatus: PayoutScheduleStatus = allSucceeded
      ? "completed"
      : anyFailed
        ? "partially_failed"
        : "executing";

    const updated: MultiBeneficiaryPayoutSchedule = {
      ...current,
      status: nextStatus,
      snapshot: {
        ...current.snapshot,
        recipients: nextRecipients,
      },
      auditLog: [
        ...current.auditLog,
        {
          action: result.success ? "transfer_succeeded" : "transfer_failed",
          actor,
          timestamp: nowIso,
          details: {
            beneficiaryId,
            ...(result.txHash ? { txHash: result.txHash } : {}),
            ...(result.failureReason
              ? { failureReason: result.failureReason }
              : {}),
          },
        },
      ],
    };

    this.schedules.set(updated.scheduleId, updated);
    return updated;
  }
}
