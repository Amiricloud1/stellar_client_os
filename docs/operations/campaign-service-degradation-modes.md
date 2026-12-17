# Graceful Degradation Modes & Dependency Criticality Classification

This specification classifies all campaign runtime dependencies by criticality (`docs/operations/dependency-criticality-matrix.json`) and mandates explicit degraded API/UI states with zero misleading success placeholders.

## 1. Dependency Criticality Tiers

| Dependency | Criticality Tier | Degraded Behavior | Explicit API / UI Signal |
| :--- | :--- | :--- | :--- |
| Soroban RPC & Stellar Network | `CRITICAL_BLOCKING` | Disable write CTAs; block transaction submission fail-closed | `statusCode: "DEPENDENCY_UNAVAILABLE"` — never show optimistic `"Transaction succeeded"` |
| Event Indexer / Read Cache | `CRITICAL_READ_STALE_ALLOWED` | Render last verified projection with explicit `asOfLedger` and age banner | `statusCode: "SERVING_STALE_PROJECTION"` + timestamp badge |
| IPFS / Media Gateway | `OPTIONAL_ENHANCEMENT` | Keep campaign pledging & verification active; display on-chain content SHA-256/CID instead of broken image | `statusCode: "MEDIA_GATEWAY_DEGRADED"` |
| Fiat FX Display Feed | `OPTIONAL_ENHANCEMENT` | Display exact XLM/USDC on-chain amounts only; hide fiat conversion line | `statusCode: "FX_QUOTE_UNAVAILABLE"` — never substitute `$0.00` or stale hardcoded rate |
| Email / Push Delivery | `OPTIONAL_ASYNC` | Confirm on-chain receipt hash immediately; mark notification queued for retry | `statusCode: "NOTIFICATION_DEFERRED"` — never claim `"Email sent"` before provider ACK |

## 2. Prohibition on Misleading Success Placeholders

- Degraded responses MUST NOT return synthetic zero balances (`0 XLM`), fake `$0.00` FX values, mock transaction hashes, or `"Completed"` badges when an upstream dependency fails or times out.
- Every degraded response envelope includes `degraded: true`, `degradedDependencies: string[]`, and the machine-readable `statusCode` from `docs/operations/dependency-criticality-matrix.json`.
