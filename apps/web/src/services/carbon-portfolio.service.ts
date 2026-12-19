/**
 * Carbon Portfolio Reporting Service — issue #353
 *
 * Shows users their acquired, available, and retired environmental units
 * without mixing them with campaign donation totals.
 *
 * Design
 * ------
 * CarbonPortfolioService is the single source of truth for a user's carbon
 * credit holdings. It is separate from CarbonCreditService (which handles
 * campaign-level issuance) so portfolio aggregates are never conflated with
 * campaign fundraising figures.
 *
 * Key concepts
 * - Holding:    a credit unit acquired from a specific campaign issuance,
 *               carrying registry, methodology, and vintage metadata.
 * - Trade event: an acquisition (buy/claim) or disposal (sell/transfer) that
 *               changes a holding's available balance.
 * - Retirement: a permanent, irreversible action that "uses" credits for a
 *               stated environmental purpose; retired units leave the available
 *               balance and move to a separate retirement ledger.
 *
 * Amounts are stored and computed as bigint minor units (7 dp, same scale as
 * the rest of the web app) to avoid float rounding.
 */

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

/** All recognised lifecycle states for a carbon credit holding. */
export const HOLDING_STATES = ["available", "retired", "transferred", "pending"] as const;
export type HoldingState = (typeof HOLDING_STATES)[number];

/** Supported carbon registries. */
export const CARBON_REGISTRIES = [
  "verra_vcs",
  "gold_standard",
  "fundable_mrv",
  "plan_vivo",
  "american_carbon_registry",
] as const;
export type CarbonRegistry = (typeof CARBON_REGISTRIES)[number];

export const AMOUNT_SCALE = 10_000_000n; // 7 decimal places — matches the rest of the app

// ---------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------

/** Metadata attached to a carbon credit holding. */
export interface CarbonHolding {
  /** Unique holding identifier. */
  id: string;
  /** Owner's Stellar address. */
  ownerAddress: string;
  /** Source campaign that generated the underlying issuance. */
  campaignId: string;
  /** Registry that issued / verified the underlying credit. */
  registry: CarbonRegistry;
  /**
   * Methodology used to generate the credit (e.g. "VM0007", "GS4GG").
   * Arbitrary string — the service does not validate methodology codes.
   */
  methodology: string;
  /** Calendar year the underlying carbon sequestration occurred. */
  vintage: number;
  /** Total units acquired (minor-unit bigint serialised as decimal string). */
  acquiredAmount: string;
  /** Units currently available (acquired minus retired minus transferred). */
  availableAmount: string;
  /** Units permanently retired. */
  retiredAmount: string;
  /** Units transferred out to another address. */
  transferredAmount: string;
  /** Current lifecycle state derived from amounts. */
  state: HoldingState;
  /** Unix ms timestamp when the holding was first recorded. */
  acquiredAt: number;
  /** Unix ms timestamp of the most recent state change. */
  updatedAt: number;
}

/** A single acquisition or disposal event. */
export type TradeEventType = "acquire" | "transfer_out" | "transfer_in";

export interface TradeEvent {
  id: string;
  holdingId: string;
  ownerAddress: string;
  eventType: TradeEventType;
  /** Amount moved in this event (always positive, minor-unit decimal string). */
  amount: string;
  /** Counterparty address (recipient for transfer_out, sender for transfer_in). */
  counterparty?: string;
  /** Stellar transaction hash. */
  txHash?: string;
  occurredAt: number;
}

/** A permanent retirement event. */
export interface RetirementEvent {
  id: string;
  holdingId: string;
  ownerAddress: string;
  /** Units retired (minor-unit decimal string). */
  amount: string;
  /** Stated purpose / beneficiary of the retirement. */
  beneficiary: string;
  /** Optional notes (e.g. offset project, compliance reference). */
  notes?: string;
  /** Stellar transaction hash. */
  txHash?: string;
  retiredAt: number;
}

// ---------------------------------------------------------------------------
// Aggregate view types
// ---------------------------------------------------------------------------

