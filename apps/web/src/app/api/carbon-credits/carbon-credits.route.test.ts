import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as getBalances, POST as issueCredits } from "./balances/route";
import { GET as getListings, POST as createListing } from "./listings/route";
import { POST as purchase } from "./listings/[listingId]/purchase/route";
import { POST as confirmDelivery } from "./trades/[tradeId]/confirm-delivery/route";
import { POST as cancelTrade } from "./trades/[tradeId]/cancel/route";
import { GET as reconcileTrade } from "./trades/[tradeId]/reconcile/route";

const SELLER = "GD6BXVRVMEPHHXNZYVCI6HIJIB4OOGEFMVZ6OD2EWE37WCTMOVOCNJUW";
const BUYER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const TOKEN = "test-issuer-token";
const BASE = "http://test/api/carbon-credits";

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("carbon credit market API", () => {
  beforeEach(() => {
    process.env.CARBON_MARKET_ADMIN_TOKEN = TOKEN;
  });
  afterEach(() => {
    delete process.env.CARBON_MARKET_ADMIN_TOKEN;
  });

  it("only lets the impact oracle issue credits", async () => {
    const body = { campaignId: "route-camp", holder: SELLER, quantity: 10, vintage: 2026 };
    expect((await issueCredits(post(`${BASE}/balances`, body))).status).toBe(401);
    expect(
      (await issueCredits(post(`${BASE}/balances`, body, { authorization: "Bearer wrong-token-value" }))).status,
    ).toBe(401);
    expect(
      (await issueCredits(post(`${BASE}/balances`, body, { authorization: `Bearer ${TOKEN}` }))).status,
    ).toBe(201);
  });

  it("authorizes, delivers, and settles a trade", async () => {
    await issueCredits(
      post(
        `${BASE}/balances`,
        { campaignId: "route-camp-2", holder: SELLER, quantity: 10, vintage: 2026 },
        { authorization: `Bearer ${TOKEN}` },
      ),
    );

    const created = await createListing(
      post(`${BASE}/listings`, { seller: SELLER, campaignId: "route-camp-2", quantity: 10, pricePerCredit: "8" }),
    );
    expect(created.status).toBe(201);
    const { data: listing } = await created.json();
    expect(listing.asset).toBe("USDC");

    const book = await getListings(new Request(`${BASE}/listings?campaignId=route-camp-2`));
    expect((await book.json()).data.map((l: { id: string }) => l.id)).toEqual([listing.id]);

    const authorized = await purchase(
      post(`${BASE}/listings/${listing.id}/purchase`, { buyer: BUYER, quantity: 3, paymentReference: "pay-1" }),
      { params: Promise.resolve({ listingId: listing.id }) },
    );
    expect(authorized.status).toBe(201);
    const { data: trade } = await authorized.json();
    expect(trade).toMatchObject({
      status: "payment_authorized",
      grossAmount: "24",
      platformFee: "0.6",
      sellerProceeds: "23.4",
      paymentReference: "pay-1",
    });

    // buyer has no credits before delivery
    const before = await getBalances(new Request(`${BASE}/balances?address=${BUYER}`));
    expect((await before.json()).data).toEqual([]);

    const delivered = await confirmDelivery(
      post(`${BASE}/trades/${trade.id}/confirm-delivery`, {
        actor: SELLER,
        proof: { provider: "registry", reference: "tx-1", proofHash: "sha256:abc" },
      }),
      { params: Promise.resolve({ tradeId: trade.id }) },
    );
    expect(delivered.status).toBe(200);
    expect((await delivered.json()).data.status).toBe("settled");

    const balances = await getBalances(new Request(`${BASE}/balances?address=${BUYER}`));
    expect((await balances.json()).data).toContainEqual({
      holder: BUYER, campaignId: "route-camp-2", available: 3, escrowed: 0, settlementEscrowed: 0,
    });

    const recon = await reconcileTrade(new Request(`${BASE}/trades/${trade.id}/reconcile`), {
      params: Promise.resolve({ tradeId: trade.id }),
    });
    expect((await recon.json()).data).toMatchObject({ ok: true, issues: [] });
  });

  it("validates payloads and maps domain errors", async () => {
    const bad = await createListing(
      post(`${BASE}/listings`, { seller: "not-an-address", campaignId: "x", quantity: 1, pricePerCredit: "1" }),
    );
    expect(bad.status).toBe(400);

    const unfunded = await createListing(
      post(`${BASE}/listings`, { seller: BUYER, campaignId: "never-issued", quantity: 1, pricePerCredit: "1" }),
    );
    expect(unfunded.status).toBe(409);
    expect((await unfunded.json()).code).toBe("INSUFFICIENT_CREDITS");

    const missing = await purchase(
      post(`${BASE}/listings/nope/purchase`, { buyer: BUYER, quantity: 1, paymentReference: "p" }),
      { params: Promise.resolve({ listingId: "nope" }) },
    );
    expect(missing.status).toBe(404);

    const missingPaymentRef = await purchase(
      post(`${BASE}/listings/nope/purchase`, { buyer: BUYER, quantity: 1 }),
      { params: Promise.resolve({ listingId: "nope" }) },
    );
    expect(missingPaymentRef.status).toBe(400);

    expect((await getListings(new Request(`${BASE}/listings?status=bogus`))).status).toBe(400);
  });

  it("supports cancellation/refund path before delivery", async () => {
    await issueCredits(
      post(`${BASE}/balances`, { campaignId: "camp-cancel", holder: SELLER, quantity: 2, vintage: 2026 }, { authorization: `Bearer ${TOKEN}` }),
    );
    const created = await createListing(post(`${BASE}/listings`, { seller: SELLER, campaignId: "camp-cancel", quantity: 2, pricePerCredit: "5" }));
    const { data: listing } = await created.json();
    const authorized = await purchase(post(`${BASE}/listings/${listing.id}/purchase`, { buyer: BUYER, quantity: 2, paymentReference: "p" }), { params: Promise.resolve({ listingId: listing.id }) });
    const { data: trade } = await authorized.json();

    const cancelled = await cancelTrade(post(`${BASE}/trades/${trade.id}/cancel`, { actor: BUYER, reason: "timeout" }), { params: Promise.resolve({ tradeId: trade.id }) });
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).data.status).toBe("cancelled");

    const seller = await getBalances(new Request(`${BASE}/balances?address=${SELLER}`));
    expect((await seller.json()).data).toContainEqual({ holder: SELLER, campaignId: "camp-cancel", available: 2, escrowed: 0, settlementEscrowed: 0 });
  });
});
