import { describe, expect, it } from "vitest";
import {
  OrganizationWorkspaceManager,
  OrganizationWorkspaceError,
  ORGANIZATION_WORKSPACE_SCHEMA_VERSION,
} from "../organization-workspace.js";

describe("OrganizationWorkspaceManager (#334)", () => {
  const OWNER = "GOWNER111";
  const ADMIN = "GADMIN222";
  const TREASURER = "GTREAS333";
  const EDITOR = "GEDIT444";
  const VIEWER = "GVIEW555";
  const COLLAB = "GCOLLAB666";

  it("enforces least-privilege scopes across edit, payout, report, and org-management", () => {
    let now = new Date("2026-01-01T00:00:00.000Z").getTime();
    const mgr = new OrganizationWorkspaceManager(() => new Date(now));

    const org = mgr.createOrganization({
      orgId: "org-1",
      name: "Green Canopy DAO",
      ownerWallet: OWNER,
    });
    expect(org.schemaVersion).toBe(ORGANIZATION_WORKSPACE_SCHEMA_VERSION);

    const inviteAndAccept = (wallet: string, role: "admin" | "treasurer" | "editor" | "viewer") => {
      const inv = mgr.inviteMember({
        orgId: "org-1",
        actorWallet: OWNER,
        inviteeWallet: wallet,
        role,
        expiresInMs: 60_000,
      });
      return mgr.acceptInvitation({
        orgId: "org-1",
        invitationId: inv.invitationId,
        actorWallet: wallet,
      });
    };

    inviteAndAccept(ADMIN, "admin");
    inviteAndAccept(TREASURER, "treasurer");
    inviteAndAccept(EDITOR, "editor");
    inviteAndAccept(VIEWER, "viewer");

    // Admin can edit and manage members, but cannot execute payouts or manage roles.
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: ADMIN, scope: "campaign:edit" }).allowed).toBe(true);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: ADMIN, scope: "org:manage_members" }).allowed).toBe(true);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: ADMIN, scope: "campaign:payout" }).allowed).toBe(false);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: ADMIN, scope: "org:manage_roles" }).allowed).toBe(false);

    // Treasurer can execute payouts and view reports, but cannot edit campaigns or manage members.
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: TREASURER, scope: "campaign:payout" }).allowed).toBe(true);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: TREASURER, scope: "campaign:report" }).allowed).toBe(true);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: TREASURER, scope: "campaign:edit" }).allowed).toBe(false);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: TREASURER, scope: "org:manage_members" }).allowed).toBe(false);

    // Editor can edit and report, but cannot payout or view audit logs.
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: EDITOR, scope: "campaign:edit" }).allowed).toBe(true);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: EDITOR, scope: "campaign:payout" }).allowed).toBe(false);
    expect(() => mgr.getAuditLog("org-1", EDITOR)).toThrow(OrganizationWorkspaceError);

    // Viewer can only report.
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: VIEWER, scope: "campaign:report" }).allowed).toBe(true);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: VIEWER, scope: "campaign:edit" }).allowed).toBe(false);
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: VIEWER, scope: "campaign:payout" }).allowed).toBe(false);
  });

  it("keeps campaign collaborator access strictly separate from organization membership", () => {
    const mgr = new OrganizationWorkspaceManager(() => new Date("2026-01-01T00:00:00.000Z"));
    mgr.createOrganization({ orgId: "org-1", name: "Forest Collective", ownerWallet: OWNER });

    mgr.registerCampaignCollaborator({
      campaignId: "camp-1",
      wallet: COLLAB,
      scopes: ["campaign:edit", "campaign:report"],
      grantedBy: OWNER,
    });

    expect(mgr.hasCollaboratorScope("camp-1", COLLAB, "campaign:edit")).toBe(true);
    // Collaborator grant does NOT confer organization workspace membership or payout rights.
    const decision = mgr.authorizeOrgAction({
      orgId: "org-1",
      actorWallet: COLLAB,
      scope: "campaign:edit",
    });
    expect(decision.allowed).toBe(false);
    expect(decision.auditEntry.accessDomain).toBe("organization");
  });

  it("enforces invitation expiry boundary, invitee matching, and immediate member revocation", () => {
    let now = new Date("2026-01-01T00:00:00.000Z").getTime();
    const mgr = new OrganizationWorkspaceManager(() => new Date(now));
    mgr.createOrganization({ orgId: "org-1", name: "Watershed Org", ownerWallet: OWNER });

    const inv1 = mgr.inviteMember({
      orgId: "org-1",
      actorWallet: OWNER,
      inviteeWallet: EDITOR,
      role: "editor",
      expiresInMs: 10_000,
    });

    // Wrong wallet cannot accept.
    expect(() =>
      mgr.acceptInvitation({
        orgId: "org-1",
        invitationId: inv1.invitationId,
        actorWallet: VIEWER,
      }),
    ).toThrow(OrganizationWorkspaceError);

    // Exact expiry boundary rejects acceptance.
    now += 10_000;
    expect(() =>
      mgr.acceptInvitation({
        orgId: "org-1",
        invitationId: inv1.invitationId,
        actorWallet: EDITOR,
      }),
    ).toThrow(/expired/i);

    // Fresh invitation accepted, then immediately revoked.
    const inv2 = mgr.inviteMember({
      orgId: "org-1",
      actorWallet: OWNER,
      inviteeWallet: EDITOR,
      role: "editor",
      expiresInMs: 10_000,
    });
    mgr.acceptInvitation({
      orgId: "org-1",
      invitationId: inv2.invitationId,
      actorWallet: EDITOR,
    });
    expect(mgr.authorizeOrgAction({ orgId: "org-1", actorWallet: EDITOR, scope: "campaign:edit" }).allowed).toBe(true);

    mgr.revokeMember({
      orgId: "org-1",
      actorWallet: OWNER,
      targetWallet: EDITOR,
      reason: "Offboarded",
    });

    const afterRevoke = mgr.authorizeOrgAction({
      orgId: "org-1",
      actorWallet: EDITOR,
      scope: "campaign:edit",
    });
    expect(afterRevoke.allowed).toBe(false);
    expect(afterRevoke.reason).toMatch(/revoked/i);

    // Audit log attributes every allow/deny decision to the actor wallet.
    const audit = mgr.getAuditLog("org-1", OWNER);
    expect(audit.some((e) => e.actorWallet === EDITOR && e.allowed === false)).toBe(true);
  });

  it("protects the last active owner from revocation or demotion", () => {
    const mgr = new OrganizationWorkspaceManager(() => new Date("2026-01-01T00:00:00.000Z"));
    mgr.createOrganization({ orgId: "org-1", name: "Solo Org", ownerWallet: OWNER });

    expect(() =>
      mgr.revokeMember({ orgId: "org-1", actorWallet: OWNER, targetWallet: OWNER }),
    ).toThrow(/last active organization owner/i);

    expect(() =>
      mgr.updateMemberRole({
        orgId: "org-1",
        actorWallet: OWNER,
        targetWallet: OWNER,
        role: "admin",
      }),
    ).toThrow(/last active organization owner/i);
  });
});
