# API Consumer Identities and Scoped Access Tokens

Issue #384 replaces broad shared partner credentials with revocable,
least-privilege API consumer identities.

## Model

### Identity

An API consumer identity belongs to one owner (for example a partner
organization) and holds a status, issued token ids, and a rotation history.

Fields:

| Field | Meaning |
| --- | --- |
| `id` | Stable identity id. |
| `owner` | Owner identifier recorded on every token and audit entry. |
| `name` | Human-readable integration name. |
| `description` | Optional notes. |
| `status` | `active` or `disabled`. |
| `createdAt`, `updatedAt` | Unix timestamps in ms. |
| `tokenIds` | Tokens issued for this identity. |
| `rotationHistory` | `issued`, `rotated`, and `revoked` entries. |

Disabled identities cannot issue or rotate tokens, and all their tokens fail
authorization with `identity_disabled`.

### Scoped token

Each token is bound to:

- `owner` — copied from the identity.
- `expiresAt` — absolute expiry in milliseconds. Default lifetime is 90 days.
- `scopes` — non-empty subset of:
  - `campaigns:read`
  - `campaigns:write`
  - `donations:read`
  - `settlements:read`
  - `analytics:read`
  - `webhooks:manage`
- `networks` — non-empty subset of `testnet`, `mainnet`.
- `rateClass` — `basic`, `pro`, or `enterprise`.
- `label` — optional operator label.
- `rotationOf` — previous token id for replacement tokens.
- `replacedBy` — replacement token id for rotated tokens.
- `overlapValidUntil` — last instant the old token is accepted during rotation.
- `revokedAt`, `revocationReason` — immediate revocation metadata.

## Verifier-safe storage

Plaintext tokens are returned **once** when issued or rotated. The registry
stores only:

- `tokenPrefix` — the first 12 characters, for display and support.
- `verifierHash` — the SHA-256 hex digest of the complete bearer token.
- `hashAlgorithm` — always `sha256`.

The wire format is `fca_<tokenId>_<secret>`. `tokenId` is a public lookup id;
the secret has 256 bits of entropy. Verification compares the SHA-256 digest of
the presented token against the stored digest with `timingSafeEqual`.

No API response, audit entry, log line, or serialized registry snapshot
contains the plaintext secret. `toVerifierSafeSnapshot()` and token metadata
helpers omit the verifier hash as well.

## Authorization rules

`ApiConsumerRegistry.authenticate()` checks, in order:

1. Token is present and well-formed.
2. Token id exists and the verifier hash matches.
3. Identity exists and is `active`.
4. Token is not revoked.
5. Token is not expired (`now >= expiresAt` is rejected).
6. If the token was rotated, the overlap window has not ended
   (`now >= overlapValidUntil` is rejected).
7. Requested network, if supplied, is allowed by `networks`.
8. Every required scope is present in `scopes`.

Failures return a machine-readable reason:

- `missing_token`, `malformed_token`, `invalid_token`
- `identity_not_found`, `identity_disabled`
- `token_revoked`, `token_expired`, `rotation_overlap_expired`
- `network_not_allowed` (with `allowedNetworks`)
- `scope_not_allowed` (with `missingScopes`)

Only a fresh, chain-confirmed-style authorization returns a principal with
`consumerId`, `owner`, `tokenId`, `scopes`, `networks`, `rateClass`, and
`expiresAt`.

## Revocation latency

Revocation sets `revokedAt` and takes effect on the very next authorization
check with zero delay. A request at the same clock instant as the revocation is
already rejected with `token_revoked`. Revocation is idempotent and appends one
`revoked` history entry.

## Expiry and rotation overlap

- Expiry is exclusive at the boundary: a token is valid while
  `now < expiresAt`; at `now == expiresAt` it is rejected with `token_expired`.
- Rotation issues a replacement token immediately. The previous token remains
  valid until `overlapValidUntil = min(old.expiresAt, rotationTime + overlapMs)`.
  At `now >= overlapValidUntil` it is rejected with
  `rotation_overlap_expired`.
- Default overlap is 24 hours. Allowed overlap is `0` to 30 days inclusive.
- Rotation can narrow scopes, networks, rate class, label, and expiry. It
  cannot change owner.
- A rotated or revoked token cannot be rotated again.

## Audit attribution

Every action appends an audit entry with `actor`, `consumerId`, `owner`,
`tokenId` (when applicable), timestamp, reason, optional `requestId`, and
metadata such as scopes, networks, and rate class.

Actions:

- `identity_created`, `identity_disabled`
- `token_issued`, `token_rotated`, `token_revoked`
- `request_authorized`, `request_denied`

Authorized requests attribute `actor` from the caller-provided actor or the
token owner. Denied requests record the denial reason and never contain the
presented token in metadata.

## Admin HTTP API

`GET /api/admin/api-consumers` — list identities with token metadata.
`POST /api/admin/api-consumers` — perform one of:

- `create_identity`
- `issue_token` — returns plaintext `token` once plus `tokenMetadata`
- `rotate_token` — returns the new plaintext `token` once plus metadata
- `revoke_token` — revokes immediately
- `disable_identity` — disables the identity and all its tokens

All admin requests require `Authorization: Bearer <ADMIN_API_KEY>` using the
centralized admin policy; the route fails closed with `503` when the key is not
configured. Responses use `Cache-Control: private, no-store, max-age=0`.

Example issue request:

```json
{
  "action": "issue_token",
  "consumerId": "consumer_123",
  "actor": "ops@fundable.network",
  "scopes": ["campaigns:read", "donations:read"],
  "networks": ["testnet"],
  "rateClass": "pro",
  "ttlMs": 7776000000
}
```

## Persistence

`migrations/009_api_consumer_identities.sql` adds:

- `api_consumer_identities`
- `api_consumer_tokens` (hash and prefix only; CHECK constraints enforce the
  verifier hash shape and non-empty scopes/networks)
- `api_consumer_rotation_history`
- `api_consumer_audit_log` (CHECK constraint blocks secret-like metadata keys)

## Modules

- `apps/web/src/lib/api-consumer-identity.ts` — registry, validation, token
  hashing/verification, rotation, revocation, and audit logic.
- `apps/web/src/app/api/admin/api-consumers/route.ts` — privileged admin API.
