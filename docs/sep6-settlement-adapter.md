# SEP-6 Transaction Status Adapter for Asynchronous Settlement

This document specifies the SEP-6 settlement adapter implemented in `packages/sdk/src/sep6-settlement.ts` and versioned by `docs/schemas/sep6-settlement-event-v1.schema.json`.

## Status Mapping

| SEP-6 Raw Status | Internal Settlement Status | Terminal |
| --- | --- | --- |
| `incomplete` | `INITIATED` | No |
| `pending_user`, `pending_user_transfer_start`, `pending_user_transfer_complete`, `pending_customer_info_update`, `pending_transaction_info_update`, `pending_trust` | `PENDING_USER` | No |
| `pending_anchor` | `PENDING_ANCHOR` | No |
| `pending_external`, `pending_stellar` | `SETTLING` | No |
| `completed` | `SETTLED` | Yes (allows `REFUNDED` reversal) |
| `no_market`, `too_small`, `too_large`, `error` | `FAILED` | Yes |
| `expired` | `EXPIRED` | Yes |
| `refunded` | `REFUNDED` | Yes |

## Idempotency & Ordering Guarantees

- **Duplicate responses**: Payloads with matching fingerprint or identical status and same/older `updatedAt` return `{ applied: false, reason: "duplicate" }` without mutating state.
- **Out-of-order responses**: Older timestamps or backward lifecycle ranks are rejected with `{ applied: false, reason: "out_of_order" }` and recorded in `getAnomalies()`.
- **Terminal state locking**: Terminal states (`SETTLED`, `FAILED`, `EXPIRED`, `REFUNDED`) cannot regress; only `SETTLED -> REFUNDED` is permitted.

## Operator Recovery Steps

1. **Missing status (`missing_status`)**: Re-poll the anchor's `GET /transaction?id=<id>` endpoint and verify anchor API schema compatibility before re-ingesting.
2. **Out-of-order / terminal lock (`out_of_order`, `terminal_state_locked`)**: Ignore late webhooks; if internal settlement state disagrees with the offramp provider, query the anchor's authoritative transaction endpoint and run `reconcileWithOfframpCallback()`.
3. **Amount or terminal status mismatch (`AMOUNT_MISMATCH`, `STATUS_MISMATCH`)**: Escalate to settlement operations with the `Sep6SettlementEvent` history and offramp callback payload for manual reconciliation.
