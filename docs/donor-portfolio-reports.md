# Donor Portfolio Performance Reports

Auditable, reproducible donor portfolio reports separating confirmed donation principal, historical donation-time estimates, current token valuations, and ecological outcomes (`packages/sdk/src/donor-portfolio.ts`).

## Report Structure

`buildDonorPortfolioReport(input)` uses exact `BigInt` scaled arithmetic across arbitrary asset decimals (0–18) and emits:
- `confirmedDonations`: labeled `"confirmed_principal"` with exact atomic and formatted amounts.
- `historicalEstimates`: labeled `"historical_estimate"` (`isEstimate: true`) with price source and valuation timestamp.
- `currentValuations`: per-asset valuation with `priceSource`, `valuationTimestamp`, `stalenessSeconds`, and `status` (`"fresh"`, `"stale"`, or `"missing_price_feed"`). Missing feeds never fabricate zero values.
- `ecologicalOutcomes`: aggregated by `(metricType, unit, methodologyVersion, verificationState)` separately from financial totals.
- `canonicalDigest`: deterministic SHA-256 hex digest for report reproducibility verification.
