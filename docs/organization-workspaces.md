# Wallet-Based Organization Workspaces (Issue #334)

`OrganizationWorkspaceManager` in `packages/sdk/src/organization-workspace.ts` models multi-contributor organization workspaces keyed by Stellar wallet addresses without sharing private keys or granting blanket admin access.

## Key Capabilities

- **Scoped Role Model**: Distinct roles (`owner`, `admin`, `treasurer`, `editor`, `analyst`, `viewer`) map to least-privilege scopes (`campaign:edit`, `campaign:payout`, `campaign:report`, `org:manage_members`, `org:manage_roles`, `org:view_audit`) and support optional narrower `restrictedScopes`.
- **Distinct from Campaign Collaborators**: `CampaignCollaboratorGrant` is stored in a separate domain and cannot satisfy organization workspace authorization checks.
- **Expiring Invitations & Immediate Revocation**: Invitations expire strictly at `now >= expiresAt`; revoking a member immediately denies subsequent actions while preserving the last active owner invariant.
- **Audit Attribution**: Every allow and deny decision appends an `OrgAuditEntry` attributed to the actor wallet, accessible only to members with `org:view_audit`.

## Public Schema

See [organization-workspace-v1.schema.json](./schemas/organization-workspace-v1.schema.json).
