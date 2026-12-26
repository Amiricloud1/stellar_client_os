/**
 * Wallet-Based Organization Workspaces with Scoped Membership (Issue #334).
 *
 * Enables campaign organizations to coordinate multiple contributors using
 * distinct Stellar wallet identities without sharing credentials or granting
 * blanket administrative rights. Organization membership is modeled separately
 * from campaign collaborator access, with explicit role scopes, expiring
 * invitations, immediate revocation, and append-only audit attribution.
 */

export const ORGANIZATION_WORKSPACE_SCHEMA_VERSION = "1.0.0";

export type OrgRole =
  | "owner"
  | "admin"
  | "treasurer"
  | "editor"
  | "analyst"
  | "viewer";

export type OrgScope =
  | "campaign:edit"
  | "campaign:payout"
  | "campaign:report"
  | "org:manage_members"
  | "org:manage_roles"
  | "org:view_audit";

export type AccessDomain = "organization" | "campaign_collaborator";

export type InvitationStatus = "pending" | "accepted" | "expired" | "revoked";
export type MemberStatus = "active" | "revoked";

export const ORG_ROLE_SCOPES: Readonly<Record<OrgRole, readonly OrgScope[]>> = {
  owner: [
    "campaign:edit",
    "campaign:payout",
    "campaign:report",
    "org:manage_members",
    "org:manage_roles",
    "org:view_audit",
  ],
  admin: [
    "campaign:edit",
    "campaign:report",
    "org:manage_members",
    "org:view_audit",
  ],
  treasurer: ["campaign:payout", "campaign:report", "org:view_audit"],
  editor: ["campaign:edit", "campaign:report"],
  analyst: ["campaign:report", "org:view_audit"],
  viewer: ["campaign:report"],
};

export type OrganizationWorkspaceErrorCode =
  | "ORG_ALREADY_EXISTS"
  | "ORG_NOT_FOUND"
  | "UNAUTHORIZED"
  | "INVITATION_NOT_FOUND"
  | "INVITATION_EXPIRED"
  | "INVITATION_NOT_PENDING"
  | "MEMBER_NOT_FOUND"
  | "MEMBER_ALREADY_ACTIVE"
  | "MEMBER_REVOKED"
  | "INVALID_INPUT"
  | "LAST_OWNER_PROTECTED";

export class OrganizationWorkspaceError extends Error {
  readonly code: OrganizationWorkspaceErrorCode;

  constructor(code: OrganizationWorkspaceErrorCode, message: string) {
    super(message);
    this.name = "OrganizationWorkspaceError";
    this.code = code;
  }
}

export interface OrganizationWorkspace {
  schemaVersion: string;
  orgId: string;
  name: string;
  createdBy: string;
  createdAt: string;
}

export interface OrgMember {
  orgId: string;
  wallet: string;
  role: OrgRole;
  scopes: OrgScope[];
  status: MemberStatus;
  joinedAt: string;
  invitedBy: string;
  revokedAt?: string;
  revokedBy?: string;
  revocationReason?: string;
}

export interface OrgInvitation {
  invitationId: string;
  orgId: string;
  inviteeWallet: string;
  role: OrgRole;
  scopes: OrgScope[];
  invitedBy: string;
  createdAt: string;
  expiresAt: string;
  status: InvitationStatus;
  acceptedAt?: string;
  revokedAt?: string;
  revokedBy?: string;
  revocationReason?: string;
}

export type CollaboratorScope = "campaign:edit" | "campaign:report";

/**
 * Campaign collaborator access is explicitly distinct from organization
 * membership and can never grant organization-management or payout rights.
 */
export interface CampaignCollaboratorGrant {
  campaignId: string;
  wallet: string;
  scopes: CollaboratorScope[];
  grantedBy: string;
  grantedAt: string;
  revokedAt?: string;
}

export interface OrgAuditEntry {
  auditId: string;
  orgId: string;
  actorWallet: string;
  accessDomain: AccessDomain;
  action: string;
  scope?: OrgScope;
  targetId?: string;
  allowed: boolean;
  reason?: string;
  timestamp: string;
  metadata?: Record<string, string>;
}

export interface AuthorizationDecision {
  allowed: boolean;
  reason?: string;
  auditEntry: OrgAuditEntry;
}

export interface CreateOrganizationInput {
  orgId: string;
  name: string;
  ownerWallet: string;
}

export interface InviteMemberInput {
  orgId: string;
  actorWallet: string;
  inviteeWallet: string;
  role: OrgRole;
  /** Optional narrower subset of scopes within the role's allowed scopes. */
  restrictedScopes?: OrgScope[];
  expiresInMs: number;
}

