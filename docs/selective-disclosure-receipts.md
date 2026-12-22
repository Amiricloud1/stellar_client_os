# Selective-Disclosure Donor Receipts

Issue #389 adds a signed, minimal proof format that lets a donor share a
contribution or impact claim publicly without publishing their wallet address,
identity, or unrelated transaction history.

The published JSON Schema lives at
[`docs/schemas/selective-disclosure-claim-v1.schema.json`](schemas/selective-disclosure-claim-v1.schema.json).

## Privacy properties

- **Explicit disclosure only.** A claim contains only the fields the donor
  selected from the fixed allowlist. Private fields (`donorAddress`,
  `walletAddress`, `email`, `phone`, `transactionHash`, `receiptHash`,
  `accountId`, etc.) are rejected even if requested.
- **No private account data at verification.** Verifiers need only the claim,
  the issuer's public key, the expected audience, the clock and revocation
  lists. They never read donor accounts, wallets or the private receipt.
- **No receipt contents published.** `evidenceCommitment` is a SHA-256
  commitment to the private receipt. The receipt can later be revealed to
  check the commitment, but is not part of the claim.
- **Unlinkable across campaigns.** `campaignScope` is an HMAC-derived opaque
  pseudonym per (donor, campaign). Claims for the same donor in different
  campaigns have no shared stable handle.
- **Audience-bound and time-bound.** A proof is valid only for its stated
  `audience` and before `expiresAt` (maximum 30-day lifetime).
- **Revocable.** Verification accepts revoked consent ids and revoked claim
  ids, so a donor can withdraw consent.

## Claim format

```json
{
  "schemaVersion": 1,
  "claimId": "clm_abc123456789",
  "issuer": "fundable-donor-receipts",
  "keyId": "sha256:0123456789abcdef",
  "algorithm": "ed25519",
  "audience": "https://verify.example.org",
  "issuedAt": "2026-12-22T10:00:00.000Z",
  "expiresAt": "2026-12-29T10:00:00.000Z",
  "consentId": "consent_campaign_a_123",
  "campaignScope": "scope_0123456789abcdef0123456789abcdef",
  "evidenceCommitment": "8de0b77999758df94f1a5ea0b809be85696cf6b17d1381a3f6f62e8f31d96e01",
  "disclosedFields": [
    "campaignId",
    "contributionAmount",
    "contributionCurrency",
    "plantedAt",
    "treeCount"
  ],
  "disclosed": {
    "campaignId": "camp-1",
    "contributionAmount": "100",
    "contributionCurrency": "XLM",
    "plantedAt": "2026-06-15",
    "treeCount": 42
  },
  "signature": "<base64 ed25519 signature>"
}
```

| Field | Meaning |
|-------|---------|
| `schemaVersion` | Always `1`. |
| `claimId` | Unique claim handle (`clm_` + 8–32 alphanumeric chars). |
| `issuer` | Public issuer label. |
| `keyId` | Issuer public key fingerprint (`sha256:` + 16 hex chars). |
| `algorithm` | Always `ed25519`. |
| `audience` | Intended verifier/audience identifier. |
| `issuedAt` / `expiresAt` | ISO-8601 validity window; `expiresAt` must be after `issuedAt` and within 30 days. |
| `consentId` | Opaque consent handle used for revocation. Use a per-campaign consent id so proofs cannot be linked through consent. |
| `campaignScope` | Opaque per-campaign pseudonym (`scope_` + 32 hex chars). |
| `evidenceCommitment` | Lowercase SHA-256 hex digest of the canonical private evidence object. |
| `disclosedFields` | Sorted list of disclosed field names; must exactly match the keys in `disclosed`. |
| `disclosed` | Minimal disclosed values only. |
| `signature` | Base64 Ed25519 signature over the domain-separated canonical claim (all fields except `signature`). |

### Allowed disclosed fields

`campaignId`, `campaignTitle`, `region`, `plantedAt`, `treeCount`,
`co2Tonnes`, `contributionAmount`, `contributionCurrency`,
`donorDisplayName`.

At least one field is required. Values are validated and normalized
(strings trimmed, currency uppercased, amounts as decimal strings, real
calendar dates for `plantedAt`, non-negative whole numbers for `treeCount`).

### Forbidden fields

Any field matching wallet, address, email, phone, transaction, receipt id/hash,
account, secret, private key, signature, nonce, nullifier, IP address, identity
or donor id patterns is rejected with `FORBIDDEN_DISCLOSED_FIELD`, including
inside the top-level claim wrapper.

## Campaign scoping and cross-campaign correlation limits

```
campaignScope = "scope_" + hex(HMAC-SHA256(scopeSecret, campaignId + "\0" + donorRef)).slice(0, 32)
```

- `donorRef` and `scopeSecret` are server-held and never included in the claim.
- Same donor + same campaign + same secret → same scope.
- Same donor + different campaign → independent scopes; the secret is not
  published, so external verifiers cannot brute-force a wallet reference from
  the scope.
- `checkCrossCampaignCorrelation(claims)` flags a set of claims when a
  `campaignScope`, `consentId` or `claimId` appears under more than one
  disclosed `campaignId`. Claims that do not disclose `campaignId` are treated
  as separate campaigns by scope, so unlabelled claims cannot be correlated
  with each other either.

## Signing

- Canonicalization: JSON with object keys sorted recursively and `undefined`
  entries removed; `signature` is excluded.
