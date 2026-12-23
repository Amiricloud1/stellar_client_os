/**
 * Campaign budget plans with milestone-level variance tracking (issue #339).
 *
 * Stores versioned budget categories and milestone allocations with currency,
 * unit, source, and approval metadata, and reports planned, committed,
 * released, and evidenced amounts separately without treating estimates as
 * on-chain balances.
 */

export const CAMPAIGN_BUDGET_SCHEMA_VERSION = "1.0.0" as const;

export type CampaignBudgetErrorCode =
  | "INVALID_BUDGET_INPUT"
  | "BUDGET_NOT_FOUND"
  | "DUPLICATE_BUDGET"
  | "CATEGORY_NOT_FOUND"
  | "MILESTONE_ALLOCATION_NOT_FOUND"
  | "AMOUNT_EXCEEDS_LIMIT";

export class CampaignBudgetError extends Error {
  public readonly code: CampaignBudgetErrorCode;

  constructor(code: CampaignBudgetErrorCode, message: string) {
    super(message);
    this.name = "CampaignBudgetError";
    this.code = code;
  }
}

export function isCampaignBudgetError(
  err: unknown,
): err is CampaignBudgetError {
  return err instanceof CampaignBudgetError;
}

export type BudgetSource =
  | "creator_estimate"
  | "sponsor_approved"
  | "audited_revision";

export interface BudgetApprovalMetadata {
  readonly status: "draft" | "approved" | "superseded";
  readonly approvedBy?: string;
  readonly approvedAt?: string;
  readonly note?: string;
}

export interface BudgetCategory {
  readonly categoryId: string;
  readonly name: string;
  readonly description?: string;
  readonly plannedAmount: bigint;
}

export interface MilestoneBudgetAllocation {
  readonly milestoneId: string;
  readonly categoryId: string;
  readonly plannedAmount: bigint;
  readonly committedAmount: bigint;
  readonly releasedAmount: bigint;
  readonly evidencedAmount: bigint;
  readonly evidenceRefs: readonly string[];
}

export interface BudgetRevisionSnapshot {
  readonly version: number;
  readonly revisedAt: string;
  readonly revisedBy: string;
  readonly reason: string;
  readonly categories: readonly BudgetCategory[];
  readonly milestoneAllocations: readonly MilestoneBudgetAllocation[];
  readonly approval: BudgetApprovalMetadata;
}

export interface CampaignBudgetPlan {
  readonly schemaVersion: typeof CAMPAIGN_BUDGET_SCHEMA_VERSION;
  readonly planId: string;
  readonly campaignId: string;
  readonly version: number;
  readonly currency: string;
  readonly unit: string;
  readonly source: BudgetSource;
  readonly approval: BudgetApprovalMetadata;
  readonly categories: readonly BudgetCategory[];
  readonly milestoneAllocations: readonly MilestoneBudgetAllocation[];
  readonly revisionHistory: readonly BudgetRevisionSnapshot[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateBudgetPlanInput {
  readonly planId: string;
  readonly campaignId: string;
  readonly currency: string;
  readonly unit: string;
  readonly source: BudgetSource;
  readonly approval: BudgetApprovalMetadata;
  readonly categories: readonly BudgetCategory[];
  readonly milestoneAllocations: readonly {
    readonly milestoneId: string;
    readonly categoryId: string;
    readonly plannedAmount: bigint;
  }[];
}

export interface ReviseBudgetPlanInput {
  readonly planId: string;
  readonly revisedBy: string;
  readonly reason: string;
  readonly source?: BudgetSource;
  readonly approval?: BudgetApprovalMetadata;
  readonly categories: readonly BudgetCategory[];
  readonly milestoneAllocations: readonly {
    readonly milestoneId: string;
    readonly categoryId: string;
    readonly plannedAmount: bigint;
  }[];
}

export interface VarianceMetrics {
  readonly planned: bigint;
  readonly committed: bigint;
  readonly released: bigint;
  readonly evidenced: bigint;
  /** planned - committed (positive = under-committed, negative = over-committed). */
  readonly plannedVsCommittedVariance: bigint;
  /** planned - released (positive = remaining planned, negative = over-released). */
  readonly plannedVsReleasedVariance: bigint;
  /** released - evidenced (positive = unverified spend). */
  readonly releasedVsEvidencedVariance: bigint;
  /** Integer basis points (0..10000+) of released / planned. */
  readonly releaseUtilizationBps: number;
}

export interface MilestoneVarianceRow extends VarianceMetrics {
  readonly milestoneId: string;
  readonly categoryId: string;
}

export interface CategoryVarianceRow extends VarianceMetrics {
  readonly categoryId: string;
  readonly name: string;
}

export interface CampaignBudgetVarianceReport {
  readonly planId: string;
  readonly campaignId: string;
  readonly version: number;
  readonly currency: string;
  readonly unit: string;
  readonly totals: VarianceMetrics;
  readonly byCategory: readonly CategoryVarianceRow[];
  readonly byMilestone: readonly MilestoneVarianceRow[];
}

export type BudgetClock = () => Date;

/**
 * Deterministic largest-remainder pro-rata allocation so the sum of
 * allocated bigint shares always equals totalAmount exactly.
 */
export function allocateProRata(
  totalAmount: bigint,
  weights: readonly bigint[],
): bigint[] {
  if (totalAmount < 0n) {
    throw new CampaignBudgetError(
      "INVALID_BUDGET_INPUT",
      "totalAmount must be non-negative",
    );
  }
  if (weights.length === 0) {
    return [];
  }
  let weightSum = 0n;
  for (const w of weights) {
    if (w < 0n) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        "Allocation weights must be non-negative",
      );
    }
    weightSum += w;
  }
  if (weightSum === 0n) {
    throw new CampaignBudgetError(
      "INVALID_BUDGET_INPUT",
      "Sum of allocation weights must be greater than zero",
    );
  }

