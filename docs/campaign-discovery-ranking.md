# Campaign Discovery Ranking Explanations & User Controls

Deterministic campaign recommendation and trending ranking with stable reason codes, score contribution summaries, and strict protected-attribute exclusion (`packages/sdk/src/campaign-discovery.ts`).

## Reason Codes & Contributions

`rankCampaigns(campaigns, options)` returns `RankedCampaignsResult` (`schemaVersion: "1.0.0"`) with:
- Stable reason codes (`CATEGORY_MATCH`, `REGION_MATCH`, `VERIFIED_EVIDENCE`, `FUNDING_MOMENTUM`, `TRENDING_VELOCITY`, `COMPLETION_PROXIMITY`, `ECOLOGICAL_IMPACT`, `RECENCY_BOOST`).
- Per-factor `contributions` detailing `rawSignal`, normalized `weight`, `contribution`, and human-readable `summary`.

## Privacy & Validation

- Protected or private user attributes (`walletAddress`, `email`, `ipAddress`, `donorHistory`, `privateWatchlistIds`, demographics, etc.) are rejected with `PROTECTED_ATTRIBUTE_FORBIDDEN`.
- Unknown preference keys or out-of-range weights throw `UNSUPPORTED_PREFERENCE`.
- Total-order tie-breaking (`totalScore DESC`, `createdAt DESC`, `campaignId ASC`) guarantees consistent ordering across pagination.