/** Portfolio totals grouped by a single dimension. */
export interface PortfolioBreakdown {
  /** The key for this group (e.g. a registry name, a vintage year). */
  key: string;
  acquiredAmount: string;
  availableAmount: string;
  retiredAmount: string;
  transferredAmount: string;
  holdingCount: number;
}

/** Full portfolio summary for one owner address. */
export interface PortfolioSummary {
  ownerAddress: string;
  /** Total acquired across all holdings. */
  totalAcquired: string;
  /** Total currently available (not retired or transferred). */
  totalAvailable: string;
  /** Total permanently retired. */
  totalRetired: string;
  /** Total transferred out. */
  totalTransferred: string;
  /** Number of distinct holdings. */
  holdingCount: number;
  /** Number of retirement events. */
  retirementCount: number;
  /** Breakdown by registry. */
  byRegistry: PortfolioBreakdown[];
  /** Breakdown by methodology. */
  byMethodology: PortfolioBreakdown[];
  /** Breakdown by vintage year. */
  byVintage: PortfolioBreakdown[];
  /** Breakdown by lifecycle state. */
  byState: PortfolioBreakdown[];
}

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export type CarbonPortfolioErrorCode =
  | "HOLDING_NOT_FOUND"
  | "INSUFFICIENT_BALANCE"
  | "ALREADY_RETIRED"
  | "INVALID_AMOUNT"
  | "INVALID_VINTAGE"
  | "UNKNOWN_REGISTRY"
  | "WRONG_OWNER";

