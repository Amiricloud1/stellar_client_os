# Carbon Credit Marketplace Settlement Escrow

## Goal

Separate purchase authorization from final credit delivery so payment and inventory state cannot diverge silently.

## Escrow / State Model

Credits are tracked per `(holder, campaignId)` holding:

- `available`: transferable/sellable credits
- `escrowed`: credits reserved by open listings
- `settlementEscrowed`: credits reserved for authorized trades pending delivery proof

Trade states:

| State | Meaning | Allowed transitions |
|---|---|---|
| `payment_authorized` | Buyer payment is authorized; seller credits moved from listing escrow to settlement escrow; buyer has not received credits | `settled`, `cancelled`, `refunded`, `expired` |
| `settled` (`delivery_confirmed` equivalent terminal) | Delivery proof accepted before deadline; credits released to buyer | none |
| `cancelled` | Buyer/seller cancelled before delivery per policy; credits refunded to seller | none |
| `refunded` | Explicit refund resolution before delivery; credits refunded to seller | none |
| `expired` | Delivery deadline passed without proof; credits refunded to seller | none |

State invariants:

- Credits are never delivered on authorization alone.
- A trade settles credits exactly once.
- Duplicate delivery notices are rejected (`DUPLICATE_DELIVERY_NOTICE`).
- Cancel/refund/expiry is rejected after settlement (`REFUND_NOT_ALLOWED` / `INVALID_TRADE_STATE`).
- Seller cannot cancel before deadline; buyer may cancel before delivery.

## Delivery Deadline / Timeout

- `POST /purchase` requires `paymentReference` and accepts optional `deliveryDeadlineAt`.
- Default deadline: 24h from authorization (`DEFAULT_DELIVERY_DEADLINE_MS`).
- If deadline passes before proof, `confirm-delivery` fails with `DELIVERY_DEADLINE_PASSED`.
- `expireTrade`/cancel path refunds escrowed credits to seller after deadline.

## Proof of Transfer

`POST /api/carbon-credits/trades/:tradeId/confirm-delivery` requires:

```json
{
  "actor": "G...",
  "proof": {
    "provider": "registry-or-custodian",
    "reference": "transfer-reference",
    "proofHash": "sha256:...",
    "submittedAt": "2026-01-01T00:00:00Z", 
    "metadata": { "batchId": "..." }
  }
}
```

Only trade participants may submit proof. Proof is stored on the trade and required for reconciliation of settled trades.

## Reconciliation

`GET /api/carbon-credits/trades/:tradeId/reconcile` returns deterministic checks:

- gross = unit price * quantity
- platform fee/proceeds match configured bps
- settled trades contain proof and settlement timestamp
- resolved trades contain reason
- holding escrow counters are non-negative

Any mismatch is surfaced as `ok: false` with issue codes/messages for operator action.

## API Surface

- `POST /api/carbon-credits/listings/:listingId/purchase` - authorize purchase (escrow)
- `POST /api/carbon-credits/trades/:tradeId/confirm-delivery` - submit proof and settle
- `POST /api/carbon-credits/trades/:tradeId/cancel` - cancel/refund before delivery
- `GET /api/carbon-credits/trades/:tradeId/reconcile` - reconciliation report
- `GET /api/carbon-credits/trades/:tradeId` - trade detail
- Existing listing/issue/balance endpoints remain compatible; balances now include `settlementEscrowed`.

## Accounting / Audit Notes

- Listing escrow and settlement escrow are separate buckets.
- Purchase authorization does not credit buyer balances.
- Delivery confirmation moves credits from seller settlement escrow to buyer available balance atomically in service state.
- Cancellation/timeout moves credits from seller settlement escrow back to seller available balance.
