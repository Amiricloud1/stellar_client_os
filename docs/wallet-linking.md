# Multi-Wallet Account Linking

This capability lets an authenticated subject associate multiple Stellar wallet addresses with one account after proving control of each address.

## Scope / invariants

- Existing auth, privacy, and accounting invariants are preserved.
- No private keys, secret seeds, raw signatures, or session secrets are stored.
- Linked-wallet records store public addresses only.
- A wallet address can be actively linked to only one subject at a time.
- Each subject has at most one canonical primary linked wallet.
- Linking/unlinking/primary changes require a fresh challenge and valid wallet signature.

## API

All endpoints require the existing authenticated subject header boundary:

- `x-subject-id: <subject-id>`

Endpoints:

- `GET /api/me/wallets?includeAudit=true|false` - list subject-scoped linked wallets; optional subject-scoped audit events.
- `POST /api/me/wallets/challenges` - issue challenge for `link`, `unlink`, or `set_primary`.
- `POST /api/me/wallets/challenges/verify` - verify signed challenge and apply action.

### Challenge flow

1. Client calls `POST /api/me/wallets/challenges` with `{ action, address, network? }`.
2. Server returns a deterministic, time-bounded message containing subject, action, address, network, challenge id, nonce, and expiry.
3. Client signs the exact message bytes with the target Stellar ed25519 key and submits `{ challengeId, signature }` as base64.
4. Server verifies signature, enforces replay/expiry/attempt limits and ownership invariants, then applies the action and records an audit event.

## Security controls

- **Proof of control:** ed25519 signature verification against the challenged public address.
- **Replay protection:** single-use challenge IDs and consumed proof hashes; verified challenges cannot be reused.
- **Expiry/attempt limits:** challenges expire (default 10 minutes) and fail closed after max attempts.
- **Takeover prevention:** address already linked to another subject is rejected; verification re-checks invariants.
- **Primary-wallet policy:** first linked wallet becomes primary; primary cannot be unlinked while other linked wallets exist; primary changes are explicit.
- **Audit events:** append-only in-memory/service audit records for challenge issuance, success, rejection, unlink, and primary changes. Audit records exclude secrets/signatures.
- **Disclosure boundaries:** list/audit responses are subject-scoped and contain only public wallet metadata/audit fields.

## Data model

Implemented as a service registry (`apps/web/src/services/wallet-link-registry.service.ts`) with:
- linked wallet records (subject, address, network, primary, status, timestamps)
- challenge records (nonce, message, expiry, status, attempts)
- audit events (subject-scoped action log)

This keeps the change limited to the capability and follows existing web service patterns. Durable DB migration can be added when account persistence is introduced repo-wide.

## Tests

`apps/web/src/services/__tests__/wallet-link-registry.service.test.ts` covers:
- valid challenge/proof link flow
- takeover attempt (wrong signer)
- replay rejection
- expiry boundary
- attempt limit boundary
- duplicate link across subjects
- wallet rotation + canonical primary policy + unlink
- subject-scoped disclosure boundaries

`apps/web/src/app/api/me/wallets/route.test.ts` covers auth boundary and API flow.
