# Pre-Publication Campaign Lifecycle Simulation

This specification defines deterministic pre-publication campaign lifecycle simulations from versioned creator inputs while strictly separating guaranteed on-chain Soroban contract invariants from non-binding operational estimates.

## 1. Versioned Simulation Inputs

Every simulation request requires an explicit `inputSchemaVersion` (`1.0.0`) and immutable parameters aligned with `CampaignFundingClient` and `PaymentStreamClient` in `@fundable/sdk`:

- `fundingGoalStroops`, `matchingPoolCapStroops`, and `protocolFeeBps` (integer stroops and basis points—never floating point).
- `startTimestamp`, `deadlineTimestamp`, `planterAssignmentWindowSeconds`, and optional milestone release schedule.
- `network` (`testnet` | `mainnet`) and pinned contract WASM revision from `deployments/testnet.json` or `deployments/mainnet.json`.

## 2. Guaranteed Contract Behavior vs. Advisory Estimates

Simulation outputs MUST partition fields into two disjoint envelopes so creators are never misled about on-chain guarantees:

| Output Envelope | Classification Badge | Backing Authority | Included Fields |
| :--- | :--- | :--- | :--- |
| `guaranteedContractOutcome` | `GUARANTEED_ON_CHAIN` | Deterministic Soroban contract state machine (`contracts/campaign-funding`, `contracts/payment-stream`) | State transitions (`Active` -> `Succeeded` / `ExpiredRefundable`), exact protocol fee deduction in stroops, matching-fund cap clamping, refund eligibility, and 90-day planter assignment deadline |
| `advisoryEstimates` | `ESTIMATE_NON_BINDING` | Off-chain heuristics (`GasEstimator`, historical verification SLAs, dated FX quotes) | Projected Soroban inclusion fees, estimated tree-verification turnaround days, Congestion level, and fiat display equivalents |

## 3. Labelling & Reproducibility Rules

1. Every UI card, CLI summary, and JSON payload rendering `advisoryEstimates` MUST attach `confidenceLabel: "ESTIMATE_NON_BINDING"` alongside the `inputSchemaVersion` and timestamp at which network fee / FX inputs were sampled.
2. Re-running a simulation with identical `inputSchemaVersion` and input parameters MUST produce byte-identical `guaranteedContractOutcome` values regardless of RPC congestion or live network state.
