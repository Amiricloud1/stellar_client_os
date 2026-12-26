/**
 * Personalized campaign watchlists with privacy-safe sharing (issue #367).
 *
 * Watchlists are private by default. Sharing requires an explicit share scope,
 * supports expiry and immediate revocation, uses bounded anonymous curator
 * identifiers, and never leaks wallet identity or private engagement history.
 */

import { createHmac, randomBytes } from "node:crypto";

export const WATCHLIST_SCHEMA_VERSION = "1.0.0" as const;

export type WatchlistErrorCode =
  | "UNAUTHORIZED"
  | "WALLET_DISCONNECTED"
  | "NOT_FOUND"
  | "INVALID_INPUT"
  | "SHARE_EXPIRED"
  | "SHARE_REVOKED"
  | "INVALID_SHARE_SCOPE";

export class WatchlistError extends Error {
  public readonly code: WatchlistErrorCode;

  constructor(code: WatchlistErrorCode, message: string) {
    super(message);
    this.name = "WatchlistError";
    this.code = code;
  }
}

export function isWatchlistError(err: unknown): err is WatchlistError {
  return err instanceof WatchlistError;
}

export type WatchlistVisibility = "private" | "shared_link";

export type WatchlistShareScope = "campaigns_only" | "campaigns_and_notes";

const VALID_SHARE_SCOPES: ReadonlySet<string> = new Set([
  "campaigns_only",
  "campaigns_and_notes",
]);

export interface WatchlistItem {
  readonly campaignId: string;
  readonly addedAt: string;
  readonly note?: string;
}

export interface PrivateEngagementHistory {
  readonly viewCount: number;
  readonly lastViewedAt?: string;
  readonly donatedCampaignIds: readonly string[];
}