  const shares: bigint[] = [];
  const remainders: { index: number; remainder: bigint }[] = [];
  let allocated = 0n;

  for (let i = 0; i < weights.length; i++) {
    const numerator = totalAmount * weights[i]!;
    const floor = numerator / weightSum;
    const remainder = numerator % weightSum;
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

function computeVarianceMetrics(
  planned: bigint,
  committed: bigint,
  released: bigint,
  evidenced: bigint,
): VarianceMetrics {
  const releaseUtilizationBps =
    planned === 0n ? 0 : Number((released * 10_000n) / planned);

  return {
    planned,
    committed,
    released,
    evidenced,
    plannedVsCommittedVariance: planned - committed,
    plannedVsReleasedVariance: planned - released,
    releasedVsEvidencedVariance: released - evidenced,
    releaseUtilizationBps,
  };
}

function validateCategoriesAndAllocations(
  categories: readonly BudgetCategory[],
  allocations: readonly {
    milestoneId: string;
    categoryId: string;
    plannedAmount: bigint;
  }[],
): void {
  if (categories.length === 0) {
    throw new CampaignBudgetError(
      "INVALID_BUDGET_INPUT",
      "At least one budget category is required",
    );
  }

  const categoryMap = new Map<string, BudgetCategory>();
  for (const cat of categories) {
    if (!cat.categoryId.trim() || !cat.name.trim()) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        "Category ID and name are required",
      );
    }
    if (cat.plannedAmount < 0n) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        `Category ${cat.categoryId} plannedAmount must be non-negative`,
      );
    }
    if (categoryMap.has(cat.categoryId)) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        `Duplicate categoryId: ${cat.categoryId}`,
      );
    }
    categoryMap.set(cat.categoryId, cat);
  }

  const allocatedByCategory = new Map<string, bigint>();
  const seenPairs = new Set<string>();

  for (const alloc of allocations) {
    if (!alloc.milestoneId.trim()) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        "milestoneId is required for milestone allocations",
      );
    }
    if (!categoryMap.has(alloc.categoryId)) {
      throw new CampaignBudgetError(
        "CATEGORY_NOT_FOUND",
        `Unknown categoryId in milestone allocation: ${alloc.categoryId}`,
      );
    }
    if (alloc.plannedAmount < 0n) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        `Milestone allocation plannedAmount must be non-negative`,
      );
    }
    const pairKey = `${alloc.milestoneId}::${alloc.categoryId}`;
    if (seenPairs.has(pairKey)) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        `Duplicate milestone/category allocation: ${pairKey}`,
      );
    }
    seenPairs.add(pairKey);

    allocatedByCategory.set(
      alloc.categoryId,
      (allocatedByCategory.get(alloc.categoryId) ?? 0n) + alloc.plannedAmount,
    );
  }

  for (const [categoryId, sum] of allocatedByCategory.entries()) {
    const cat = categoryMap.get(categoryId)!;
    if (sum > cat.plannedAmount) {
      throw new CampaignBudgetError(
        "AMOUNT_EXCEEDS_LIMIT",
        `Milestone allocations for category ${categoryId} (${sum}) exceed category plannedAmount (${cat.plannedAmount})`,
      );
    }
  }
}

