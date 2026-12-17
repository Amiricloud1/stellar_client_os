# Automated Detection & Evidence Gate for Stalled Campaign and Payout Transitions

This specification defines state-specific age budgets, deterministic owner routing (`docs/operations/component-ownership-runbook.md`), and mandatory pre-remediation evidence checks (`docs/operations/stalled-state-budgets.json`) for non-terminal campaign and payout states.

## 1. State-Specific Age Budgets & Owner Routing

| Entity | Non-Terminal State | Warning Threshold | Stalled SLA Budget | Routed Owner |
| :--- | :--- | :--- | :--- | :--- |
| `campaign` | `SubmittedForVerification` | `24h` (`86,400s`) | `72h` (`259,200s`) | Contracts team + Backend/API owners |
| `campaign` | `SucceededPendingPayout` | `1h` (`3,600s`) | `6h` (`21,600s`) | Contracts team |
| `campaign` | `ExpiredPendingRefunds` | `2h` (`7,200s`) | `12h` (`43,200s`) | Contracts team + Backend/API owners |
| `payout_stream` | `PausedDisputed` | `48h` (`172,800s`) | `7d` (`604,800s`) | Contracts team (`dispute-arbiter`) |

## 2. Mandatory Pre-Remediation Evidence Gate

Automated detectors are strictly read-only: exceeding `stalledBudgetSeconds` opens an owner-routed incident ticket and NEVER auto-executes fund movement. Before any operator remediation action (re-indexing, replay, verifier reassignment, or arbiter settlement) is permitted, the workflow MUST capture and validate:

1. **Authoritative On-Chain Proof:** Direct Soroban RPC ledger entry snapshot confirming the on-chain state matches (or diverges from) the off-chain projection (`ProjectionReplayEngine`).
2. **Event Cursor & Reconciliation Digest:** Current indexer cursor plus a clean balance check from `packages/sdk/src/reconciliation-engine.ts`.
3. **Audited Operator Request:** Correlation `requestId`, actor role verification via `AccessController` (`packages/sdk/src/audit.ts`), and state-specific evidence fields listed in `docs/operations/stalled-state-budgets.json`.
