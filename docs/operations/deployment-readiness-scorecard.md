# Per-Contract Deployment Production-Readiness Scorecard

This specification defines the machine-readable production-readiness scorecard (`docs/operations/production-readiness-scorecard.schema.json`) computed from signed release artifacts and policy gates prior to promoting any Soroban contract deployment.

## 1. Blocking vs. Advisory Criteria Classification

| Criterion ID | Tier | Required Evidence Artifact / Check | Failure Decision |
| :--- | :--- | :--- | :--- |
| `signed-release-provenance` | `BLOCKING` | Valid Ed25519 provenance signature verified via `assertValidReleaseProvenance` (`packages/sdk/src/provenance.ts`) matching `wasmSha256` | `BLOCKED` |
| `security-audit-remediation` | `BLOCKING` | Zero open critical/high findings for `wasmSha256` in `docs/audits/contract-security-remediation.md` | `BLOCKED` |
| `soroban-resource-headroom` | `BLOCKING` | Worst-case CPU, memory, and ledger entry counts within `docs/contracts/resource-budget-benchmarks.md` production thresholds | `BLOCKED` |
| `manifest-and-bindings-sync` | `BLOCKING` | `deployments/{network}.json` passes `pnpm run validate-manifest` and SDK bindings drift check | `BLOCKED` |
| `headroom-early-warning` | `ADVISORY` | Entry point exceeds `75%` of internal regression limit while still below hard ceiling | `READY_WITH_ADVISORIES` |
| `runbook-review-freshness` | `ADVISORY` | Component runbook review timestamp in `docs/operations/component-ownership-runbook.md` older than `90` days | `READY_WITH_ADVISORIES` |

## 2. Deterministic Decision Function

- **`BLOCKED`:** One or more `tier: "BLOCKING"` criteria evaluate to `status: "FAIL"`. Promotion to `DeploymentRegistry` (`active`) MUST abort with non-zero exit code.
- **`READY_WITH_ADVISORIES`:** All `BLOCKING` criteria pass (`blockingChecksPassed: true`), and one or more `ADVISORY` criteria evaluate to `FAIL` (`advisoryWarningsCount > 0`). Deployment may proceed with warnings recorded in the release log.
- **`READY`:** All `BLOCKING` and `ADVISORY` criteria pass (`advisoryWarningsCount === 0`).
