/**
 * Campaign Carbon Credit Secondary Market (v1) + settlement escrow (issue #351).
 *
 * Sponsors earn carbon credits (1 credit = 1 tonne CO2e) when a campaign's
 * impact is verified. Sellers list credits for sale; listing moves quantity from
 * available balance into listing escrow. Buyers authorize a purchase which moves
 * credits into a trade settlement escrow (separating payment authorization from
 * final delivery). Delivery is confirmed only with proof-of-transfer before the
 * deadline; cancellation/refund is allowed only by policy and never after delivery.
 *
 * Invariants:
 * - credits are fungible only within (holder, campaign)
 * - available + listingEscrowed + settlementEscrowed == issued - retired (per holding)
 * - a trade settles credits exactly once; duplicate delivery/refund is rejected
 * - refunds/cancellations cannot occur after delivery confirmation
 */

import { randomUUID } from "crypto";
import { applyBps, formatAmount, parseAmount } from "@/lib/decimal-amount";

/** Platform fee taken from each trade's gross price: 250 bps = 2.5%. */
export const PLATFORM_FEE_BPS = 250;
/** Default window to provide delivery proof after payment authorization. */
export const DEFAULT_DELIVERY_DEADLINE_MS = 24 * 60 * 60 * 1000;

export interface CreditBalance {
  holder: string;
  campaignId: string;
  available: number;
  /** Credits reserved by open listings. */
  escrowed: number;
  /** Credits reserved in authorized-but-not-delivered trades. */
  settlementEscrowed: number;
}

export type ListingStatus = "open" | "filled" | "cancelled";

export interface CreditListing {
  id: string;
  seller: string;
  campaignId: string;
  vintage: number;
  quantity: number;
  remaining: number;
  pricePerCredit: string;
  asset: string;
  status: ListingStatus;
  createdAt: string;
  updatedAt: string;
}

export type TradeSettlementStatus =
  | "payment_authorized"
  | "delivery_confirmed"
  | "settled"
  | "cancelled"
  | "refunded"
  | "expired";

export interface DeliveryProof {
  provider: string;
  reference: string;
  proofHash: string;
  submittedAt: string;
  metadata?: Record<string, string>;
}

export interface CreditTrade {
  id: string;
  listingId: string;
  campaignId: string;
  seller: string;
  buyer: string;
  quantity: number;
  pricePerCredit: string;
  asset: string;
  grossAmount: string;
  platformFee: string;
  sellerProceeds: string;
  status: TradeSettlementStatus;
  paymentAuthorizedAt: string;
  deliveryDeadlineAt: string;
  paymentReference?: string;
  deliveryProof?: DeliveryProof;
  deliveredAt?: string;
  settledAt?: string;
  cancelledAt?: string;
  refundedAt?: string;
  resolutionReason?: string;
  /** Back-compat alias for paymentAuthorizedAt. */
  executedAt: string;
}

export interface IssueCreditsInput {
  campaignId: string;
  holder: string;
  quantity: number;
  vintage: number;
}

export interface CreateListingInput {
  seller: string;
  campaignId: string;
  quantity: number;
  pricePerCredit: string;
  asset: string;
}

export interface ListingFilter {
  campaignId?: string;
  seller?: string;
  status?: ListingStatus;
}

export interface PurchaseInput {
  listingId: string;
  buyer: string;
  quantity: number;
  paymentReference: string;
  /** Optional override for deterministic tests/policies; defaults to service deadline window. */
  deliveryDeadlineAt?: string;
}

export interface ConfirmDeliveryInput {
  tradeId: string;
  actor: string;
  proof: Omit<DeliveryProof, "submittedAt"> & { submittedAt?: string };
}

export interface ResolveTradeInput {
  tradeId: string;
  actor: string;
  reason: string;
}

export type CarbonMarketErrorCode =
  | "INVALID_INPUT"
  | "INSUFFICIENT_CREDITS"
  | "LISTING_NOT_FOUND"
  | "LISTING_NOT_OPEN"
  | "NOT_LISTING_OWNER"
  | "SELF_TRADE"
  | "INSUFFICIENT_LISTING_QUANTITY"
  | "TRADE_NOT_FOUND"
  | "NOT_TRADE_PARTICIPANT"
  | "INVALID_TRADE_STATE"
  | "DELIVERY_PROOF_REQUIRED"
  | "DUPLICATE_DELIVERY_NOTICE"
  | "DELIVERY_DEADLINE_PASSED"
  | "DELIVERY_DEADLINE_NOT_REACHED"
  | "REFUND_NOT_ALLOWED"
  | "RECONCILIATION_MISMATCH";

