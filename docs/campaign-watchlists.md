# Personalized Campaign Watchlists with Privacy-Safe Sharing

Private-by-default campaign watchlists with explicit share scopes, link expiry, immediate revocation, and bounded anonymous curator identifiers (`packages/sdk/src/campaign-watchlist.ts`).

## Privacy & Authorization Invariants

- Watchlists are created with `visibility: "private"`.
- Private reads and mutations require an active connected wallet session (`connectWallet` / `disconnectWallet`); disconnecting revokes private access (`WALLET_DISCONNECTED`) and non-owners receive `UNAUTHORIZED`.
- `deriveAnonymousCuratorId(wallet, salt)` produces a bounded 21-character identifier (`anon_<16 hex>`).

## Scoped Sharing

`createShareLink(ownerWallet, watchlistId, { scope, expiresInSeconds })` supports:
- `campaigns_only`: exposes campaign IDs and timestamps only.
- `campaigns_and_notes`: additionally includes curator notes.

`readSharedWatchlist(shareToken)` never exposes `ownerWallet` or `engagementHistory`, and enforces `SHARE_REVOKED`, `SHARE_EXPIRED`, and `NOT_FOUND` (on deletion).
