# Delegated Campaign Administration (Issue #341)

`DelegatedAdminManager` in `packages/sdk/src/delegated-admin.ts` lets campaign wallet owners delegate narrowly scoped operational actions while retaining exclusive control over funds, payout destinations, ownership, and permission grants.

## Security Guarantees

- **Strict Capability Whitelist**: Only `campaign:update_metadata`, `campaign:post_update`, `campaign:submit_milestone_evidence`, and `campaign:manage_tags` are delegable.
- **Owner-Only Operations**: `campaign:transfer_ownership`, `campaign:change_payout_destination`, `campaign:grant_delegation`, `campaign:revoke_delegation`, and `campaign:withdraw_funds` are hard-blocked for delegates.
- **Bounded Grants**: Every delegation specifies an `expiresAt` timestamp and `maxActions` ceiling.
- **Immediate Revocation**: `revokeDelegation` takes effect immediately for all subsequent delegated calls.

## Public Schema

See [delegated-admin-v1.schema.json](./schemas/delegated-admin-v1.schema.json).
