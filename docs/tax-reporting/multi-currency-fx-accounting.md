# Multi-Currency Sponsor Accounting with Dated FX Evidence

This specification defines the immutable data model (`docs/tax-reporting/fx-evidence-record.schema.json`) for multi-currency sponsorships across XLM, USDC, EURC, and Stellar Asset Contracts (SAC), ensuring tax receipts (`packages/sdk/src/tax.ts`) preserve complete, auditable FX provenance.

## 1. Separate Immutable Data Points

Converted fiat totals MUST NEVER overwrite or replace on-chain asset amounts. Every sponsorship accounting entry persists five distinct, immutable fields alongside the Stellar `sponsorshipTxHash` and `ledgerSequence`:

1. **`originalAmountStroops`:** Exact integer on-chain amount in stroops (`10^-7` units) serialized as a base-10 string to prevent IEEE-754 precision loss.
2. **`originalAsset`:** Structured descriptor (`code`, `type`, and `issuer` or `contractId` for non-native assets).
3. **`quoteSource`:** Verifiable identifier of the FX oracle or reference feed (e.g., `"stellar-dex-twap-v1"`, `"ecb-daily-reference"`, `"coinbase-spot-v2"`).
4. **`quoteTimestamp`:** Exact ISO 8601 UTC timestamp at which the FX rate was observed (bounded within the maximum staleness window of ledger close).
5. **`conversionRate`:** Fixed-precision decimal string (`1` unit of `originalAsset` in `reportingCurrency`) stored independently of `convertedReportingMinorUnits`.

## 2. Immutability & Correction Rules

- Once committed against a confirmed `sponsorshipTxHash`, an FX evidence record is write-once/immutable.
- If a late oracle correction or accounting restatement is required, a new superseding adjustment record MUST link to the prior `evidenceId` via an explicit credit/debit journal entry rather than mutating historical `originalAmountStroops`, `quoteSource`, `quoteTimestamp`, or `conversionRate` fields.