export interface AcceptInvitationInput {
  orgId: string;
  invitationId: string;
  actorWallet: string;
}

export interface RevokeInvitationInput {
  orgId: string;
  invitationId: string;
  actorWallet: string;
  reason?: string;
}

export interface RevokeMemberInput {
  orgId: string;
  actorWallet: string;
  targetWallet: string;
  reason?: string;
}

export interface UpdateMemberRoleInput {
  orgId: string;
  actorWallet: string;
  targetWallet: string;
  role: OrgRole;
  restrictedScopes?: OrgScope[];
}

export interface AuthorizeOrgActionInput {
  orgId: string;
  actorWallet: string;
  scope: OrgScope;
  action?: string;
  targetId?: string;
  metadata?: Record<string, string>;
}

export interface RegisterCollaboratorInput {
  campaignId: string;
  wallet: string;
  scopes: CollaboratorScope[];
  grantedBy: string;
}

function assertNonEmpty(value: string, field: string): void {
  if (!value || value.trim().length === 0) {
    throw new OrganizationWorkspaceError(
      "INVALID_INPUT",
      `${field} must be a non-empty string`,
    );
  }
}

function resolveScopesForRole(
  role: OrgRole,
  restrictedScopes?: OrgScope[],
): OrgScope[] {
  const roleScopes = ORG_ROLE_SCOPES[role];
  if (!roleScopes) {
    throw new OrganizationWorkspaceError("INVALID_INPUT", `Unknown role: ${role}`);
  }
  if (!restrictedScopes) {
    return [...roleScopes];
  }
  if (restrictedScopes.length === 0) {
    throw new OrganizationWorkspaceError(
      "INVALID_INPUT",
      "restrictedScopes must contain at least one scope when provided",
    );
  }
  const roleSet = new Set<OrgScope>(roleScopes);
  const deduped: OrgScope[] = [];
  for (const scope of restrictedScopes) {
    if (!roleSet.has(scope)) {
      throw new OrganizationWorkspaceError(
        "INVALID_INPUT",
        `Scope "${scope}" exceeds allowed scopes for role "${role}"`,
      );
    }
    if (!deduped.includes(scope)) {
      deduped.push(scope);
    }
  }
  return deduped;
}

export class OrganizationWorkspaceManager {
  private readonly clock: () => Date;
  private readonly organizations = new Map<string, OrganizationWorkspace>();
  private readonly members = new Map<string, Map<string, OrgMember>>();
  private readonly invitations = new Map<string, Map<string, OrgInvitation>>();
  private readonly auditLogs = new Map<string, OrgAuditEntry[]>();
  private readonly collaborators = new Map<string, Map<string, CampaignCollaboratorGrant>>();
  private idCounter = 0;

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  private nextId(prefix: string): string {
    this.idCounter += 1;
    return `${prefix}-${this.idCounter}`;
  }

  private getOrgOrThrow(orgId: string): OrganizationWorkspace {
    const org = this.organizations.get(orgId);
    if (!org) {
      throw new OrganizationWorkspaceError(
        "ORG_NOT_FOUND",
        `Organization "${orgId}" not found`,
      );
    }
    return org;
  }

  private recordAudit(entry: Omit<OrgAuditEntry, "auditId" | "timestamp">): OrgAuditEntry {
    const full: OrgAuditEntry = {
      ...entry,
      auditId: this.nextId("audit"),
      timestamp: this.clock().toISOString(),
    };
    const log = this.auditLogs.get(entry.orgId);
    if (log) {
      log.push(full);
    }
    return full;
  }

  private countActiveOwners(orgId: string): number {
    const orgMembers = this.members.get(orgId);
    if (!orgMembers) return 0;
    let count = 0;
    for (const member of orgMembers.values()) {
      if (member.status === "active" && member.role === "owner") {
        count += 1;
      }
    }
    return count;
  }

