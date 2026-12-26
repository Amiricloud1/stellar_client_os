import { describe, expect, it } from "vitest";
import {
  CampaignWatchlistStore,
  WatchlistError,
  deriveAnonymousCuratorId,
} from "../campaign-watchlist.js";

describe("CampaignWatchlistStore (#367)", () => {
  const OWNER = "GOWNERWALLET1111111111111111111111111111111111111111111";
  const OTHER = "GOTHERWALLET2222222222222222222222222222222222222222222";

  it("creates private-by-default watchlists and blocks unauthorized reads", () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const store = new CampaignWatchlistStore({
      clock: () => now,
      idGenerator: () => "fixed001",
    });

    store.connectWallet(OWNER);
    store.connectWallet(OTHER);

    const wl = store.createWatchlist(OWNER, {
      title: "East Africa Reforestation",
      initialCampaignIds: ["camp-1", "camp-2"],
    });

    expect(wl.visibility).toBe("private");
    expect(wl.anonymousCuratorId).toMatch(/^anon_[0-9a-f]{16}$/);
    expect(wl.anonymousCuratorId).not.toContain(OWNER);

    try {
      store.getWatchlist(OTHER, wl.watchlistId);
      expect.unreachable("Expected UNAUTHORIZED error");
    } catch (err) {
      expect(err).toBeInstanceOf(WatchlistError);
      expect((err as WatchlistError).code).toBe("UNAUTHORIZED");
    }
  });

  it("shares watchlists with explicit scopes without leaking wallet or engagement history", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    let seq = 0;
    const store = new CampaignWatchlistStore({
      clock: () => now,
      idGenerator: () => `id${++seq}`,
    });

    store.connectWallet(OWNER);
    const wl = store.createWatchlist(OWNER, { title: "Climate Picks" });
    store.addCampaign(OWNER, wl.watchlistId, "camp-1", "Private thesis note");
    store.recordPrivateEngagement(OWNER, wl.watchlistId, "camp-1");

    const campaignsOnlyLink = store.createShareLink(OWNER, wl.watchlistId, {
      scope: "campaigns_only",
      expiresInSeconds: 3600,
    });
    const view1 = store.readSharedWatchlist(campaignsOnlyLink.shareToken);

    expect(view1.anonymousCuratorId).toBe(wl.anonymousCuratorId);
    expect(view1.items[0].campaignId).toBe("camp-1");
    expect(view1.items[0].note).toBeUndefined();
    expect("ownerWallet" in view1).toBe(false);
    expect("engagementHistory" in view1).toBe(false);

    const withNotesLink = store.createShareLink(OWNER, wl.watchlistId, {
      scope: "campaigns_and_notes",
      expiresInSeconds: 3600,
    });
    const view2 = store.readSharedWatchlist(withNotesLink.shareToken);
    expect(view2.items[0].note).toBe("Private thesis note");
  });

  it("enforces share-link expiry, revocation, and deletion", () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    let seq = 0;
    const store = new CampaignWatchlistStore({
      clock: () => new Date(nowMs),
      idGenerator: () => `tok${++seq}`,
    });

    store.connectWallet(OWNER);
    const wl = store.createWatchlist(OWNER, { title: "Expiring List" });
    const link1 = store.createShareLink(OWNER, wl.watchlistId, {
      scope: "campaigns_only",
      expiresInSeconds: 120,
    });
    const link2 = store.createShareLink(OWNER, wl.watchlistId, {
      scope: "campaigns_only",
      expiresInSeconds: 3600,
    });

    // Revoke link2 immediately
    store.revokeShareLink(OWNER, link2.shareToken);
    expect(() => store.readSharedWatchlist(link2.shareToken)).toThrowError(
      WatchlistError,
    );

    // Advance clock past link1 expiry
    nowMs += 121_000;
    try {
      store.readSharedWatchlist(link1.shareToken);
      expect.unreachable("Expected SHARE_EXPIRED error");
    } catch (err) {
      expect(err).toBeInstanceOf(WatchlistError);
      expect((err as WatchlistError).code).toBe("SHARE_EXPIRED");
    }

    // Create a fresh link, then delete the watchlist
    const link3 = store.createShareLink(OWNER, wl.watchlistId, {
      scope: "campaigns_only",
      expiresInSeconds: 3600,
    });
    store.deleteWatchlist(OWNER, wl.watchlistId);
    expect(() => store.readSharedWatchlist(link3.shareToken)).toThrowError(
      WatchlistError,
    );
  });

  it("blocks private watchlist reads after wallet disconnect", () => {
    const store = new CampaignWatchlistStore({
      clock: () => new Date("2026-01-01T00:00:00.000Z"),
    });

    store.connectWallet(OWNER);
    const wl = store.createWatchlist(OWNER, { title: "Private List" });
    expect(store.getWatchlist(OWNER, wl.watchlistId).title).toBe("Private List");

    store.disconnectWallet(OWNER);
    try {
      store.getWatchlist(OWNER, wl.watchlistId);
      expect.unreachable("Expected WALLET_DISCONNECTED error");
    } catch (err) {
      expect(err).toBeInstanceOf(WatchlistError);
      expect((err as WatchlistError).code).toBe("WALLET_DISCONNECTED");
    }
  });

  it("derives bounded deterministic anonymous curator identifiers", () => {
    const id1 = deriveAnonymousCuratorId(OWNER, "salt-a");
    const id2 = deriveAnonymousCuratorId(OWNER, "salt-a");
    const id3 = deriveAnonymousCuratorId(OTHER, "salt-a");

    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1.length).toBe(21);
  });
});
