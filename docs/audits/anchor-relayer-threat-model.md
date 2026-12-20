# Formal Threat Model: Anchor and Fee-Bump Relayer Integrations

This threat model maps high-value assets, external entry points, abuse cases, active mitigations, residual risks, concrete code owners (`docs/operations/component-ownership-runbook.md`), and regression tests for fiat on/off-ramp Anchor integrations and Soroban fee-bump transaction relayers.

## 1. Protected Assets & Entry Points

| Asset | Entry Point / Trust Boundary | Primary Owner | Governing Surface |
| :--- | :--- | :--- | :--- |
| User Soroban Auth Payloads & Quotes | `apps/web` off-ramp flow & `@fundable/sdk` transaction builder | Frontend owners + SDK maintainers | `apps/web/e2e/offramp.spec.ts`, `packages/sdk/src/utils/transactions.ts` |
| Relayer Fee-Account XLM Reserve | Fee-bump relayer submission endpoint (`POST /api/relayer/submit`) | Backend/API owners + DevOps | `docs/campaign-api-rate-limits.md` |
| Anchor Callback & Settlement State | Anchor webhook receiver (`SEP-24` / `SEP-31` status callbacks) | Backend/API owners | `docs/webhooks/event-schemas.md` |
| Escrowed Campaign & Stream Tokens | On-chain `payment-stream` & `campaign-funding` contracts | Contracts team | `docs/contracts/privileged-roles-and-authorization.md` |

## 2. Abuse Cases, Mitigations, Code Owners, and Regression Tests

| ID | Abuse Case | Mitigation | Concrete Code Owner | Regression Test / Verification |
| :--- | :--- | :--- | :--- | :--- |
| `AR-01` | **Relayer Fee-Drain / Griefing:** Attacker floods relayer with high-fee or failing inner transactions to exhaust sponsor XLM balance | Enforce per-caller rate limits, maximum sponsored stroops ceiling, contract ID allowlist, and pre-flight simulation before wrapping in fee-bump | Backend/API owners (`docs/operations/component-ownership-runbook.md` #2) | `packages/sdk/src/utils/transactionResubmission.ts` & rate-limit boundary tests |
| `AR-02` | **Forged or Replayed Anchor Webhook:** Spoofed settlement callback marks off-ramp payout complete without on-chain transfer | Verify detached webhook signature + timestamp freshness window, enforce idempotent `eventId` deduplication, and reconcile against Horizon/Soroban ledger hash | Backend/API owners + SDK maintainers (#2, #3) | `packages/sdk/src/__tests__/docs-validation.test.ts` (`webhook-schemas.ts`) |
| `AR-03` | **Inner-Transaction Substitution (MitM):** Malicious relayer attempts to alter inner Soroban operation arguments or recipient | Soroban `require_auth()` binds user signature to exact contract ID, function, arguments, network passphrase, and expiration ledger; relayer can only sign outer `FeeBumpTransaction` envelope | Contracts team + SDK maintainers (#3, #4) | `apps/web/e2e/offramp.spec.ts` & contract auth unit tests |
| `AR-04` | **Stale Anchor FX Quote Exploitation:** Caller submits expired off-ramp quote after market move | Bind `quoteId` and `expiresAt` into signed quote commitment and reject expired quotes prior to token transfer | Frontend owners + Backend/API owners (#1, #2) | `apps/web/e2e/offramp.spec.ts` |

## 3. Residual Risks & Monitoring

1. **Anchor Custodial Insolvency / Banking Delay (`Accepted / Monitored`):** Off-chain fiat settlement delays after valid on-chain token burn/transfer remain outside Soroban consensus; mitigated via anchor exposure caps, stalled-payout alerting, and reconciliation audits (`packages/sdk/src/reconciliation-engine.ts`), owned by **Backend/API owners**.
2. **Stellar Network Surge Pricing (`Mitigated / Monitored`):** Sudden ledger congestion can raise minimum inclusion fees above relayer per-tx caps; `GasEstimator` (`packages/sdk/src/utils/GasEstimator.ts`) surfaces explicit congestion states and falls back to user-paid fees, owned by **SDK maintainers**.
