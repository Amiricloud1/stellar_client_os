# Grant Round Contract (Issue #335)

`contracts/grant-round` implements a reusable on-chain Soroban grant-round lifecycle with auditable allocation decisions and strict budget conservation.

## Lifecycle Phases

`Draft` -> `ApplicationsOpen` -> `Review` -> `Settling` -> `Settled`

Rounds may also transition from `Draft`, `ApplicationsOpen`, or `Review` to `Cancelled`, refunding `budget_total` with `budget_settled == 0`.

## Key Invariants

- **Eligibility Snapshot**: Each round records an immutable `eligibility_snapshot_hash: BytesN<32>` at creation.
- **Reviewer Authorization & Conflicts**: Only registered reviewers may record decisions; self-reviews and declared conflicts (`declare_conflict`) are rejected with `ReviewerConflict`.
- **Immutable Decision References**: Each application accepts at most one `AllocationDecision` with a `decision_ref: BytesN<32>`; subsequent overwrites fail with `DecisionAlreadyRecorded`.
- **Budget Conservation**: `budget_allocated <= budget_total`, `budget_settled <= budget_allocated`, and upon finalization `budget_settled + budget_refunded == budget_total`.

## Public Schema

See [grant-round-v1.schema.json](../schemas/grant-round-v1.schema.json).