  createOrganization(input: CreateOrganizationInput): OrganizationWorkspace {
    assertNonEmpty(input.orgId, "orgId");
    assertNonEmpty(input.name, "name");
    assertNonEmpty(input.ownerWallet, "ownerWallet");

    if (this.organizations.has(input.orgId)) {
      throw new OrganizationWorkspaceError(
        "ORG_ALREADY_EXISTS",
        `Organization "${input.orgId}" already exists`,
      );
    }

    const nowIso = this.clock().toISOString();
    const org: OrganizationWorkspace = {
      schemaVersion: ORGANIZATION_WORKSPACE_SCHEMA_VERSION,
      orgId: input.orgId,
      name: input.name,
      createdBy: input.ownerWallet,
      createdAt: nowIso,
    };

    const ownerMember: OrgMember = {
      orgId: input.orgId,
      wallet: input.ownerWallet,
      role: "owner",
      scopes: [...ORG_ROLE_SCOPES.owner],
      status: "active",
      joinedAt: nowIso,
      invitedBy: input.ownerWallet,
    };

    this.organizations.set(input.orgId, org);
    this.members.set(input.orgId, new Map([[input.ownerWallet, ownerMember]]));
    this.invitations.set(input.orgId, new Map());
    this.auditLogs.set(input.orgId, []);

    this.recordAudit({
      orgId: input.orgId,
      actorWallet: input.ownerWallet,
      accessDomain: "organization",
      action: "org:create",
      targetId: input.orgId,
      allowed: true,
    });

    return { ...org };
  }

  inviteMember(input: InviteMemberInput): OrgInvitation {
    this.getOrgOrThrow(input.orgId);
    assertNonEmpty(input.actorWallet, "actorWallet");
    assertNonEmpty(input.inviteeWallet, "inviteeWallet");

    if (!Number.isFinite(input.expiresInMs) || input.expiresInMs <= 0) {
      throw new OrganizationWorkspaceError(
        "INVALID_INPUT",
        "expiresInMs must be a positive finite number",
      );
    }

    this.assertOrgAction({
      orgId: input.orgId,
      actorWallet: input.actorWallet,
      scope: "org:manage_members",
      action: "org:invite_member",
      targetId: input.inviteeWallet,
    });

    // Only an actor with org:manage_roles can invite a new owner.
    if (input.role === "owner") {
      this.assertOrgAction({
        orgId: input.orgId,
        actorWallet: input.actorWallet,
        scope: "org:manage_roles",
        action: "org:invite_owner",
        targetId: input.inviteeWallet,
      });
    }

    const existingMember = this.members.get(input.orgId)?.get(input.inviteeWallet);
    if (existingMember && existingMember.status === "active") {
      throw new OrganizationWorkspaceError(
        "MEMBER_ALREADY_ACTIVE",
        `Wallet "${input.inviteeWallet}" is already an active member of "${input.orgId}"`,
      );
    }

    const scopes = resolveScopesForRole(input.role, input.restrictedScopes);
    const now = this.clock();
    const invitation: OrgInvitation = {
      invitationId: this.nextId("inv"),
      orgId: input.orgId,
      inviteeWallet: input.inviteeWallet,
      role: input.role,
      scopes,
      invitedBy: input.actorWallet,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + input.expiresInMs).toISOString(),
      status: "pending",
    };

