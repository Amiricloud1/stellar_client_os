# Recipient-Claimed Disbursements for Large Beneficiary Cohorts

This document specifies the deferred recipient-claimed disbursement model implemented in `packages/sdk/src/claimable-disbursement.ts` and `docs/schemas/claimable-disbursement-v1.schema.json`.

## Allocation Model

Each `ClaimableAllocation` belongs to a funded `DisbursementCohort` and tracks:
- `totalAllocated`, `claimedAmount`, `remainingAmount`
- `expiresAt` timestamp after which claims are rejected
- `revocationAuthority` authorized to revoke or update the recipient before expiry
- `unclaimedDisposition` (`RETURN_TO_TREASURY`, `ROLLOVER_TO_NEXT_COHORT`, or `BURN`)

## Security & Accounting Invariants

- **Replay protection**: Every claim requires a unique `(allocationId, claimNonce)` pair; duplicate claims are rejected with `DUPLICATE_CLAIM`.
- **Partial claims**: Recipients may claim any positive amount `<= remainingAmount` until exhausted, revoked, or expired.
- **Recipient changes**: Only `revocationAuthority` may reassign an active, non-expired allocation; the previous recipient is immediately denied.
- **Unclaimed fund disposition**: After expiry or revocation, `sweepUnclaimed()` transfers remaining funds to the configured disposition target without double-sweeping.
- **Conservation invariant**: `verifyConservation(cohortId)` proves:
  `fundedAmount == totalClaimed + totalActiveRemaining + totalSweptUnclaimed + unallocatedPool`.
