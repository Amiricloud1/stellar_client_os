# Multi-Beneficiary Campaign Payouts

## Overview

`MultiBeneficiaryPayoutManager` (`packages/sdk/src/multi-beneficiary-payout.ts`) enables campaign payouts to be distributed across named beneficiaries using a contributor-approved schedule.

## Invariants

- Active beneficiary shares must sum to `TOTAL_SHARE_BPS` (`10,000` bps = 100%).
- Any beneficiary enrollment, share change, or removal invalidates prior approvals so contributors review the updated split.
- Once contributor quorum is met and `beginExecution` is called, an immutable `PayoutSnapshot` is frozen and cannot be modified.
- Individual recipient transfer failures transition the schedule to `partially_failed`, allowing targeted retries with full audit attribution.

## Schema

See `docs/schemas/multi-beneficiary-payout-v1.schema.json`.