export interface WatchlistRecord {
  readonly schemaVersion: typeof WATCHLIST_SCHEMA_VERSION;
  readonly watchlistId: string;
  readonly ownerWallet: string;
  /** Bounded anonymous identifier safe for shared views (e.g. anon_<16 hex>). */
  readonly anonymousCuratorId: string;
  readonly title: string;
  readonly description?: string;
  readonly visibility: WatchlistVisibility;
  readonly items: readonly WatchlistItem[];
  readonly engagementHistory: PrivateEngagementHistory;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WatchlistShareLink {
  readonly shareToken: string;
  readonly watchlistId: string;
  readonly scope: WatchlistShareScope;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface SharedWatchlistItem {
  readonly campaignId: string;
  readonly addedAt: string;
  readonly note?: string;
}

/**
 * Privacy-safe public view of a shared watchlist.
 * Explicitly excludes ownerWallet and private engagement history.
 */
export interface SharedWatchlistView {
  readonly schemaVersion: typeof WATCHLIST_SCHEMA_VERSION;
  readonly watchlistId: string;
  readonly anonymousCuratorId: string;
  readonly title: string;
  readonly description?: string;
  readonly scope: WatchlistShareScope;
  readonly items: readonly SharedWatchlistItem[];
  readonly expiresAt: string;
}

export interface CreateWatchlistInput {
  readonly watchlistId?: string;
  readonly title: string;
  readonly description?: string;
  readonly initialCampaignIds?: readonly string[];
}

export interface CreateShareLinkOptions {
  readonly scope: WatchlistShareScope;
  /** Time-to-live in seconds (must be in [60, 2_592_000], i.e. 1 min to 30 days). */
  readonly expiresInSeconds: number;
}

export interface WatchlistStoreOptions {
  readonly clock?: () => Date;
  readonly idGenerator?: () => string;
  readonly anonymousSalt?: string;
}

/**
 * Derives a bounded anonymous identifier (`anon_<16 hex chars>`) from a wallet
 * address and server-side salt. Output length is strictly 21 characters.
 */
export function deriveAnonymousCuratorId(
  walletAddress: string,
  salt: string,
): string {
  const digest = createHmac("sha256", salt)
    .update(walletAddress)
    .digest("hex")
    .slice(0, 16);
  return `anon_${digest}`;
}

export class CampaignWatchlistStore {
  private readonly clock: () => Date;
  private readonly idGenerator: () => string;
  private readonly anonymousSalt: string;
  private readonly connectedWallets = new Set<string>();
  private readonly watchlists = new Map<string, WatchlistRecord>();
  private readonly shareLinks = new Map<string, WatchlistShareLink>();

  constructor(options: WatchlistStoreOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.idGenerator =
      options.idGenerator ?? (() => randomBytes(12).toString("hex"));
    this.anonymousSalt =
      options.anonymousSalt ?? "fundable-watchlist-anon-salt-v1";
  }

  public connectWallet(walletAddress: string): void {
    const normalized = this.normalizeWallet(walletAddress);
    this.connectedWallets.add(normalized);
  }

  public disconnectWallet(walletAddress: string): void {
    const normalized = this.normalizeWallet(walletAddress);
    this.connectedWallets.delete(normalized);
  }

  public isWalletConnected(walletAddress: string): boolean {
    return this.connectedWallets.has(this.normalizeWallet(walletAddress));
  }

  public createWatchlist(
    ownerWallet: string,
    input: CreateWatchlistInput,
  ): WatchlistRecord {
    const wallet = this.requireConnectedWallet(ownerWallet);
    if (!input.title || input.title.trim().length === 0) {
      throw new WatchlistError("INVALID_INPUT", "Watchlist title is required.");
    }

    const watchlistId = input.watchlistId?.trim() || `wl_${this.idGenerator()}`;
    if (this.watchlists.has(watchlistId)) {
      throw new WatchlistError(
        "INVALID_INPUT",
        `Watchlist "${watchlistId}" already exists.`,
      );
    }

    const now = this.clock().toISOString();
    const items: WatchlistItem[] = [];
    const seen = new Set<string>();
    for (const campaignId of input.initialCampaignIds ?? []) {
      const trimmed = campaignId.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        items.push({ campaignId: trimmed, addedAt: now });
      }
    }

    const record: WatchlistRecord = {
      schemaVersion: WATCHLIST_SCHEMA_VERSION,
      watchlistId,
      ownerWallet: wallet,
      anonymousCuratorId: deriveAnonymousCuratorId(wallet, this.anonymousSalt),
      title: input.title.trim(),
      description: input.description?.trim(),
      visibility: "private",
      items,
      engagementHistory: {
        viewCount: 0,
        donatedCampaignIds: [],
      },
      createdAt: now,
      updatedAt: now,
    };

    this.watchlists.set(watchlistId, record);
    return this.cloneWatchlist(record);
  }

  public getWatchlist(
    requesterWallet: string,
    watchlistId: string,
  ): WatchlistRecord {
    const wallet = this.requireConnectedWallet(requesterWallet);
    const record = this.watchlists.get(watchlistId);
    if (!record) {
      throw new WatchlistError(
        "NOT_FOUND",
        `Watchlist "${watchlistId}" was not found.`,
      );
    }
    if (record.ownerWallet !== wallet) {
      throw new WatchlistError(
        "UNAUTHORIZED",
        "Caller is not authorized to read this private watchlist.",
      );
    }
    return this.cloneWatchlist(record);
  }

  public addCampaign(
    ownerWallet: string,
    watchlistId: string,
    campaignId: string,
    note?: string,
  ): WatchlistRecord {
    const record = this.requireOwnerRecord(ownerWallet, watchlistId);
    const trimmedId = campaignId.trim();
    if (trimmedId.length === 0) {
      throw new WatchlistError("INVALID_INPUT", "campaignId is required.");
    }

    const now = this.clock().toISOString();
    const filtered = record.items.filter((i) => i.campaignId !== trimmedId);
    const updated: WatchlistRecord = {
      ...record,
      items: [
        ...filtered,
        {
          campaignId: trimmedId,
          addedAt: now,
          ...(note !== undefined ? { note: note.trim() } : {}),
        },
      ],
      updatedAt: now,
    };
    this.watchlists.set(watchlistId, updated);
    return this.cloneWatchlist(updated);
  }

  public recordPrivateEngagement(
    ownerWallet: string,
    watchlistId: string,
    donatedCampaignId?: string,
  ): WatchlistRecord {
    const record = this.requireOwnerRecord(ownerWallet, watchlistId);
    const now = this.clock().toISOString();
    const donated = new Set(record.engagementHistory.donatedCampaignIds);
    if (donatedCampaignId) {
      donated.add(donatedCampaignId.trim());
    }

    const updated: WatchlistRecord = {
      ...record,
      engagementHistory: {
        viewCount: record.engagementHistory.viewCount + 1,
        lastViewedAt: now,
        donatedCampaignIds: [...donated],
      },
      updatedAt: now,
    };
    this.watchlists.set(watchlistId, updated);
    return this.cloneWatchlist(updated);
  }

  public createShareLink(
    ownerWallet: string,
    watchlistId: string,
    options: CreateShareLinkOptions,
  ): WatchlistShareLink {
    const record = this.requireOwnerRecord(ownerWallet, watchlistId);

    if (!VALID_SHARE_SCOPES.has(options.scope)) {
      throw new WatchlistError(
        "INVALID_SHARE_SCOPE",
        `Unsupported share scope "${String(options.scope)}".`,
      );
    }
    if (
      !Number.isFinite(options.expiresInSeconds) ||
      options.expiresInSeconds < 60 ||
      options.expiresInSeconds > 2_592_000
    ) {
      throw new WatchlistError(
        "INVALID_INPUT",
        "expiresInSeconds must be between 60 and 2592000 seconds.",
      );
    }

    const nowMs = this.clock().getTime();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(
      nowMs + options.expiresInSeconds * 1000,
    ).toISOString();
    const shareToken = `shr_${this.idGenerator()}`;

    const link: WatchlistShareLink = {
      shareToken,
      watchlistId: record.watchlistId,
      scope: options.scope,
      createdAt,
      expiresAt,
      revokedAt: null,
    };

    this.shareLinks.set(shareToken, link);
    this.watchlists.set(watchlistId, {
      ...record,
      visibility: "shared_link",
      updatedAt: createdAt,
    });

    return { ...link };
  }

  public revokeShareLink(
    ownerWallet: string,
    shareToken: string,
  ): WatchlistShareLink {
    const link = this.shareLinks.get(shareToken);
    if (!link) {
      throw new WatchlistError("NOT_FOUND", "Share link was not found.");
    }
    this.requireOwnerRecord(ownerWallet, link.watchlistId);

    const revokedAt = this.clock().toISOString();
    const updated: WatchlistShareLink = {
      ...link,
      revokedAt,
    };
    this.shareLinks.set(shareToken, updated);

    // If no active share links remain, revert visibility to private
    const hasOtherActive = [...this.shareLinks.values()].some(
      (l) => l.watchlistId === link.watchlistId && l.revokedAt === null,
    );
    if (!hasOtherActive) {
      const record = this.watchlists.get(link.watchlistId);
      if (record) {
        this.watchlists.set(link.watchlistId, {
          ...record,
          visibility: "private",
          updatedAt: revokedAt,
        });
      }
    }

    return { ...updated };
  }

  public readSharedWatchlist(shareToken: string): SharedWatchlistView {
    const link = this.shareLinks.get(shareToken);
    if (!link) {
      throw new WatchlistError("NOT_FOUND", "Share link was not found.");
    }
    if (link.revokedAt !== null) {
      throw new WatchlistError(
        "SHARE_REVOKED",
        "This watchlist share link has been revoked.",
      );
    }

    const nowMs = this.clock().getTime();
    if (nowMs >= Date.parse(link.expiresAt)) {
      throw new WatchlistError(
        "SHARE_EXPIRED",
        "This watchlist share link has expired.",
      );
    }

    const record = this.watchlists.get(link.watchlistId);
    if (!record) {
      throw new WatchlistError(
        "NOT_FOUND",
        "The shared watchlist has been deleted.",
      );
    }

    const items: SharedWatchlistItem[] = record.items.map((item) => {
      if (link.scope === "campaigns_and_notes" && item.note !== undefined) {
        return {
          campaignId: item.campaignId,
          addedAt: item.addedAt,
          note: item.note,
        };
      }
      return {
        campaignId: item.campaignId,
        addedAt: item.addedAt,
      };
    });

    return {
      schemaVersion: WATCHLIST_SCHEMA_VERSION,
      watchlistId: record.watchlistId,
      anonymousCuratorId: record.anonymousCuratorId,
      title: record.title,
      ...(record.description !== undefined
        ? { description: record.description }
        : {}),
      scope: link.scope,
      items,
      expiresAt: link.expiresAt,
    };
  }

  public deleteWatchlist(ownerWallet: string, watchlistId: string): void {
    this.requireOwnerRecord(ownerWallet, watchlistId);
    this.watchlists.delete(watchlistId);
    for (const [token, link] of this.shareLinks.entries()) {
      if (link.watchlistId === watchlistId) {
        this.shareLinks.delete(token);
      }
    }
  }

  private normalizeWallet(walletAddress: string): string {
    const trimmed = walletAddress.trim();
    if (trimmed.length === 0) {
      throw new WatchlistError("INVALID_INPUT", "Wallet address is required.");
    }
    return trimmed;
  }

  private requireConnectedWallet(walletAddress: string): string {
    const wallet = this.normalizeWallet(walletAddress);
    if (!this.connectedWallets.has(wallet)) {
      throw new WatchlistError(
        "WALLET_DISCONNECTED",
        "Wallet is not connected; private watchlist access is unavailable.",
      );
    }
    return wallet;
  }

  private requireOwnerRecord(
    ownerWallet: string,
    watchlistId: string,
  ): WatchlistRecord {
    const wallet = this.requireConnectedWallet(ownerWallet);
    const record = this.watchlists.get(watchlistId);
    if (!record) {
      throw new WatchlistError(
        "NOT_FOUND",
        `Watchlist "${watchlistId}" was not found.`,
      );
    }
    if (record.ownerWallet !== wallet) {
      throw new WatchlistError(
        "UNAUTHORIZED",
        "Caller is not the owner of this watchlist.",
      );
    }
    return record;
  }

  private cloneWatchlist(record: WatchlistRecord): WatchlistRecord {
    return {
      ...record,
      items: record.items.map((i) => ({ ...i })),
      engagementHistory: {
        ...record.engagementHistory,
        donatedCampaignIds: [...record.engagementHistory.donatedCampaignIds],
      },
    };
  }
}