    this.invitations.get(input.orgId)!.set(invitation.invitationId, invitation);
    return { ...invitation, scopes: [...invitation.scopes] };
  }

  acceptInvitation(input: AcceptInvitationInput): OrgMember {
    this.getOrgOrThrow(input.orgId);
    assertNonEmpty(input.invitationId, "invitationId");
    assertNonEmpty(input.actorWallet, "actorWallet");

    const invitation = this.invitations.get(input.orgId)?.get(input.invitationId);
    if (!invitation) {
      throw new OrganizationWorkspaceError(
        "INVITATION_NOT_FOUND",
        `Invitation "${input.invitationId}" not found`,
      );
    }

    if (invitation.inviteeWallet !== input.actorWallet) {
      this.recordAudit({
        orgId: input.orgId,
        actorWallet: input.actorWallet,
        accessDomain: "organization",
        action: "org:accept_invitation",
        targetId: input.invitationId,
        allowed: false,
        reason: "Actor wallet does not match invitation invitee",
      });
      throw new OrganizationWorkspaceError(
        "UNAUTHORIZED",
        "Only the invited wallet may accept this invitation",
      );
    }

    if (invitation.status !== "pending") {
      throw new OrganizationWorkspaceError(
        "INVITATION_NOT_PENDING",
        `Invitation "${input.invitationId}" is "${invitation.status}"`,
      );
    }

    const now = this.clock();
    if (now.getTime() >= new Date(invitation.expiresAt).getTime()) {
      invitation.status = "expired";
      this.recordAudit({
        orgId: input.orgId,
        actorWallet: input.actorWallet,
        accessDomain: "organization",
        action: "org:accept_invitation",
        targetId: input.invitationId,
        allowed: false,
        reason: "Invitation expired",
      });
      throw new OrganizationWorkspaceError(
        "INVITATION_EXPIRED",
        `Invitation "${input.invitationId}" expired at ${invitation.expiresAt}`,
      );
    }

    const nowIso = now.toISOString();
    invitation.status = "accepted";
    invitation.acceptedAt = nowIso;

    const member: OrgMember = {
      orgId: input.orgId,
      wallet: invitation.inviteeWallet,
      role: invitation.role,
      scopes: [...invitation.scopes],
      status: "active",
      joinedAt: nowIso,
      invitedBy: invitation.invitedBy,
    };

    this.members.get(input.orgId)!.set(member.wallet, member);

    this.recordAudit({
      orgId: input.orgId,
      actorWallet: input.actorWallet,
      accessDomain: "organization",
      action: "org:accept_invitation",
      targetId: input.invitationId,
      allowed: true,
      metadata: { role: member.role },
    });

    return { ...member, scopes: [...member.scopes] };
  }

  revokeInvitation(input: RevokeInvitationInput): OrgInvitation {
    this.getOrgOrThrow(input.orgId);
    this.assertOrgAction({
      orgId: input.orgId,
      actorWallet: input.actorWallet,
      scope: "org:manage_members",
      action: "org:revoke_invitation",
      targetId: input.invitationId,
    });

    const invitation = this.invitations.get(input.orgId)?.get(input.invitationId);
    if (!invitation) {
      throw new OrganizationWorkspaceError(
        "INVITATION_NOT_FOUND",
        `Invitation "${input.invitationId}" not found`,
      );
    }
    if (invitation.status !== "pending") {
      throw new OrganizationWorkspaceError(
        "INVITATION_NOT_PENDING",
        `Invitation "${input.invitationId}" is "${invitation.status}"`,
      );
    }

    invitation.status = "revoked";
    invitation.revokedAt = this.clock().toISOString();
    invitation.revokedBy = input.actorWallet;
    invitation.revocationReason = input.reason;

    return { ...invitation, scopes: [...invitation.scopes] };
  }

  revokeMember(input: RevokeMemberInput): OrgMember {
    this.getOrgOrThrow(input.orgId);
    this.assertOrgAction({
      orgId: input.orgId,
      actorWallet: input.actorWallet,
      scope: "org:manage_members",
      action: "org:revoke_member",
      targetId: input.targetWallet,
    });

    const member = this.members.get(input.orgId)?.get(input.targetWallet);
    if (!member) {
      throw new OrganizationWorkspaceError(
        "MEMBER_NOT_FOUND",
        `Member "${input.targetWallet}" not found in "${input.orgId}"`,
      );
    }
    if (member.status === "revoked") {
      throw new OrganizationWorkspaceError(
        "MEMBER_REVOKED",
        `Member "${input.targetWallet}" is already revoked`,
      );
    }
    if (member.role === "owner" && this.countActiveOwners(input.orgId) <= 1) {
      throw new OrganizationWorkspaceError(
        "LAST_OWNER_PROTECTED",
        "Cannot revoke the last active organization owner",
      );
    }

    member.status = "revoked";
    member.revokedAt = this.clock().toISOString();
    member.revokedBy = input.actorWallet;
    member.revocationReason = input.reason;

    return { ...member, scopes: [...member.scopes] };
  }

  updateMemberRole(input: UpdateMemberRoleInput): OrgMember {
    this.getOrgOrThrow(input.orgId);
    this.assertOrgAction({
      orgId: input.orgId,
      actorWallet: input.actorWallet,
      scope: "org:manage_roles",
      action: "org:update_member_role",
      targetId: input.targetWallet,
    });

    const member = this.members.get(input.orgId)?.get(input.targetWallet);
    if (!member) {
      throw new OrganizationWorkspaceError(
        "MEMBER_NOT_FOUND",
        `Member "${input.targetWallet}" not found in "${input.orgId}"`,
      );
    }
    if (member.status !== "active") {
      throw new OrganizationWorkspaceError(
        "MEMBER_REVOKED",
        `Cannot update role for revoked member "${input.targetWallet}"`,
      );
    }
    if (
      member.role === "owner" &&
      input.role !== "owner" &&
      this.countActiveOwners(input.orgId) <= 1
    ) {
      throw new OrganizationWorkspaceError(
        "LAST_OWNER_PROTECTED",
        "Cannot demote the last active organization owner",
      );
    }

    member.role = input.role;
    member.scopes = resolveScopesForRole(input.role, input.restrictedScopes);
    return { ...member, scopes: [...member.scopes] };
  }

  /**
   * Registers a campaign-level collaborator grant. Collaborators are tracked
   * separately from organization members and cannot authorize organization
   * workspace operations.
   */
  registerCampaignCollaborator(
    input: RegisterCollaboratorInput,
  ): CampaignCollaboratorGrant {
    assertNonEmpty(input.campaignId, "campaignId");
    assertNonEmpty(input.wallet, "wallet");
    assertNonEmpty(input.grantedBy, "grantedBy");
    if (input.scopes.length === 0) {
      throw new OrganizationWorkspaceError(
        "INVALID_INPUT",
        "Collaborator must be granted at least one scope",
      );
    }

    const grant: CampaignCollaboratorGrant = {
      campaignId: input.campaignId,
      wallet: input.wallet,
      scopes: [...new Set(input.scopes)],
      grantedBy: input.grantedBy,
      grantedAt: this.clock().toISOString(),
    };

    let campMap = this.collaborators.get(input.campaignId);
    if (!campMap) {
      campMap = new Map();
      this.collaborators.set(input.campaignId, campMap);
    }
    campMap.set(input.wallet, grant);
    return { ...grant, scopes: [...grant.scopes] };
  }

  hasCollaboratorScope(
    campaignId: string,
    wallet: string,
    scope: CollaboratorScope,
  ): boolean {
    const grant = this.collaborators.get(campaignId)?.get(wallet);
    if (!grant || grant.revokedAt) return false;
    return grant.scopes.includes(scope);
  }

  authorizeOrgAction(input: AuthorizeOrgActionInput): AuthorizationDecision {
    this.getOrgOrThrow(input.orgId);
    const member = this.members.get(input.orgId)?.get(input.actorWallet);
    const actionName = input.action ?? input.scope;

    if (!member) {
      const auditEntry = this.recordAudit({
        orgId: input.orgId,
        actorWallet: input.actorWallet,
        accessDomain: "organization",
        action: actionName,
        scope: input.scope,
        targetId: input.targetId,
        allowed: false,
        reason: "Actor is not a member of this organization",
        metadata: input.metadata,
      });
      return { allowed: false, reason: auditEntry.reason, auditEntry };
    }

    if (member.status !== "active") {
      const auditEntry = this.recordAudit({
        orgId: input.orgId,
        actorWallet: input.actorWallet,
        accessDomain: "organization",
        action: actionName,
        scope: input.scope,
        targetId: input.targetId,
        allowed: false,
        reason: "Organization membership has been revoked",
        metadata: input.metadata,
      });
      return { allowed: false, reason: auditEntry.reason, auditEntry };
    }

    if (!member.scopes.includes(input.scope)) {
      const auditEntry = this.recordAudit({
        orgId: input.orgId,
        actorWallet: input.actorWallet,
        accessDomain: "organization",
        action: actionName,
        scope: input.scope,
        targetId: input.targetId,
        allowed: false,
        reason: `Role "${member.role}" lacks required scope "${input.scope}"`,
        metadata: input.metadata,
      });
      return { allowed: false, reason: auditEntry.reason, auditEntry };
    }

    const auditEntry = this.recordAudit({
      orgId: input.orgId,
      actorWallet: input.actorWallet,
      accessDomain: "organization",
      action: actionName,
      scope: input.scope,
      targetId: input.targetId,
      allowed: true,
      metadata: input.metadata,
    });
    return { allowed: true, auditEntry };
  }

  assertOrgAction(input: AuthorizeOrgActionInput): OrgAuditEntry {
    const decision = this.authorizeOrgAction(input);
    if (!decision.allowed) {
      throw new OrganizationWorkspaceError(
        "UNAUTHORIZED",
        decision.reason ?? `Unauthorized action "${input.scope}"`,
      );
    }
    return decision.auditEntry;
  }

  getOrganization(orgId: string): OrganizationWorkspace {
    return { ...this.getOrgOrThrow(orgId) };
  }

  listMembers(orgId: string): OrgMember[] {
    this.getOrgOrThrow(orgId);
    return Array.from(this.members.get(orgId)!.values()).map((m) => ({
      ...m,
      scopes: [...m.scopes],
    }));
  }

  getAuditLog(orgId: string, actorWallet: string): OrgAuditEntry[] {
    this.assertOrgAction({
      orgId,
      actorWallet,
      scope: "org:view_audit",
      action: "org:read_audit_log",
    });
    return (this.auditLogs.get(orgId) ?? []).map((entry) => ({
      ...entry,
      metadata: entry.metadata ? { ...entry.metadata } : undefined,
    }));
  }
}
