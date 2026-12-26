# Campaign Comparison with Evidence & Methodology Alignment

Side-by-side campaign comparison that annotates every metric with unit, reporting period, methodology version, and verification state, suppressing misleading incompatible comparisons (`packages/sdk/src/campaign-comparison.ts`).

## Compatibility & Suppression Rules

`compareCampaigns(campaigns, options)` evaluates each metric row across campaigns and suppresses `summary` (`summary: null`, `comparable: false`) with explicit `suppressionReasons` when any of the following apply:
- `MISSING_VALUE`: one or more campaigns lack a finite value.
- `UNIT_MISMATCH`: units differ and no explicit `fxRates` conversion to `targetCurrency` aligns them.
- `METHODOLOGY_MISMATCH`: `methodologyId` or `methodologyVersion` differs (unless explicitly allowed).
- `REPORTING_PERIOD_MISMATCH`: reporting periods differ (unless explicitly allowed).
- `DISPUTED_DATA`: any campaign's metric has `verificationState: "disputed"`.
