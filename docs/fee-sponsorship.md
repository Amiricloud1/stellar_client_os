# Protocol Fee Sponsorship with Explicit Relayer Budgets

This document describes the non-custodial Soroban fee sponsorship architecture implemented in `packages/sdk/src/fee-sponsorship.ts` and `docs/schemas/fee-sponsorship-v1.schema.json`.

## Non-Custodial Trust Boundaries

- **Independent User Authorization**: Every sponsored and unsponsored request carries a `UserAuthorizationProof` signed by the user and verified independently. Relayers never sign user authorization.
- **Zero Relayer Custody**: Relayers only pay Soroban transaction resource fees (`relayerCustody: false`). Requests where the relayer is the user or `assetRecipient` are rejected with `CUSTODY_VIOLATION`.

## Relayer Eligibility & Controls

- **Allowlists**: Each relayer defines explicit `allowedContracts` and `allowedOperations`. Disallowed calls fail with `CONTRACT_DENIED` or `OPERATION_DENIED`.
- **Per-Operation Limits**: `estimatedFeeStroops` must not exceed `maxFeePerOpStroops` (`PER_OP_LIMIT_EXCEEDED`).
- **Budget Accounting**: Fees are reserved from `totalBudgetStroops - spentStroops` (`BUDGET_EXHAUSTED` when insufficient) and reconciled via `reconcileActualFee()` to refund unused stroops.
- **Abuse Controls**: Sliding-window rate limiting (`maxOpsPerWindow` per `windowSeconds`) and per-user nonce replay protection (`REPLAY_DETECTED`).
- **Unsponsored Fallback**: When sponsorship is unavailable or exhausted, users can submit the same signed authorization directly via `executeUnsponsored()`.
