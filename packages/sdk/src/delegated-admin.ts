/**
 * Delegated Campaign Administration with Capability Revocation (Issue #341).
 *
 * Allows campaign wallet owners to delegate narrowly scoped operational
 * capabilities with expiry timestamps, maximum action counts, and immediate
 * revocation while retaining exclusive control over ownership, payout
 * destinations, fund withdrawals, and permission grants.
 */

export const DELEGATED_ADMIN_SCHEMA_VERSION = "1.0.0";

export type DelegableCapability =
  | "campaign:update_metadata"
  | "campaign:post_update"
  | "campaign:submit_milestone_evidence"
  | "campaign:manage_tags";

export type OwnerOnlyOperation =
  | "campaign:transfer_ownership"
  | "campaign:change_payout_destination"
  | "campaign:grant_delegation"
  | "campaign:revoke_delegation"
  | "campaign:withdraw_funds";

export type CampaignOperation = DelegableCapability | OwnerOnlyOperation;

export const DELEGABLE_CAPABILITIES: readonly DelegableCapability[] = [
  "campaign:update_metadata",
  "campaign:post_update",
  "campaign:submit_milestone_evidence",
  "campaign:manage_tags",
];

export const OWNER_ONLY_OPERATIONS: readonly OwnerOnlyOperation[] = [
  "campaign:transfer_ownership",
  "campaign:change_payout_destination",
  "campaign:grant_delegation",
  "campaign:revoke_delegation",
  "campaign:withdraw_funds",
];

const DELEGABLE_SET = new Set<string>(DELEGABLE_CAPABILITIES);
const OWNER_ONLY_SET = new Set<string>(OWNER_ONLY_OPERATIONS);

export type DelegatedAdminErrorCode =
  | "CAMPAIGN_ALREADY_REGISTERED"
  | "CAMPAIGN_NOT_FOUND"
  | "GRANT_NOT_FOUND"
  | "UNAUTHORIZED"
  | "OWNER_ONLY_OPERATION"
  | "CAPABILITY_NOT_GRANTED"
  | "GRANT_REVOKED"
  | "GRANT_EXPIRED"
  | "ACTION_LIMIT_EXCEEDED"
  | "INVALID_INPUT";

export class DelegatedAdminError extends Error {
  readonly code: DelegatedAdminErrorCode;

  constructor(code: DelegatedAdminErrorCode, message: string) {
    super(message);
    this.name = "DelegatedAdminError";
    this.code = code;
  }
}

export interface DelegationGrant {
  schemaVersion: string;
  grantId: string;
  campaignId: string;
  ownerWallet: string;
  delegateWallet: string;
  capabilities: DelegableCapability[];
  maxActions: number;
  actionsUsed: number;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  revokedBy?: string;
  revocationReason?: string;
}

export interface DelegatedActionRecord {
  actionId: string;
  grantId: string;
  campaignId: string;
  actorWallet: string;
  operation: CampaignOperation;
  allowed: boolean;
  reason?: string;
  timestamp: string;
}

export interface GrantDelegationInput {
  campaignId: string;
  ownerWallet: string;
  delegateWallet: string;
  capabilities: DelegableCapability[];
  expiresInMs: number;
  maxActions: number;
}

export interface RevokeDelegationInput {
  grantId: string;
  actorWallet: string;
  reason?: string;
}

export interface ExecuteDelegatedActionInput {
  grantId: string;
  actorWallet: string;
  operation: CampaignOperation;
}

function assertNonEmpty(value: string, field: string): void {
  if (!value || value.trim().length === 0) {
    throw new DelegatedAdminError("INVALID_INPUT", `${field} must be non-empty`);
  }
}

export class DelegatedAdminManager {
  private readonly clock: () => Date;
  private readonly campaignOwners = new Map<string, string>();
  private readonly grants = new Map<string, DelegationGrant>();
  private readonly auditLog: DelegatedActionRecord[] = [];
  private idCounter = 0;

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  private nextId(prefix: string): string {
    this.idCounter += 1;
    return `${prefix}-${this.idCounter}`;
  }

  private cloneGrant(grant: DelegationGrant): DelegationGrant {
    return { ...grant, capabilities: [...grant.capabilities] };
  }

  private recordAudit(
    entry: Omit<DelegatedActionRecord, "actionId" | "timestamp">,
  ): DelegatedActionRecord {
    const full: DelegatedActionRecord = {
      ...entry,
      actionId: this.nextId("dact"),
      timestamp: this.clock().toISOString(),
    };
    this.auditLog.push(full);
    return full;
  }

  registerCampaign(campaignId: string, ownerWallet: string): void {
    assertNonEmpty(campaignId, "campaignId");
    assertNonEmpty(ownerWallet, "ownerWallet");
    if (this.campaignOwners.has(campaignId)) {
      throw new DelegatedAdminError(
        "CAMPAIGN_ALREADY_REGISTERED",
        `Campaign "${campaignId}" is already registered`,
      );
    }
    this.campaignOwners.set(campaignId, ownerWallet);
  }

