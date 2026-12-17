# Soroban Contract Entry-Point Performance Regression Gates

This specification defines automated resource regression gates and ledger-protocol-versioned baselines (`docs/contracts/soroban-resource-regression-baselines.json`) for worst-case Soroban contract operations, extending `docs/contracts/resource-budget-benchmarks.md`.

## 1. Ledger-Versioned Baseline Persistence

- Resource baselines are keyed by `sorobanProtocolVersion` (`21`) and `stellarCliRange` (`>=21.0.0 <22`) in `docs/contracts/soroban-resource-regression-baselines.json` so host cost-model upgrades create an explicit new protocol baseline rather than silently shifting historical thresholds.
- Every benchmarked entry point records both the measured worst-case baseline (`baselineCpuInstructions`, `baselineMemoryBytes`) and the hard blocking gate (`maxCpuInstructions`, `maxMemoryBytes`, `maxReadEntries`, `maxWriteEntries`).

## 2. Regression Gate Rules

1. **Hard Ceiling Breach (Blocking):** Any change that pushes a worst-case operation above `maxCpuInstructions`, `maxMemoryBytes`, `maxReadEntries`, or `maxWriteEntries` fails the contract regression gate immediately.
2. **Relative Drift Threshold (Blocking > 15%):** Any PR that increases `baselineCpuInstructions` or `baselineMemoryBytes` by more than `15%` at the same `sorobanProtocolVersion` requires explicit Contracts team review and an updated baseline rationale.
3. **Worst-Case Input Mandate:** Benchmarks MUST always run at maximum permitted cardinality (`N = 1000` recipients in `distributor`, `S = 64` species in `campaign-diversity`, full quorum in `upgrade-proxy`).