export class CarbonPortfolioError extends Error {
  constructor(
    message: string,
    public readonly code: CarbonPortfolioErrorCode,
  ) {
    super(message);
    this.name = "CarbonPortfolioError";
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let _idCounter = 0;
function nextId(prefix: string): string {
  _idCounter += 1;
  return `${prefix}-${_idCounter}`;
}

/** Parse a decimal amount string to bigint minor units. Throws INVALID_AMOUNT. */
function parseBigInt(value: string, fieldName: string): bigint {
  if (!/^\d+(\.\d{1,7})?$/.test(value)) {
    throw new CarbonPortfolioError(
      `${fieldName} must be a non-negative decimal string with up to 7 decimal places`,
      "INVALID_AMOUNT",
    );
  }
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * AMOUNT_SCALE + BigInt(fraction.padEnd(7, "0"));
}

/** Format bigint minor units back to a decimal string (strip trailing zeros). */
function formatBigInt(units: bigint): string {
  const whole = units / AMOUNT_SCALE;
  const frac = (units % AMOUNT_SCALE).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function deriveState(holding: {
  acquiredAmount: bigint;
  availableAmount: bigint;
  retiredAmount: bigint;
  transferredAmount: bigint;
}): HoldingState {
  if (holding.availableAmount > 0n) return "available";
  if (holding.retiredAmount === holding.acquiredAmount) return "retired";
  if (holding.transferredAmount === holding.acquiredAmount) return "transferred";
  return "pending";
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface RecordHoldingInput {
  ownerAddress: string;
  campaignId: string;
  registry: CarbonRegistry;
  methodology: string;
  vintage: number;
  acquiredAmount: string;
  txHash?: string;
  now?: number;
}

export interface RetireInput {
  holdingId: string;
  amount: string;
  beneficiary: string;
  notes?: string;
  txHash?: string;
  now?: number;
}

export interface TransferOutInput {
  holdingId: string;
  amount: string;
  toAddress: string;
  txHash?: string;
  now?: number;
}

export class CarbonPortfolioService {
  private readonly holdings = new Map<string, {
    holding: CarbonHolding;
    acquiredBn: bigint;
    availableBn: bigint;
    retiredBn: bigint;
    transferredBn: bigint;
  }>();

  private readonly tradeEvents: TradeEvent[] = [];
  private readonly retirementEvents: RetirementEvent[] = [];

  // -------------------------------------------------------------------------
  // Mutations
  // -------------------------------------------------------------------------

  /**
   * Records a new carbon credit holding for an owner, arising from a campaign
   * issuance acquisition (claim, purchase from secondary market, etc.).
   */
  recordHolding(input: RecordHoldingInput): CarbonHolding {
    if (!input.ownerAddress?.trim()) {
      throw new CarbonPortfolioError("ownerAddress is required", "INVALID_AMOUNT");
    }
    if (!input.campaignId?.trim()) {
      throw new CarbonPortfolioError("campaignId is required", "INVALID_AMOUNT");
    }
    if (!(CARBON_REGISTRIES as readonly string[]).includes(input.registry)) {
      throw new CarbonPortfolioError(
        `Unknown registry "${input.registry}". Must be one of: ${CARBON_REGISTRIES.join(", ")}`,
        "UNKNOWN_REGISTRY",
      );
    }
    if (!Number.isInteger(input.vintage) || input.vintage < 1990 || input.vintage > 2100) {
      throw new CarbonPortfolioError(
        "vintage must be an integer year between 1990 and 2100",
        "INVALID_VINTAGE",
      );
    }

    const acquiredBn = parseBigInt(input.acquiredAmount, "acquiredAmount");
    if (acquiredBn <= 0n) {
      throw new CarbonPortfolioError("acquiredAmount must be greater than zero", "INVALID_AMOUNT");
    }

    const now = input.now ?? Date.now();
    const id = nextId("holding");
    const holding: CarbonHolding = {
      id,
      ownerAddress: input.ownerAddress.trim(),
      campaignId: input.campaignId.trim(),
      registry: input.registry,
      methodology: input.methodology?.trim() ?? "",
      vintage: input.vintage,
      acquiredAmount: formatBigInt(acquiredBn),
      availableAmount: formatBigInt(acquiredBn),
      retiredAmount: "0",
      transferredAmount: "0",
      state: "available",
      acquiredAt: now,
      updatedAt: now,
    };

    this.holdings.set(id, {
      holding,
      acquiredBn,
      availableBn: acquiredBn,
      retiredBn: 0n,
      transferredBn: 0n,
    });

    this.tradeEvents.push({
      id: nextId("trade"),
      holdingId: id,
      ownerAddress: holding.ownerAddress,
      eventType: "acquire",
      amount: formatBigInt(acquiredBn),
      txHash: input.txHash,
      occurredAt: now,
    });

    return { ...holding };
  }

  /**
   * Permanently retires units from a holding. Retired units are removed from
   * the available balance and cannot be un-retired. The retirement is recorded
   * with a beneficiary for audit purposes.
   */
  retireUnits(input: RetireInput): RetirementEvent {
    const entry = this.loadHolding(input.holdingId);
    const amountBn = parseBigInt(input.amount, "amount");

    if (amountBn <= 0n) {
      throw new CarbonPortfolioError("retirement amount must be greater than zero", "INVALID_AMOUNT");
    }
    if (amountBn > entry.availableBn) {
      throw new CarbonPortfolioError(
        `Insufficient available balance: requested ${input.amount}, available ${formatBigInt(entry.availableBn)}`,
        "INSUFFICIENT_BALANCE",
      );
    }
    if (!input.beneficiary?.trim()) {
      throw new CarbonPortfolioError("beneficiary is required for retirement", "INVALID_AMOUNT");
    }

    const now = input.now ?? Date.now();

    entry.availableBn -= amountBn;
    entry.retiredBn += amountBn;
    entry.holding.availableAmount = formatBigInt(entry.availableBn);
    entry.holding.retiredAmount = formatBigInt(entry.retiredBn);
    entry.holding.state = deriveState(entry);
    entry.holding.updatedAt = now;

    const event: RetirementEvent = {
      id: nextId("retire"),
      holdingId: input.holdingId,
      ownerAddress: entry.holding.ownerAddress,
      amount: formatBigInt(amountBn),
      beneficiary: input.beneficiary.trim(),
      notes: input.notes?.trim(),
      txHash: input.txHash,
      retiredAt: now,
    };
    this.retirementEvents.push(event);

    return { ...event };
  }

  /**
   * Transfers units out of a holding to another address. The transferred
   * amount is deducted from the available balance.
   */
  transferOut(input: TransferOutInput): TradeEvent {
    const entry = this.loadHolding(input.holdingId);
    const amountBn = parseBigInt(input.amount, "amount");

    if (amountBn <= 0n) {
      throw new CarbonPortfolioError("transfer amount must be greater than zero", "INVALID_AMOUNT");
    }
    if (amountBn > entry.availableBn) {
      throw new CarbonPortfolioError(
        `Insufficient available balance: requested ${input.amount}, available ${formatBigInt(entry.availableBn)}`,
        "INSUFFICIENT_BALANCE",
      );
    }
    if (!input.toAddress?.trim()) {
      throw new CarbonPortfolioError("toAddress is required for transfer", "INVALID_AMOUNT");
    }

    const now = input.now ?? Date.now();

    entry.availableBn -= amountBn;
    entry.transferredBn += amountBn;
    entry.holding.availableAmount = formatBigInt(entry.availableBn);
    entry.holding.transferredAmount = formatBigInt(entry.transferredBn);
    entry.holding.state = deriveState(entry);
    entry.holding.updatedAt = now;

    const event: TradeEvent = {
      id: nextId("trade"),
      holdingId: input.holdingId,
      ownerAddress: entry.holding.ownerAddress,
      eventType: "transfer_out",
      amount: formatBigInt(amountBn),
      counterparty: input.toAddress.trim(),
      txHash: input.txHash,
      occurredAt: now,
    };
    this.tradeEvents.push(event);

    return { ...event };
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /** Returns the current state of a single holding, or throws if not found. */
  getHolding(holdingId: string): CarbonHolding {
    return { ...this.loadHolding(holdingId).holding };
  }

  /** Returns all holdings for an owner, optionally filtered by state. */
  listHoldings(ownerAddress: string, stateFilter?: HoldingState): CarbonHolding[] {
    return [...this.holdings.values()]
      .filter(
        (e) =>
          e.holding.ownerAddress === ownerAddress.trim() &&
          (!stateFilter || e.holding.state === stateFilter),
      )
      .map((e) => ({ ...e.holding }));
  }

  /** Returns all trade events for an owner, newest first. */
  listTradeEvents(ownerAddress: string): TradeEvent[] {
    return this.tradeEvents
      .filter((ev) => ev.ownerAddress === ownerAddress.trim())
      .sort((a, b) => b.occurredAt - a.occurredAt)
      .map((ev) => ({ ...ev }));
  }

  /** Returns all retirement events for an owner, newest first. */
  listRetirementEvents(ownerAddress: string): RetirementEvent[] {
    return this.retirementEvents
      .filter((ev) => ev.ownerAddress === ownerAddress.trim())
      .sort((a, b) => b.retiredAt - a.retiredAt)
      .map((ev) => ({ ...ev }));
  }

  /**
   * Computes the full portfolio summary for an owner. Totals are reconciled
   * against the trade and retirement event ledgers so the summary is always
   * consistent with the event history.
   *
   * Aggregates holdings by registry, methodology, vintage, and state.
   */
  getPortfolioSummary(ownerAddress: string): PortfolioSummary {
    const owner = ownerAddress.trim();
    const entries = [...this.holdings.values()].filter(
      (e) => e.holding.ownerAddress === owner,
    );

    let totalAcquiredBn = 0n;
    let totalAvailableBn = 0n;
    let totalRetiredBn = 0n;
    let totalTransferredBn = 0n;

    // Dimension maps
    const byRegistry = new Map<string, { acq: bigint; avail: bigint; ret: bigint; xfer: bigint; count: number }>();
    const byMethodology = new Map<string, { acq: bigint; avail: bigint; ret: bigint; xfer: bigint; count: number }>();
    const byVintage = new Map<string, { acq: bigint; avail: bigint; ret: bigint; xfer: bigint; count: number }>();
    const byState = new Map<string, { acq: bigint; avail: bigint; ret: bigint; xfer: bigint; count: number }>();

    function accumulate(
      map: Map<string, { acq: bigint; avail: bigint; ret: bigint; xfer: bigint; count: number }>,
      key: string,
      e: { acquiredBn: bigint; availableBn: bigint; retiredBn: bigint; transferredBn: bigint },
    ) {
      const existing = map.get(key) ?? { acq: 0n, avail: 0n, ret: 0n, xfer: 0n, count: 0 };
      map.set(key, {
        acq: existing.acq + e.acquiredBn,
        avail: existing.avail + e.availableBn,
        ret: existing.ret + e.retiredBn,
        xfer: existing.xfer + e.transferredBn,
        count: existing.count + 1,
      });
    }

    for (const e of entries) {
      totalAcquiredBn += e.acquiredBn;
      totalAvailableBn += e.availableBn;
      totalRetiredBn += e.retiredBn;
      totalTransferredBn += e.transferredBn;

      accumulate(byRegistry, e.holding.registry, e);
      accumulate(byMethodology, e.holding.methodology, e);
      accumulate(byVintage, String(e.holding.vintage), e);
      accumulate(byState, e.holding.state, e);
    }

    // Reconcile against the event ledger
    const tradeTotal = this.tradeEvents
      .filter((ev) => ev.ownerAddress === owner && ev.eventType === "acquire")
      .reduce((sum, ev) => sum + parseBigInt(ev.amount, "amount"), 0n);

    const retireTotal = this.retirementEvents
      .filter((ev) => ev.ownerAddress === owner)
      .reduce((sum, ev) => sum + parseBigInt(ev.amount, "amount"), 0n);

    // Reconciliation: totalAcquired must equal the sum of all acquire events;
    // totalRetired must equal the sum of all retirement events.
    // These are invariant assertions — they will only fail if the service has
    // a bug. In production a discrepancy here should trigger an alert.
    if (tradeTotal !== totalAcquiredBn) {
      throw new CarbonPortfolioError(
        `Portfolio reconciliation failure: trade events sum to ${formatBigInt(tradeTotal)} but holdings sum to ${formatBigInt(totalAcquiredBn)}`,
        "INVALID_AMOUNT",
      );
    }
    if (retireTotal !== totalRetiredBn) {
      throw new CarbonPortfolioError(
        `Portfolio reconciliation failure: retirement events sum to ${formatBigInt(retireTotal)} but holdings sum to ${formatBigInt(totalRetiredBn)}`,
        "INVALID_AMOUNT",
      );
    }

    function toBreakdown(
      map: Map<string, { acq: bigint; avail: bigint; ret: bigint; xfer: bigint; count: number }>,
    ): PortfolioBreakdown[] {
      return [...map.entries()]
        .map(([key, v]) => ({
          key,
          acquiredAmount: formatBigInt(v.acq),
          availableAmount: formatBigInt(v.avail),
          retiredAmount: formatBigInt(v.ret),
          transferredAmount: formatBigInt(v.xfer),
          holdingCount: v.count,
        }))
        .sort((a, b) => a.key.localeCompare(b.key));
    }

    return {
      ownerAddress: owner,
      totalAcquired: formatBigInt(totalAcquiredBn),
      totalAvailable: formatBigInt(totalAvailableBn),
      totalRetired: formatBigInt(totalRetiredBn),
      totalTransferred: formatBigInt(totalTransferredBn),
      holdingCount: entries.length,
      retirementCount: this.retirementEvents.filter((ev) => ev.ownerAddress === owner).length,
      byRegistry: toBreakdown(byRegistry),
      byMethodology: toBreakdown(byMethodology),
      byVintage: toBreakdown(byVintage),
      byState: toBreakdown(byState),
    };
  }

  /** Resets all state. Used in tests. */
  reset(): void {
    this.holdings.clear();
    this.tradeEvents.length = 0;
    this.retirementEvents.length = 0;
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private loadHolding(holdingId: string) {
    const entry = this.holdings.get(holdingId);
    if (!entry) {
      throw new CarbonPortfolioError(
        `Holding "${holdingId}" not found`,
        "HOLDING_NOT_FOUND",
      );
    }
    return entry;
  }
}

// ---------------------------------------------------------------------------
// Module-level singleton
// ---------------------------------------------------------------------------

export const carbonPortfolioService = new CarbonPortfolioService();
