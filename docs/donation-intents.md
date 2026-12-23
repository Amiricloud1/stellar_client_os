# Purpose-Bound Donation Intents

Canonical, expiring donation intents bind campaign, network, recipient, asset, amount, fees, and expiry from quote through wallet signing (`packages/sdk/src/donation-intent.ts`).

## Canonical Model

`DonationIntent` computes:
- `totalAmount`: exact fixed-decimal sum of `amount + feeAmount` using scaled `BigInt` arithmetic.
- `canonicalHash`: SHA-256 hex digest over deterministic JSON serialization of all bound fields.
- `serverSignature` (optional): HMAC-SHA256 over `canonicalHash`.

## Server-Side Validation

`validateDonationIntent(intent, options)` enforces:
- Valid Stellar recipient address (`G...` or `C...`) and positive donation amount.
- Exact `totalAmount == amount + feeAmount`.
- Strict expiry enforcement (`now < expiresAt`).
- Optional binding checks for `expectedNetwork`, `expectedCampaignId`, and `expectedRecipient`.
- Tamper detection via canonical hash recomputation and constant-time HMAC verification.

## Wallet Confirmation Summary

`buildWalletConfirmationSummary(intent)` formats the exact canonical intent fields and short hash fingerprint for display prior to signing, and `verifySignedIntentMatchesSummary(intent, summary)` ensures zero drift between the displayed summary and signed payload.
