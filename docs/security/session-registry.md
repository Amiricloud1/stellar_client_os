# Session Registry

Active app sessions are tracked with privacy-safe metadata:

- Stored: session id, subject id, hashed device identifier, optional device label, public wallet address/network context, created/last-active/expiry timestamps, revocation status.
- Not stored: raw device identifiers, session secrets, private keys, signing material.
- Revocation: per-session revocation and revoke-all-others; revoked/expired sessions fail closed.
- Retention: expired/revoked records are pruned after the retention window.

API:
- `GET /api/me/sessions` (requires `x-subject-id`, optional `x-session-id`)
- `POST /api/me/sessions` (creates session; returns opaque token once)
- `DELETE /api/me/sessions/:id` (revokes owned session)