- Signing payload:
  `fundable-selective-disclosure-receipt-v1\n<canonical claim>`.
- Algorithm: Ed25519. The issuer derives its `keyId` from the SPKI public key
  DER (`sha256:<first 16 hex chars>`).
- Any modification to `disclosed`, `audience`, `expiresAt`, `consentId`,
  `campaignScope`, `evidenceCommitment`, `issuer`, `keyId` or `claimId`
  invalidates the signature.

## Verification

```ts
verifySelectiveDisclosureClaim(claim, {
  trustedIssuers: [{ issuer, keyId?, publicKeyPem, revoked? }],
  expectedAudience: "https://verify.example.org",
  now: Date.now(),
  revokedConsentIds: [],
  revokedClaimIds: [],
  expectedCampaignScope: undefined,
  clockSkewMs: 0,
});
```

Result is either `{ verified: true, ...publicDisclosedFields }` or
`{ verified: false, code, reason }`.

| Code | When |
|------|------|
| `INVALID_CLAIM` | Malformed shape, unsupported version/algorithm, bad key id/scope/commitment/dates or non-canonical values |
| `FORBIDDEN_FIELD_LEAK` | A private/forbidden field appears in `disclosed` or at the top level |
| `DISCLOSED_FIELD_NOT_ALLOWED` | A disclosed field is not in the allowlist |
| `DISCLOSED_FIELD_MISMATCH` | `disclosedFields` does not exactly match the keys in `disclosed` |
| `INVALID_DISCLOSED_VALUE` | A disclosed value fails validation or is not in normalized form |
| `UNTRUSTED_ISSUER` | No trusted issuer/key matches the claim's issuer, key id and public key |
| `ISSUER_REVOKED` | The trusted issuer key is marked revoked |
| `INVALID_SIGNATURE` | Signature verification fails (tampered content or wrong key) |
| `AUDIENCE_MISMATCH` | Claim audience differs from the verifier's expected audience |
| `NOT_YET_VALID` | Current time is before `issuedAt` beyond any allowed clock skew |
| `EXPIRED` | Current time is at or after `expiresAt` (exact boundary is expired) |
| `REVOKED_CONSENT` | `consentId` is in `revokedConsentIds` or `claimId` is in `revokedClaimIds` |
| `CAMPAIGN_SCOPE_MISMATCH` | Optional `expectedCampaignScope` does not match the claim |

## API

### Issue a claim

```
POST /api/campaigns/{id}/selective-disclosure-receipt
```

```json
{
  "donorRef": "<private donor reference>",
  "evidence": { "campaignId": "camp-1", "amount": "100", "txHash": "..." },
  "audience": "https://verify.example.org",
  "consentId": "consent_campaign_a_123",
  "disclose": {
    "campaignId": "camp-1",
    "treeCount": 42,
    "contributionAmount": "100",
    "contributionCurrency": "xlm",
    "plantedAt": "2026-06-15"
  },
  "issuedAt": "2026-12-22T10:00:00.000Z",
  "expiresAt": "2026-12-29T10:00:00.000Z"
}
```

Returns `201` with `{ success: true, claim }`. The private `donorRef`,
`evidence` and scope secret never appear in the response. If
`evidence.campaignId` is present it must match the URL campaign id.

### Verify a claim

```
PUT /api/campaigns/{id}/selective-disclosure-receipt
```

```json
{
  "claim": { "...": "signed claim" },
  "audience": "https://verify.example.org"
}
```

Returns `200` with `{ success: true, verified: true, ... }` or
`{ success: true, verified: false, code, reason }`. A valid-looking claim whose
disclosed `campaignId` does not match the URL campaign returns
`verified: false` with `code: "CAMPAIGN_SCOPE_MISMATCH"`.

### Server configuration

| Variable | Use |
|----------|-----|
| `SELECTIVE_DISCLOSURE_ISSUER_PRIVATE_KEY` | Ed25519 PKCS#8 PEM used to sign claims (POST) |
| `SELECTIVE_DISCLOSURE_ISSUER_PUBLIC_KEY` | Ed25519 SPKI PEM used to verify claims (PUT) |
| `SELECTIVE_DISCLOSURE_SCOPE_SECRET` | Server secret (>= 16 chars) for `campaignScope` derivation (POST) |
| `SELECTIVE_DISCLOSURE_ISSUER` | Issuer label (default `fundable-donor-receipts`) |
| `SELECTIVE_DISCLOSURE_REVOKED_CONSENTS` | Comma-separated revoked consent ids (PUT) |
| `SELECTIVE_DISCLOSURE_REVOKED_CLAIMS` | Comma-separated revoked claim ids (PUT) |

Missing issuance or verification configuration returns `503 policy_unavailable`
(fail closed). Invalid issuance input returns `400` with the error code.

## Tests

```bash
cd apps/web && npx vitest run \
  src/lib/__tests__/selective-disclosure-receipt.test.ts \
  "src/app/api/campaigns/[id]/selective-disclosure-receipt/route.test.ts"
```

The tests cover claim creation, deterministic signing, canonicalization,
minimal disclosure/private-field rejection, value and time-window validation,
altered claims, wrong audience/campaign scope, expired proofs at the exact
boundary, revoked consent/claims, untrusted/revoked issuer keys, malformed
claims, cross-campaign correlation isolation and the HTTP issue/verify routes.