export class CarbonMarketError extends Error {
  constructor(message: string, public readonly code: CarbonMarketErrorCode) {
    super(message);
    this.name = "CarbonMarketError";
  }
}

function assertQuantity(quantity: number): void {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new CarbonMarketError("quantity must be a positive whole number of credits", "INVALID_INPUT");
  }
}

function assertNonEmpty(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CarbonMarketError(`${field} is required`, "INVALID_INPUT");
  }
  return value.trim();
}

function parseIsoDate(value: string, field: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new CarbonMarketError(`${field} must be an ISO date`, "INVALID_INPUT");
  return ms;
}

interface Holding {
  available: number;
  escrowed: number;
  settlementEscrowed: number;
  /** Most recent vintage issued for this holding; listings inherit it. */
  vintage: number;
}

export interface TradeReconciliation {
  tradeId: string;
  ok: boolean;
  issues: string[];
  holding: CreditBalance;
  trade: CreditTrade;
}

export class CarbonCreditMarketService {
  private readonly holdings = new Map<string, Holding>();
  private readonly listings = new Map<string, CreditListing>();
  private readonly trades: CreditTrade[] = [];
  private readonly tradesById = new Map<string, CreditTrade>();

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly deliveryDeadlineMs: number = DEFAULT_DELIVERY_DEADLINE_MS,
  ) {}

  /** Credits a holder with credits earned from a verified campaign. */
  issueCredits(input: IssueCreditsInput): CreditBalance {
    assertQuantity(input.quantity);
    if (!input.campaignId) throw new CarbonMarketError("campaignId is required", "INVALID_INPUT");
    if (!Number.isInteger(input.vintage) || input.vintage < 2000 || input.vintage > 2100) {
      throw new CarbonMarketError("vintage must be a calendar year", "INVALID_INPUT");
    }
    const holding = this.holding(input.holder, input.campaignId);
    holding.available += input.quantity;
    holding.vintage = Math.max(holding.vintage, input.vintage);
    return this.toBalance(input.holder, input.campaignId, holding);
  }

  getBalances(holder: string): CreditBalance[] {
    const prefix = `${holder}:`;
    return [...this.holdings.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, holding]) => this.toBalance(holder, key.slice(prefix.length), holding));
  }

  createListing(input: CreateListingInput): CreditListing {
    assertQuantity(input.quantity);
    let price: bigint;
    try {
      price = parseAmount(input.pricePerCredit);
    } catch {
      throw new CarbonMarketError("pricePerCredit must be a decimal amount", "INVALID_INPUT");
    }
    if (price <= 0n) throw new CarbonMarketError("pricePerCredit must be greater than zero", "INVALID_INPUT");

    const holding = this.holdings.get(this.key(input.seller, input.campaignId));
    if (!holding || holding.available < input.quantity) {
      throw new CarbonMarketError("Not enough available credits to list", "INSUFFICIENT_CREDITS");
    }

    holding.available -= input.quantity;
    holding.escrowed += input.quantity;

    const timestamp = this.now().toISOString();
    const listing: CreditListing = {
      id: randomUUID(),
      seller: input.seller,
      campaignId: input.campaignId,
      vintage: holding.vintage,
      quantity: input.quantity,
      remaining: input.quantity,
      pricePerCredit: formatAmount(price),
      asset: input.asset,
      status: "open",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.listings.set(listing.id, listing);
    return listing;
  }

  getListing(listingId: string): CreditListing {
    const listing = this.listings.get(listingId);
    if (!listing) throw new CarbonMarketError("Listing not found", "LISTING_NOT_FOUND");
    return listing;
  }

  /** Lists matching listings; open ones are sorted cheapest first. */
  listListings(filter: ListingFilter = {}): CreditListing[] {
    return [...this.listings.values()]
      .filter(
        (l) =>
          (!filter.campaignId || l.campaignId === filter.campaignId) &&
          (!filter.seller || l.seller === filter.seller) &&
          (!filter.status || l.status === filter.status),
      )
      .sort((a, b) => {
        const byPrice = parseAmount(a.pricePerCredit) - parseAmount(b.pricePerCredit);
        return byPrice === 0n ? a.createdAt.localeCompare(b.createdAt) : byPrice < 0n ? -1 : 1;
      });
  }

  cancelListing(listingId: string, seller: string): CreditListing {
    const listing = this.getListing(listingId);
    if (listing.seller !== seller) {
      throw new CarbonMarketError("Only the seller can cancel this listing", "NOT_LISTING_OWNER");
    }
    if (listing.status !== "open") {
      throw new CarbonMarketError("Listing is no longer open", "LISTING_NOT_OPEN");
    }
    const holding = this.holding(listing.seller, listing.campaignId);
    holding.escrowed -= listing.remaining;
    holding.available += listing.remaining;

    listing.remaining = 0;
    listing.status = "cancelled";
    listing.updatedAt = this.now().toISOString();
    return listing;
  }

  /**
   * Authorizes a purchase and escrows credits for settlement. Credits are NOT
   * delivered to the buyer until delivery proof is confirmed.
   */
  purchase(listingId: string, buyer: string, quantity: number, paymentReference = "legacy"): CreditTrade {
    return this.authorizePurchase({ listingId, buyer, quantity, paymentReference });
  }

  authorizePurchase(input: PurchaseInput): CreditTrade {
    assertQuantity(input.quantity);
    const paymentReference = assertNonEmpty(input.paymentReference, "paymentReference");
    const listing = this.getListing(input.listingId);
    if (listing.status !== "open") {
      throw new CarbonMarketError("Listing is no longer open", "LISTING_NOT_OPEN");
    }
    if (listing.seller === input.buyer) {
      throw new CarbonMarketError("Sellers cannot buy their own listing", "SELF_TRADE");
    }
    if (input.quantity > listing.remaining) {
      throw new CarbonMarketError(
        `Only ${listing.remaining} credits remain on this listing`,
        "INSUFFICIENT_LISTING_QUANTITY",
      );
    }

    const now = this.now();
    const nowIso = now.toISOString();
    const deadlineIso = input.deliveryDeadlineAt
      ? new Date(parseIsoDate(input.deliveryDeadlineAt, "deliveryDeadlineAt")).toISOString()
      : new Date(now.getTime() + this.deliveryDeadlineMs).toISOString();
    if (Date.parse(deadlineIso) <= now.getTime()) {
      throw new CarbonMarketError("deliveryDeadlineAt must be in the future", "INVALID_INPUT");
    }

    const gross = parseAmount(listing.pricePerCredit) * BigInt(input.quantity);
    const fee = applyBps(gross, PLATFORM_FEE_BPS);

    const sellerHolding = this.holding(listing.seller, listing.campaignId);
    if (sellerHolding.escrowed < input.quantity) {
      throw new CarbonMarketError("Listing escrow is insufficient for purchase", "RECONCILIATION_MISMATCH");
    }
    // Move credits from listing escrow into settlement escrow pending delivery.
    sellerHolding.escrowed -= input.quantity;
    sellerHolding.settlementEscrowed += input.quantity;

    listing.remaining -= input.quantity;
    listing.updatedAt = nowIso;
    if (listing.remaining === 0) listing.status = "filled";

    const trade: CreditTrade = {
      id: randomUUID(),
      listingId: listing.id,
      campaignId: listing.campaignId,
      seller: listing.seller,
      buyer: input.buyer,
      quantity: input.quantity,
      pricePerCredit: listing.pricePerCredit,
      asset: listing.asset,
      grossAmount: formatAmount(gross),
      platformFee: formatAmount(fee),
      sellerProceeds: formatAmount(gross - fee),
      status: "payment_authorized",
      paymentAuthorizedAt: nowIso,
      deliveryDeadlineAt: deadlineIso,
      paymentReference,
      executedAt: nowIso,
    };
    this.trades.push(trade);
    this.tradesById.set(trade.id, trade);
    return trade;
  }

  getTrade(tradeId: string): CreditTrade {
    const trade = this.tradesById.get(tradeId);
    if (!trade) throw new CarbonMarketError("Trade not found", "TRADE_NOT_FOUND");
    return trade;
  }

  /**
   * Confirms delivery with proof of transfer and settles credits to the buyer.
   * Duplicate notices are rejected deterministically.
   */
  confirmDelivery(input: ConfirmDeliveryInput): CreditTrade {
    const trade = this.getTrade(input.tradeId);
    if (input.actor !== trade.seller && input.actor !== trade.buyer) {
      throw new CarbonMarketError("Only trade participants can confirm delivery", "NOT_TRADE_PARTICIPANT");
    }
    if (trade.status === "delivery_confirmed" || trade.status === "settled") {
      throw new CarbonMarketError("Delivery has already been confirmed for this trade", "DUPLICATE_DELIVERY_NOTICE");
    }
    if (trade.status !== "payment_authorized") {
      throw new CarbonMarketError(`Trade cannot be delivered from status ${trade.status}`, "INVALID_TRADE_STATE");
    }
    const now = this.now();
    if (now.getTime() > Date.parse(trade.deliveryDeadlineAt)) {
      throw new CarbonMarketError("Delivery deadline has passed; trade must be cancelled/refunded", "DELIVERY_DEADLINE_PASSED");
    }

    const proof: DeliveryProof = {
      provider: assertNonEmpty(input.proof.provider, "proof.provider"),
      reference: assertNonEmpty(input.proof.reference, "proof.reference"),
      proofHash: assertNonEmpty(input.proof.proofHash, "proof.proofHash"),
      submittedAt: input.proof.submittedAt
        ? new Date(parseIsoDate(input.proof.submittedAt, "proof.submittedAt")).toISOString()
        : now.toISOString(),
      ...(input.proof.metadata ? { metadata: input.proof.metadata } : {}),
    };

    const sellerHolding = this.holding(trade.seller, trade.campaignId);
    if (sellerHolding.settlementEscrowed < trade.quantity) {
      throw new CarbonMarketError("Settlement escrow is insufficient for delivery", "RECONCILIATION_MISMATCH");
    }
    sellerHolding.settlementEscrowed -= trade.quantity;
    const buyerHolding = this.holding(trade.buyer, trade.campaignId);
    buyerHolding.available += trade.quantity;
    buyerHolding.vintage = Math.max(buyerHolding.vintage, this.listingVintage(trade.listingId));

    trade.deliveryProof = proof;
    trade.deliveredAt = now.toISOString();
    trade.settledAt = trade.deliveredAt;
    trade.status = "settled";
    return trade;
  }

  /**
   * Cancels an authorized trade and refunds escrowed credits to the seller.
   * Allowed only before delivery and only by buyer (anytime before delivery) or
   * seller after the delivery deadline.
   */
  cancelTrade(input: ResolveTradeInput): CreditTrade {
    const trade = this.getTrade(input.tradeId);
    if (input.actor !== trade.seller && input.actor !== trade.buyer) {
      throw new CarbonMarketError("Only trade participants can cancel a trade", "NOT_TRADE_PARTICIPANT");
    }
    if (trade.status === "delivery_confirmed" || trade.status === "settled") {
      throw new CarbonMarketError("Delivered trades cannot be cancelled or refunded", "REFUND_NOT_ALLOWED");
    }
    if (trade.status === "cancelled" || trade.status === "refunded" || trade.status === "expired") {
      throw new CarbonMarketError(`Trade is already ${trade.status}`, "INVALID_TRADE_STATE");
    }
    if (trade.status !== "payment_authorized") {
      throw new CarbonMarketError(`Trade cannot be cancelled from status ${trade.status}`, "INVALID_TRADE_STATE");
    }

    const now = this.now();
    const deadlinePassed = now.getTime() > Date.parse(trade.deliveryDeadlineAt);
    if (input.actor === trade.seller && !deadlinePassed) {
      throw new CarbonMarketError("Seller cannot cancel before delivery deadline", "DELIVERY_DEADLINE_NOT_REACHED");
    }

    this.refundTradeToSeller(trade, assertNonEmpty(input.reason, "reason"), now.toISOString(), deadlinePassed ? "expired" : "cancelled");
    return trade;
  }

  /** Marks an overdue authorized trade as expired/refunded. Deterministic and idempotent-safe via state checks. */
  expireTrade(tradeId: string, reason = "delivery deadline passed"): CreditTrade {
    const trade = this.getTrade(tradeId);
    if (trade.status === "settled" || trade.status === "delivery_confirmed") {
      throw new CarbonMarketError("Delivered trades cannot expire", "INVALID_TRADE_STATE");
    }
    if (trade.status === "cancelled" || trade.status === "refunded" || trade.status === "expired") {
      return trade;
    }
    const now = this.now();
    if (now.getTime() <= Date.parse(trade.deliveryDeadlineAt)) {
      throw new CarbonMarketError("Delivery deadline has not passed", "DELIVERY_DEADLINE_NOT_REACHED");
    }
    this.refundTradeToSeller(trade, assertNonEmpty(reason, "reason"), now.toISOString(), "expired");
    return trade;
  }

  reconcileTrade(tradeId: string): TradeReconciliation {
    const trade = this.getTrade(tradeId);
    const issues: string[] = [];
    const sellerHolding = this.holding(trade.seller, trade.campaignId);
    const buyerHolding = this.holding(trade.buyer, trade.campaignId);

    if (parseAmount(trade.grossAmount) !== parseAmount(trade.pricePerCredit) * BigInt(trade.quantity)) {
      issues.push("gross amount does not match quantity * unit price");
    }
    const expectedFee = applyBps(parseAmount(trade.grossAmount), PLATFORM_FEE_BPS);
    if (parseAmount(trade.platformFee) !== expectedFee) issues.push("platform fee mismatch");
    if (parseAmount(trade.sellerProceeds) !== parseAmount(trade.grossAmount) - expectedFee) {
      issues.push("seller proceeds mismatch");
    }
    if ((trade.status === "settled") && !trade.deliveryProof) issues.push("settled trade missing delivery proof");
    if ((trade.status === "settled") && !trade.settledAt) issues.push("settled trade missing settlement timestamp");
    if ((trade.status === "cancelled" || trade.status === "refunded" || trade.status === "expired") && !trade.resolutionReason) {
      issues.push("resolved trade missing reason");
    }
    if (trade.status === "payment_authorized") {
      // Credits must still be in seller settlement escrow.
      if (sellerHolding.settlementEscrowed < 0) issues.push("negative seller settlement escrow");
    }
    if (trade.status === "settled" && buyerHolding.available < 0) issues.push("negative buyer balance");
    if (sellerHolding.available < 0 || sellerHolding.escrowed < 0 || sellerHolding.settlementEscrowed < 0) {
      issues.push("negative seller holding state");
    }

    return {
      tradeId,
      ok: issues.length === 0,
      issues,
      holding: this.toBalance(trade.seller, trade.campaignId, sellerHolding),
      trade,
    };
  }

  /** Trade history, newest first, optionally for one campaign or participant. */
  listTrades(filter: { campaignId?: string; address?: string } = {}): CreditTrade[] {
    return this.trades
      .filter(
        (t) =>
          (!filter.campaignId || t.campaignId === filter.campaignId) &&
          (!filter.address || t.buyer === filter.address || t.seller === filter.address),
      )
      .reverse();
  }

  private refundTradeToSeller(
    trade: CreditTrade,
    reason: string,
    at: string,
    status: "cancelled" | "expired" | "refunded",
  ): void {
    const sellerHolding = this.holding(trade.seller, trade.campaignId);
    if (sellerHolding.settlementEscrowed < trade.quantity) {
      throw new CarbonMarketError("Settlement escrow is insufficient for refund", "RECONCILIATION_MISMATCH");
    }
    sellerHolding.settlementEscrowed -= trade.quantity;
    sellerHolding.available += trade.quantity;
    trade.status = status;
    trade.resolutionReason = reason;
    if (status === "expired") {
      trade.refundedAt = at;
      trade.cancelledAt = at;
    } else if (status === "refunded") {
      trade.refundedAt = at;
    } else {
      trade.cancelledAt = at;
    }
  }

  private listingVintage(listingId: string): number {
    return this.listings.get(listingId)?.vintage ?? 0;
  }

  private key(holder: string, campaignId: string): string {
    return `${holder}:${campaignId}`;
  }

  private holding(holder: string, campaignId: string): Holding {
    const key = this.key(holder, campaignId);
    let holding = this.holdings.get(key);
    if (!holding) {
      holding = { available: 0, escrowed: 0, settlementEscrowed: 0, vintage: 0 };
      this.holdings.set(key, holding);
    }
    return holding;
  }

  private toBalance(holder: string, campaignId: string, holding: Holding): CreditBalance {
    return {
      holder,
      campaignId,
      available: holding.available,
      escrowed: holding.escrowed,
      settlementEscrowed: holding.settlementEscrowed,
    };
  }
}

let instance: CarbonCreditMarketService | null = null;

export function getCarbonCreditMarketService(): CarbonCreditMarketService {
  instance ??= new CarbonCreditMarketService();
  return instance;
}
