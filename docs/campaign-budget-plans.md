# Campaign Budget Plans & Milestone Variance Tracking

## Overview

`CampaignBudgetManager` (`packages/sdk/src/campaign-budget.ts`) stores versioned campaign budget categories and milestone allocations with currency, unit, source, and approval metadata.

## Separation of Estimates and Actuals

- **Planned**, **committed**, **released**, and **evidenced** amounts are tracked independently at both category and milestone levels so budget estimates are never treated as on-chain balances.
- Revisions increment `version`, snapshot prior plans in `revisionHistory`, and carry forward recorded actuals.
- `allocateProRata` provides deterministic largest-remainder integer rounding.

## Schema

See `docs/schemas/campaign-budget-plan-v1.schema.json`.
