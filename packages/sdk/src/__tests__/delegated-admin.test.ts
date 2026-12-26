import { describe, expect, it } from "vitest";
import {
  DelegatedAdminManager,
  DelegatedAdminError,
  DELEGATED_ADMIN_SCHEMA_VERSION,
  OWNER_ONLY_OPERATIONS,
} from "../delegated-admin.js";

describe("DelegatedAdminManager (#341)", () => {
  const OWNER = "GOWNER_WALLET";
  const DELEGATE = "GDELEGATE_WALLET";
  const OTHER = "GOTHER_WALLET";

  it("enforces capability scopes, action limits, expiry, and immediate revocation", () => {
    let now = new Date("2026-03-01T00:00:00.000Z").getTime();
    const mgr = new DelegatedAdminManager(() => new Date(now));
    mgr.registerCampaign("camp-1", OWNER);

    const grant = mgr.grantDelegation({
      campaignId: "camp-1",
      ownerWallet: OWNER,
      delegateWallet: DELEGATE,
      capabilities: ["campaign:post_update", "campaign:manage_tags"],
      expiresInMs: 30_000,
      maxActions: 2,
    });
    expect(grant.schemaVersion).toBe(DELEGATED_ADMIN_SCHEMA_VERSION);

    // Allowed within grant.
    const r1 = mgr.executeDelegatedAction({
      grantId: grant.grantId,
      actorWallet: DELEGATE,
      operation: "campaign:post_update",
    });
    expect(r1.allowed).toBe(true);

    // Capability outside grant is rejected and does not consume action quota.
    expect(() =>
      mgr.executeDelegatedAction({
        grantId: grant.grantId,
        actorWallet: DELEGATE,
        operation: "campaign:update_metadata",
      }),
    ).toThrow(/outside grant/i);
    expect(mgr.getGrant(grant.grantId).actionsUsed).toBe(1);

    // Second allowed action hits maxActions = 2.
    mgr.executeDelegatedAction({
      grantId: grant.grantId,
      actorWallet: DELEGATE,
      operation: "campaign:manage_tags",
    });
    expect(mgr.getGrant(grant.grantId).actionsUsed).toBe(2);

    // Third action exceeds maxActions.
    expect(() =>
      mgr.executeDelegatedAction({
        grantId: grant.grantId,
        actorWallet: DELEGATE,
        operation: "campaign:post_update",
      }),
    ).toThrow(/maximum action limit/i);

    // Expiry boundary test on a fresh grant.
    const grant2 = mgr.grantDelegation({
      campaignId: "camp-1",
      ownerWallet: OWNER,
      delegateWallet: DELEGATE,
      capabilities: ["campaign:post_update"],
      expiresInMs: 5_000,
      maxActions: 5,
    });
    now += 5_000;
    expect(() =>
      mgr.executeDelegatedAction({
        grantId: grant2.grantId,
        actorWallet: DELEGATE,
        operation: "campaign:post_update",
      }),
    ).toThrow(/expired/i);

    // Immediate revocation test.
    const grant3 = mgr.grantDelegation({
      campaignId: "camp-1",
      ownerWallet: OWNER,
      delegateWallet: DELEGATE,
      capabilities: ["campaign:post_update"],
      expiresInMs: 60_000,
      maxActions: 5,
    });
    mgr.revokeDelegation({
      grantId: grant3.grantId,
      actorWallet: OWNER,
      reason: "Key rotation",
    });
    expect(() =>
      mgr.executeDelegatedAction({
        grantId: grant3.grantId,
        actorWallet: DELEGATE,
        operation: "campaign:post_update",
      }),
    ).toThrow(/revoked/i);
  });

  it("proves delegates cannot change ownership, payout destinations, or permissions", () => {
    const mgr = new DelegatedAdminManager(() => new Date("2026-03-01T00:00:00.000Z"));
    mgr.registerCampaign("camp-1", OWNER);

    const grant = mgr.grantDelegation({
      campaignId: "camp-1",
      ownerWallet: OWNER,
      delegateWallet: DELEGATE,
      capabilities: [
        "campaign:update_metadata",
        "campaign:post_update",
        "campaign:submit_milestone_evidence",
        "campaign:manage_tags",
      ],
      expiresInMs: 60_000,
      maxActions: 10,
    });

    // Every owner-only operation is strictly denied for delegates.
    for (const op of OWNER_ONLY_OPERATIONS) {
      expect(() =>
        mgr.executeDelegatedAction({
          grantId: grant.grantId,
          actorWallet: DELEGATE,
          operation: op,
        }),
      ).toThrow(DelegatedAdminError);
    }

    // Delegates cannot re-delegate to another wallet.
    expect(() =>
      mgr.grantDelegation({
        campaignId: "camp-1",
        ownerWallet: DELEGATE,
        delegateWallet: OTHER,
        capabilities: ["campaign:post_update"],
        expiresInMs: 60_000,
        maxActions: 1,
      }),
    ).toThrow(/Only the campaign owner/i);
  });
});
