# Multi-region read replicas and consistency contracts

Issue #382 adds explicit read consistency classes for reads served from
multi-region replicas. Every declared read endpoint has one class. Writes
never use a replica.

## Read classes

The contracts are defined in `apps/web/src/lib/read-consistency.ts`:

| Class | Replica reads | Max replica lag | Fallback to primary | Settlement confirmation |
| --- | --- | --- | --- | --- |
| `strong` | No | 0 ms (primary only) | No | Authoritative primary only |
| `bounded-stale` | Yes, healthy replicas within 5000 ms | 5000 ms | Yes | Authoritative primary only |
| `eventual` | Yes, any healthy replica | Unbounded | Yes | Never |

- **`strong`**: The read must come from the authoritative primary. A strong
  read fails closed when the primary is unhealthy, even when healthy replicas
  exist. Used for user-visible balances and settlement status.
- **`bounded-stale`**: A healthy replica is eligible only when its replication
  lag is at most 5000 ms (the exact boundary is inclusive). If no replica is
  eligible, the read falls back to the healthy primary. Used for campaign
  list, detail, progress, and analytics views.
- **`eventual`**: Any healthy replica is eligible regardless of lag. If no
  replica is healthy, the read falls back to the healthy primary. Used for
  leaderboards, trending, and other non-financial discovery views.

Replica preference is deterministic: the caller's preferred region first, then
the lowest lag, then the lowest node id. Multiple healthy primaries are
resolved by lowest node id.

## Endpoint routing table

| Method | Pattern | Class |
| --- | --- | --- |
| `GET` | `/api/carbon-credits/balances` | `strong` |
| `GET` | `/api/carbon-credits/balances/:address` | `strong` |
| `GET` | `/api/settlements/:id/status` | `strong` |
| `HEAD` | `/api/settlements/:id/status` | `strong` |
| `GET` | `/api/campaigns` | `bounded-stale` |
| `GET` | `/api/campaigns/:id` | `bounded-stale` |
| `GET` | `/api/campaigns/:id/progress` | `bounded-stale` |
| `GET` | `/api/campaigns/:id/analytics` | `bounded-stale` |
| `GET` | `/api/campaigns/leaderboard` | `eventual` |
| `GET` | `/api/campaigns/trending` | `eventual` |
| `GET` | `/api/campaigns/impact-leaderboard` | `eventual` |

Static path segments take precedence over `:param` segments, so
`/api/campaigns/leaderboard` resolves to its own route. Query strings and
trailing slashes are ignored. Undeclared endpoints are not routed by the
policy (`unknown_endpoint`).

## Response headers

When a read is routed, responses can report its consistency metadata through
`buildReadConsistencyHeaders`:

| Header | Meaning |
| --- | --- |
| `X-Read-Consistency` | `strong`, `bounded-stale`, or `eventual` |
| `X-Read-Served-By-Replica` | `true` when a replica served the read |
| `X-Read-Region` | Region of the serving node, when known |
| `X-Read-Replica-Lag-Ms` | Replica lag in milliseconds, when served by a replica |
| `X-Read-Authoritative` | `true` only when the authoritative primary served the read |
| `X-Settlement-Confirmation` | `confirmed` or `unconfirmed` |

## Failover behavior

- **Writes** use `routeWrite`. They go only to the healthy primary and never to
  a replica. When no healthy primary exists, the write fails closed with
  `no_healthy_primary`; replicas are not promoted by the read routing path.
- **Strong reads** fail closed with `no_healthy_primary` during a primary
  outage. A ready replica does not serve them.
- **Bounded-stale and eventual reads** can continue on healthy replicas during
  a primary outage, but are marked `servedByReplica: true`,
  `authoritative: false`, and `settlementConfirmation: "unconfirmed"`.
- **Settlement status** uses `presentSettlementStatus` with the routing
  decision. A `confirmed` record is downgraded to `pending` with
  `confirmedAt: null` and `confirmation: "unconfirmed"` whenever the read was
  not served by the authoritative primary under a confirming contract. Stale
  replicas and eventual reads are never represented as confirmed settlement.

## Policy endpoint

`GET /api/read-consistency` returns the declared classes, the endpoint routing
table, and response header names. It does not expose replica topology,
hostnames, credentials, or live lag data. The response uses
`Cache-Control: private, no-store, max-age=0`.

## Configuration

The bounded-stale lag bound is `DEFAULT_BOUNDED_STALE_MAX_LAG_MS` (5000 ms). A
caller can request a stricter class with `stricterReadConsistency`; the router
enforces the route's declared class.

## Tests

- `apps/web/src/lib/read-consistency.test.ts` covers contracts, endpoint
  resolution, replica selection, exact lag boundaries, failover, write
  authority, settlement downgrade rules, and headers.
- `apps/web/src/app/api/read-consistency/route.test.ts` covers the policy
  endpoint and checks that topology and credentials are not exposed.