  grantDelegation(input: GrantDelegationInput): DelegationGrant {
    assertNonEmpty(input.campaignId, "campaignId");
    assertNonEmpty(input.ownerWallet, "ownerWallet");
    assertNonEmpty(input.delegateWallet, "delegateWallet");

    const owner = this.campaignOwners.get(input.campaignId);
    if (!owner) {
      throw new DelegatedAdminError(
        "CAMPAIGN_NOT_FOUND",
        `Campaign "${input.campaignId}" not found`,
      );
    }
    if (owner !== input.ownerWallet) {
      throw new DelegatedAdminError(
        "UNAUTHORIZED",
        "Only the campaign owner may grant delegations",
      );
    }
    if (input.delegateWallet === input.ownerWallet) {
      throw new DelegatedAdminError(
        "INVALID_INPUT",
        "Owner cannot delegate to themselves",
      );
    }
    if (!Number.isFinite(input.expiresInMs) || input.expiresInMs <= 0) {
      throw new DelegatedAdminError(
        "INVALID_INPUT",
        "expiresInMs must be a positive finite number",
      );
    }
    if (!Number.isInteger(input.maxActions) || input.maxActions <= 0) {
      throw new DelegatedAdminError(
        "INVALID_INPUT",
        "maxActions must be a positive integer",
      );
    }
    if (input.capabilities.length === 0) {
      throw new DelegatedAdminError(
        "INVALID_INPUT",
        "At least one delegable capability must be specified",
      );
    }

    const deduped: DelegableCapability[] = [];
    for (const cap of input.capabilities) {
      if (!DELEGABLE_SET.has(cap)) {
        throw new DelegatedAdminError(
          "OWNER_ONLY_OPERATION",
          `Capability "${cap}" is not delegable`,
        );
      }
      if (!deduped.includes(cap)) {
        deduped.push(cap);
      }
    }

    const now = this.clock();
    const grant: DelegationGrant = {
      schemaVersion: DELEGATED_ADMIN_SCHEMA_VERSION,
      grantId: this.nextId("grant"),
      campaignId: input.campaignId,
      ownerWallet: owner,
      delegateWallet: input.delegateWallet,
      capabilities: deduped,
      maxActions: input.maxActions,
      actionsUsed: 0,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + input.expiresInMs).toISOString(),
    };

    this.grants.set(grant.grantId, grant);
    return this.cloneGrant(grant);
  }

  revokeDelegation(input: RevokeDelegationInput): DelegationGrant {
    const grant = this.grants.get(input.grantId);
    if (!grant) {
      throw new DelegatedAdminError(
        "GRANT_NOT_FOUND",
        `Delegation grant "${input.grantId}" not found`,
      );
    }
    if (
      input.actorWallet !== grant.ownerWallet &&
      input.actorWallet !== grant.delegateWallet
    ) {
      throw new DelegatedAdminError(
        "UNAUTHORIZED",
        "Only the campaign owner or the delegate may revoke this grant",
      );
    }
    if (grant.revokedAt) {
      throw new DelegatedAdminError(
        "GRANT_REVOKED",
        `Delegation grant "${input.grantId}" is already revoked`,
      );
    }

    grant.revokedAt = this.clock().toISOString();
    grant.revokedBy = input.actorWallet;
    grant.revocationReason = input.reason;
    return this.cloneGrant(grant);
  }

  executeDelegatedAction(input: ExecuteDelegatedActionInput): DelegatedActionRecord {
    const grant = this.grants.get(input.grantId);
    if (!grant) {
      throw new DelegatedAdminError(
        "GRANT_NOT_FOUND",
        `Delegation grant "${input.grantId}" not found`,
      );
    }

    const fail = (code: DelegatedAdminErrorCode, reason: string): never => {
      this.recordAudit({
        grantId: grant.grantId,
        campaignId: grant.campaignId,
        actorWallet: input.actorWallet,
        operation: input.operation,
        allowed: false,
        reason,
      });
      throw new DelegatedAdminError(code, reason);
    };

    if (OWNER_ONLY_SET.has(input.operation)) {
      fail(
        "OWNER_ONLY_OPERATION",
        `Operation "${input.operation}" is restricted to the campaign owner and cannot be executed by a delegate`,
      );
    }

    if (input.actorWallet !== grant.delegateWallet) {
      fail("UNAUTHORIZED", "Actor wallet does not match delegation grant delegate");
    }

    if (grant.revokedAt) {
      fail("GRANT_REVOKED", `Delegation grant "${grant.grantId}" has been revoked`);
    }

    const now = this.clock();
    if (now.getTime() >= new Date(grant.expiresAt).getTime()) {
      fail(
        "GRANT_EXPIRED",
        `Delegation grant "${grant.grantId}" expired at ${grant.expiresAt}`,
      );
    }

    if (!grant.capabilities.includes(input.operation as DelegableCapability)) {
      fail(
        "CAPABILITY_NOT_GRANTED",
        `Capability "${input.operation}" is outside grant "${grant.grantId}"`,
      );
    }

    if (grant.actionsUsed >= grant.maxActions) {
      fail(
        "ACTION_LIMIT_EXCEEDED",
        `Delegation grant "${grant.grantId}" has reached its maximum action limit (${grant.maxActions})`,
      );
    }

    grant.actionsUsed += 1;
    return this.recordAudit({
      grantId: grant.grantId,
      campaignId: grant.campaignId,
      actorWallet: input.actorWallet,
      operation: input.operation,
      allowed: true,
    });
  }

  getGrant(grantId: string): DelegationGrant {
    const grant = this.grants.get(grantId);
    if (!grant) {
      throw new DelegatedAdminError(
        "GRANT_NOT_FOUND",
        `Delegation grant "${grantId}" not found`,
      );
    }
    return this.cloneGrant(grant);
  }

  getAuditLog(campaignId: string): DelegatedActionRecord[] {
    return this.auditLog
      .filter((r) => r.campaignId === campaignId)
      .map((r) => ({ ...r }));
  }
}
