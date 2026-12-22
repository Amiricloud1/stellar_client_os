import { describe, expect, it } from "vitest";
import { CarbonCreditMarketService, CarbonMarketError } from "./carbon-credit-market.service";

const SELLER = "GD6BXVRVMEPHHXNZYVCI6HIJIB4OOGEFMVZ6OD2EWE37WCTMOVOCNJUW";
const BUYER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const OTHER = "GA5D3DQ5VQM3X4Q4ZJ6Q7V7YQ2Q5J2X6M4QJQ2Q3Q4Q5Q6Q7Q8Q9Q0Q1"; // not used as valid stellar in API tests; service doesn't validate format

function expectCode(fn: () => unknown, code: string) {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CarbonMarketError);
  expect((thrown as CarbonMarketError).code).toBe(code);
}

function seeded(now = new Date("2026-01-01T00:00:00.000Z")) {
  const clock = { now };
  const market = new CarbonCreditMarketService(() => clock.now, 60_000);
  market.issueCredits({ campaignId: "camp-1", holder: SELLER, quantity: 100, vintage: 2026 });
  return { market, clock };
}

describe("CarbonCreditMarketService", () => {
  it("issues credits per campaign", () => {
    const { market } = seeded();
    market.issueCredits({ campaignId: "camp-2", holder: SELLER, quantity: 5, vintage: 2025 });

    expect(market.getBalances(SELLER)).toEqual([
      { holder: SELLER, campaignId: "camp-1", available: 100, escrowed: 0, settlementEscrowed: 0 },
      { holder: SELLER, campaignId: "camp-2", available: 5, escrowed: 0, settlementEscrowed: 0 },
    ]);
    expect(market.getBalances(BUYER)).toEqual([]);
  });

  it("rejects fractional quantities and bad vintages", () => {
    const market = new CarbonCreditMarketService();
    expectCode(() => market.issueCredits({ campaignId: "c", holder: SELLER, quantity: 1.5, vintage: 2026 }), "INVALID_INPUT");
    expectCode(() => market.issueCredits({ campaignId: "c", holder: SELLER, quantity: 1, vintage: 26 }), "INVALID_INPUT");
  });

  it("escrows listed credits and refuses to over-list", () => {
    const { market } = seeded();
    const listing = market.createListing({
      seller: SELLER, campaignId: "camp-1", quantity: 60, pricePerCredit: "12.50", asset: "USDC",
    });

    expect(listing).toMatchObject({ status: "open", remaining: 60, pricePerCredit: "12.5", vintage: 2026 });
    expect(market.getBalances(SELLER)[0]).toMatchObject({ available: 40, escrowed: 60, settlementEscrowed: 0 });
    expectCode(
      () => market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 41, pricePerCredit: "1", asset: "USDC" }),
      "INSUFFICIENT_CREDITS",
    );
    expectCode(
      () => market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 1, pricePerCredit: "0", asset: "USDC" }),
      "INVALID_INPUT",
    );
  });

  it("authorizes partial fills into settlement escrow and settles only after delivery proof", () => {
    const { market } = seeded();
    const listing = market.createListing({
      seller: SELLER, campaignId: "camp-1", quantity: 10, pricePerCredit: "15", asset: "USDC",
    });

    const first = market.authorizePurchase({
      listingId: listing.id, buyer: BUYER, quantity: 4, paymentReference: "pay-1",
    });
    expect(first).toMatchObject({
      quantity: 4, grossAmount: "60", platformFee: "1.5", sellerProceeds: "58.5",
      status: "payment_authorized", paymentReference: "pay-1",
    });
    expect(first.deliveryDeadlineAt).toBe("2026-01-01T00:01:00.000Z");
    expect(market.getListing(listing.id)).toMatchObject({ status: "open", remaining: 6 });
    // Seller credits moved to settlement escrow; buyer not credited yet.
    expect(market.getBalances(SELLER)[0]).toMatchObject({ available: 90, escrowed: 6, settlementEscrowed: 4 });
    expect(market.getBalances(BUYER)).toEqual([]);

    expectCode(() => market.authorizePurchase({ listingId: listing.id, buyer: BUYER, quantity: 7, paymentReference: "p" }), "INSUFFICIENT_LISTING_QUANTITY");
    const second = market.authorizePurchase({ listingId: listing.id, buyer: BUYER, quantity: 6, paymentReference: "pay-2" });
    expect(market.getListing(listing.id)).toMatchObject({ status: "filled", remaining: 0 });

    const settled = market.confirmDelivery({
      tradeId: first.id,
      actor: SELLER,
      proof: { provider: "registry", reference: "tx-1", proofHash: "hash-1" },
    });
    expect(settled.status).toBe("settled");
    expect(settled.deliveryProof?.reference).toBe("tx-1");
    expect(market.getBalances(BUYER)).toEqual([
      { holder: BUYER, campaignId: "camp-1", available: 4, escrowed: 0, settlementEscrowed: 0 },
    ]);
    // second still in escrow until delivered
    expect(market.getBalances(SELLER)[0]).toMatchObject({ available: 90, escrowed: 0, settlementEscrowed: 6 });

    market.confirmDelivery({ tradeId: second.id, actor: BUYER, proof: { provider: "registry", reference: "tx-2", proofHash: "hash-2" } });
    expect(market.getBalances(BUYER)[0]).toMatchObject({ available: 10 });
    expect(market.getBalances(SELLER)[0]).toMatchObject({ available: 90, escrowed: 0, settlementEscrowed: 0 });
  });

  it("rejects duplicate delivery notice and delivery after settlement", () => {
    const { market } = seeded();
    const listing = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 2, pricePerCredit: "10", asset: "USDC" });
    const trade = market.authorizePurchase({ listingId: listing.id, buyer: BUYER, quantity: 2, paymentReference: "pay" });
    market.confirmDelivery({ tradeId: trade.id, actor: SELLER, proof: { provider: "p", reference: "r", proofHash: "h" } });

    expectCode(
      () => market.confirmDelivery({ tradeId: trade.id, actor: SELLER, proof: { provider: "p", reference: "r2", proofHash: "h2" } }),
      "DUPLICATE_DELIVERY_NOTICE",
    );
  });

  it("handles provider timeout by allowing buyer cancel/refund after deadline", () => {
    const { market, clock } = seeded();
    const listing = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 5, pricePerCredit: "10", asset: "USDC" });
    const trade = market.authorizePurchase({ listingId: listing.id, buyer: BUYER, quantity: 5, paymentReference: "pay" });

    // before deadline seller cannot cancel
    expectCode(() => market.cancelTrade({ tradeId: trade.id, actor: SELLER, reason: "too slow" }), "DELIVERY_DEADLINE_NOT_REACHED");
    // buyer can cancel before deadline
    const cancelled = market.cancelTrade({ tradeId: trade.id, actor: BUYER, reason: "changed mind" });
    expect(cancelled.status).toBe("cancelled");
    expect(market.getBalances(SELLER)[0]).toMatchObject({ available: 100, escrowed: 0, settlementEscrowed: 0 });
    expect(market.getBalances(BUYER)).toEqual([]);

    // timeout path
    const listing2 = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 1, pricePerCredit: "10", asset: "USDC" });
    const trade2 = market.authorizePurchase({ listingId: listing2.id, buyer: BUYER, quantity: 1, paymentReference: "pay2" });
    clock.now = new Date("2026-01-01T00:02:00.000Z");
    expectCode(
      () => market.confirmDelivery({ tradeId: trade2.id, actor: SELLER, proof: { provider: "p", reference: "late", proofHash: "h" } }),
      "DELIVERY_DEADLINE_PASSED",
    );
    const expired = market.expireTrade(trade2.id, "provider timeout");
    expect(expired.status).toBe("expired");
    expect(market.getBalances(SELLER)[0]).toMatchObject({ available: 100, escrowed: 0, settlementEscrowed: 0 });
  });

  it("blocks refund/cancel after delivery confirmation", () => {
    const { market } = seeded();
    const listing = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 1, pricePerCredit: "10", asset: "USDC" });
    const trade = market.authorizePurchase({ listingId: listing.id, buyer: BUYER, quantity: 1, paymentReference: "pay" });
    market.confirmDelivery({ tradeId: trade.id, actor: SELLER, proof: { provider: "p", reference: "r", proofHash: "h" } });
    expectCode(() => market.cancelTrade({ tradeId: trade.id, actor: BUYER, reason: "no" }), "REFUND_NOT_ALLOWED");
  });

  it("reconciles trade state and detects mismatch", () => {
    const { market } = seeded();
    const listing = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 3, pricePerCredit: "10", asset: "USDC" });
    const trade = market.authorizePurchase({ listingId: listing.id, buyer: BUYER, quantity: 3, paymentReference: "pay" });

    const pending = market.reconcileTrade(trade.id);
    expect(pending.ok).toBe(true);
    expect(pending.issues).toEqual([]);

    // Force an internal mismatch deterministically (test-only unsafe cast) to prove detection.
    (trade as unknown as { grossAmount: string }).grossAmount = "999";
    const bad = market.reconcileTrade(trade.id);
    expect(bad.ok).toBe(false);
    expect(bad.issues).toContain("gross amount does not match quantity * unit price");
  });

  it("lets buyers resell only after delivery settles credits", () => {
    const { market } = seeded();
    const listing = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 5, pricePerCredit: "10", asset: "USDC" });
    const trade = market.authorizePurchase({ listingId: listing.id, buyer: BUYER, quantity: 5, paymentReference: "pay" });
    expectCode(
      () => market.createListing({ seller: BUYER, campaignId: "camp-1", quantity: 5, pricePerCredit: "11", asset: "USDC" }),
      "INSUFFICIENT_CREDITS",
    );
    market.confirmDelivery({ tradeId: trade.id, actor: SELLER, proof: { provider: "p", reference: "r", proofHash: "h" } });
    const resale = market.createListing({ seller: BUYER, campaignId: "camp-1", quantity: 5, pricePerCredit: "11", asset: "USDC" });
    expect(resale.vintage).toBe(2026);
  });

  it("blocks self-trades and keeps order book sorting/trade filtering", () => {
    const { market } = seeded();
    const l1 = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 5, pricePerCredit: "20", asset: "USDC" });
    const l2 = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 5, pricePerCredit: "9.9999999", asset: "USDC" });
    expect(market.listListings({ status: "open" }).map((l) => l.id)).toEqual([l2.id, l1.id]);
    expectCode(() => market.authorizePurchase({ listingId: l1.id, buyer: SELLER, quantity: 1, paymentReference: "p" }), "SELF_TRADE");
    const t = market.authorizePurchase({ listingId: l2.id, buyer: BUYER, quantity: 1, paymentReference: "p" });
    market.confirmDelivery({ tradeId: t.id, actor: SELLER, proof: { provider: "p", reference: "r", proofHash: "h" } });
    expect(market.listTrades({ address: BUYER }).map((x) => x.listingId)).toEqual([l2.id]);
    expect(market.listTrades({ campaignId: "other" })).toEqual([]);
  });

  it("returns unsold credits on listing cancel, only for the seller", () => {
    const { market } = seeded();
    const listing = market.createListing({ seller: SELLER, campaignId: "camp-1", quantity: 20, pricePerCredit: "10", asset: "USDC" });
    const trade = market.authorizePurchase({ listingId: listing.id, buyer: BUYER, quantity: 5, paymentReference: "p" });
    market.confirmDelivery({ tradeId: trade.id, actor: SELLER, proof: { provider: "p", reference: "r", proofHash: "h" } });

    expectCode(() => market.cancelListing(listing.id, BUYER), "NOT_LISTING_OWNER");
    const cancelled = market.cancelListing(listing.id, SELLER);
    expect(cancelled).toMatchObject({ status: "cancelled", remaining: 0 });
    expect(market.getBalances(SELLER)[0]).toMatchObject({ available: 95, escrowed: 0, settlementEscrowed: 0 });
  });
});