export class CampaignBudgetManager {
  private readonly plans = new Map<string, CampaignBudgetPlan>();
  private readonly clock: BudgetClock;

  constructor(clock: BudgetClock = () => new Date()) {
    this.clock = clock;
  }

  public createBudgetPlan(input: CreateBudgetPlanInput): CampaignBudgetPlan {
    if (
      !input.planId.trim() ||
      !input.campaignId.trim() ||
      !input.currency.trim() ||
      !input.unit.trim()
    ) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        "planId, campaignId, currency, and unit are required",
      );
    }
    if (this.plans.has(input.planId)) {
      throw new CampaignBudgetError(
        "DUPLICATE_BUDGET",
        `Budget plan ${input.planId} already exists`,
      );
    }

    validateCategoriesAndAllocations(
      input.categories,
      input.milestoneAllocations,
    );

    const nowIso = this.clock().toISOString();
    const plan: CampaignBudgetPlan = {
      schemaVersion: CAMPAIGN_BUDGET_SCHEMA_VERSION,
      planId: input.planId,
      campaignId: input.campaignId,
      version: 1,
      currency: input.currency,
      unit: input.unit,
      source: input.source,
      approval: { ...input.approval },
      categories: input.categories.map((c) => ({ ...c })),
      milestoneAllocations: input.milestoneAllocations.map((a) => ({
        milestoneId: a.milestoneId,
        categoryId: a.categoryId,
        plannedAmount: a.plannedAmount,
        committedAmount: 0n,
        releasedAmount: 0n,
        evidencedAmount: 0n,
        evidenceRefs: [],
      })),
      revisionHistory: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.plans.set(plan.planId, plan);
    return plan;
  }

  public getBudgetPlan(planId: string): CampaignBudgetPlan {
    const plan = this.plans.get(planId);
    if (!plan) {
      throw new CampaignBudgetError(
        "BUDGET_NOT_FOUND",
        `Budget plan ${planId} not found`,
      );
    }
    return plan;
  }

  public reviseBudgetPlan(input: ReviseBudgetPlanInput): CampaignBudgetPlan {
    const current = this.getBudgetPlan(input.planId);
    if (!input.revisedBy.trim() || !input.reason.trim()) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        "revisedBy and reason are required for budget revisions",
      );
    }

    validateCategoriesAndAllocations(
      input.categories,
      input.milestoneAllocations,
    );

    const nowIso = this.clock().toISOString();
    const snapshot: BudgetRevisionSnapshot = {
      version: current.version,
      revisedAt: nowIso,
      revisedBy: input.revisedBy,
      reason: input.reason,
      categories: current.categories,
      milestoneAllocations: current.milestoneAllocations,
      approval: current.approval,
    };

    // Carry forward already committed/released/evidenced amounts for matching milestone/category pairs.
    const prevByKey = new Map<string, MilestoneBudgetAllocation>();
    for (const alloc of current.milestoneAllocations) {
      prevByKey.set(`${alloc.milestoneId}::${alloc.categoryId}`, alloc);
    }

    const nextAllocations: MilestoneBudgetAllocation[] =
      input.milestoneAllocations.map((a) => {
        const prev = prevByKey.get(`${a.milestoneId}::${a.categoryId}`);
        return {
          milestoneId: a.milestoneId,
          categoryId: a.categoryId,
          plannedAmount: a.plannedAmount,
          committedAmount: prev?.committedAmount ?? 0n,
          releasedAmount: prev?.releasedAmount ?? 0n,
          evidencedAmount: prev?.evidencedAmount ?? 0n,
          evidenceRefs: prev ? [...prev.evidenceRefs] : [],
        };
      });

    const updated: CampaignBudgetPlan = {
      ...current,
      version: current.version + 1,
      source: input.source ?? current.source,
      approval: input.approval ? { ...input.approval } : current.approval,
      categories: input.categories.map((c) => ({ ...c })),
      milestoneAllocations: nextAllocations,
      revisionHistory: [...current.revisionHistory, snapshot],
      updatedAt: nowIso,
    };

    this.plans.set(updated.planId, updated);
    return updated;
  }

  public recordCommitment(
    planId: string,
    milestoneId: string,
    categoryId: string,
    amount: bigint,
  ): CampaignBudgetPlan {
    return this.updateAllocation(
      planId,
      milestoneId,
      categoryId,
      amount,
      (alloc) => ({
        ...alloc,
        committedAmount: alloc.committedAmount + amount,
      }),
    );
  }

  public recordRelease(
    planId: string,
    milestoneId: string,
    categoryId: string,
    amount: bigint,
  ): CampaignBudgetPlan {
    return this.updateAllocation(
      planId,
      milestoneId,
      categoryId,
      amount,
      (alloc) => ({
        ...alloc,
        releasedAmount: alloc.releasedAmount + amount,
      }),
    );
  }

  public recordEvidence(
    planId: string,
    milestoneId: string,
    categoryId: string,
    amount: bigint,
    evidenceRef: string,
  ): CampaignBudgetPlan {
    if (!evidenceRef.trim()) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        "evidenceRef is required",
      );
    }
    return this.updateAllocation(
      planId,
      milestoneId,
      categoryId,
      amount,
      (alloc) => {
        const nextEvidenced = alloc.evidencedAmount + amount;
        if (nextEvidenced > alloc.releasedAmount) {
          throw new CampaignBudgetError(
            "AMOUNT_EXCEEDS_LIMIT",
            "Evidenced amount cannot exceed released amount",
          );
        }
        return {
          ...alloc,
          evidencedAmount: nextEvidenced,
          evidenceRefs: [...alloc.evidenceRefs, evidenceRef],
        };
      },
    );
  }

  public getVarianceReport(planId: string): CampaignBudgetVarianceReport {
    const plan = this.getBudgetPlan(planId);

    let totalPlanned = 0n;
    let totalCommitted = 0n;
    let totalReleased = 0n;
    let totalEvidenced = 0n;

    const byMilestone: MilestoneVarianceRow[] = plan.milestoneAllocations.map(
      (a) => {
        totalPlanned += a.plannedAmount;
        totalCommitted += a.committedAmount;
        totalReleased += a.releasedAmount;
        totalEvidenced += a.evidencedAmount;
        return {
          milestoneId: a.milestoneId,
          categoryId: a.categoryId,
          ...computeVarianceMetrics(
            a.plannedAmount,
            a.committedAmount,
            a.releasedAmount,
            a.evidencedAmount,
          ),
        };
      },
    );

    const byCategory: CategoryVarianceRow[] = plan.categories.map((cat) => {
      let committed = 0n;
      let released = 0n;
      let evidenced = 0n;
      for (const a of plan.milestoneAllocations) {
        if (a.categoryId === cat.categoryId) {
          committed += a.committedAmount;
          released += a.releasedAmount;
          evidenced += a.evidencedAmount;
        }
      }
      return {
        categoryId: cat.categoryId,
        name: cat.name,
        ...computeVarianceMetrics(
          cat.plannedAmount,
          committed,
          released,
          evidenced,
        ),
      };
    });

    return {
      planId: plan.planId,
      campaignId: plan.campaignId,
      version: plan.version,
      currency: plan.currency,
      unit: plan.unit,
      totals: computeVarianceMetrics(
        totalPlanned,
        totalCommitted,
        totalReleased,
        totalEvidenced,
      ),
      byCategory,
      byMilestone,
    };
  }

  private updateAllocation(
    planId: string,
    milestoneId: string,
    categoryId: string,
    amount: bigint,
    updater: (alloc: MilestoneBudgetAllocation) => MilestoneBudgetAllocation,
  ): CampaignBudgetPlan {
    if (amount <= 0n) {
      throw new CampaignBudgetError(
        "INVALID_BUDGET_INPUT",
        "Amount must be greater than zero",
      );
    }

    const plan = this.getBudgetPlan(planId);
    let found = false;
    const nextAllocations = plan.milestoneAllocations.map((alloc) => {
      if (alloc.milestoneId === milestoneId && alloc.categoryId === categoryId) {
        found = true;
        return updater(alloc);
      }
      return alloc;
    });

    if (!found) {
      throw new CampaignBudgetError(
        "MILESTONE_ALLOCATION_NOT_FOUND",
        `Allocation not found for milestone ${milestoneId} and category ${categoryId}`,
      );
    }

    const updated: CampaignBudgetPlan = {
      ...plan,
      milestoneAllocations: nextAllocations,
      updatedAt: this.clock().toISOString(),
    };
    this.plans.set(updated.planId, updated);
    return updated;
  }
}
