# Public Status Page & User-Journey Health Probes

This specification defines privacy-safe synthetic probes and deterministic component status mapping for the public Fundable Protocol status page, aligned with `docs/health-checks-and-probes.md` and `docs/operations/component-ownership-runbook.md`.

## 1. Privacy-Safe Synthetic Probe Rules

- Synthetic probes execute strictly against read-only endpoints and `simulateTransaction` RPC calls using static public fixture contract IDs from `deployments/testnet.json` / `deployments/mainnet.json`.
- Probe payloads and status page responses MUST NOT record real donor wallet addresses, IP addresses, session tokens, email addresses, or private keys (`privacyPolicy.prohibitedFields` in `docs/operations/status-journey-probes.json`).

## 2. User-Journey to Component Status Mapping

| User Journey Probe | Mapped Component (`component-ownership-runbook.md`) | `OPERATIONAL` | `DEGRADED_PERFORMANCE` | `PARTIAL_OUTAGE` / `MAJOR_OUTAGE` |
| :--- | :--- | :--- | :--- | :--- |
| `campaign-discovery-read` | Web frontend (`apps/web`) & REST API | HTTP 200 and p95 `< 1200 ms` | HTTP 200 with p95 `1200–3000 ms` or stale cache fallback | 3 consecutive timeouts or 5xx responses (`PARTIAL_OUTAGE`) |
| `soroban-rpc-simulation` | Soroban contracts (`contracts/`) & RPC | Read-only contract simulation succeeds `< 1800 ms` and ledger age `< 30 s` | Simulation `1800–4000 ms` or secondary RPC failover active | Primary + fallback Soroban RPC unreachable (`MAJOR_OUTAGE`) |
| `payment-stream-claim-quote` | SDK (`packages/sdk`) & `payment-stream` | Vested balance simulation matches deterministic fixture | Simulation latency `1500–4000 ms` | Simulation error or contract paused (`PARTIAL_OUTAGE`) |

## 3. Hysteresis & Clear Degradation States

- **No Flapping:** Transitioning into a degraded/outage state requires `2` consecutive failed probe intervals; recovery back to `OPERATIONAL` requires `3` consecutive healthy intervals.
- **Explicit Banner Messaging:** Each degraded state maps to a specific user-facing capability statement (e.g., *"On-chain balances remain safe; campaign browsing is serving cached snapshots while Soroban RPC recovers"*).
