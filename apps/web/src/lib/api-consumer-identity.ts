/**
 * API consumer identities and scoped access tokens (issue #384).
 *
 * Partner integrations must not share broad static credentials. This module
 * implements the authoritative identity/token registry:
 *
 *  - Identities carry an owner, status, token ids, and a rotation history.
 *  - Tokens carry owner, scopes, network restrictions, rate class, issue and
 *    expiry times, optional rotation-overlap window, and revocation metadata.
 *  - Only verifier-safe token material is persisted: a SHA-256 hash of the
 *    complete bearer token plus a short display prefix. The plaintext token is
 *    returned exactly once at issuance/rotation and is never stored or logged.
 *  - Revocation takes effect on the very next authorization check (zero
 *    latency). Expiry and rotation overlap boundaries are enforced with `>=`
 *    (the token is invalid at the exact boundary instant).
 *  - Every mutating action plus every authorized/denied request produces an
 *    audit entry attributed to actor, consumer, owner, and token id. Audit
 *    entries never contain token secrets.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";

// ── Constants ────────────────────────────────────────────────────────────────

export const API_CONSUMER_TOKEN_PREFIX = "fca";

export const API_CONSUMER_SCOPES = [
  "campaigns:read",
  "campaigns:write",
  "donations:read",
  "settlements:read",
  "analytics:read",
  "webhooks:manage",
] as const;
export type ApiConsumerScope = (typeof API_CONSUMER_SCOPES)[number];

export const API_CONSUMER_NETWORKS = ["testnet", "mainnet"] as const;
export type ApiConsumerNetwork = (typeof API_CONSUMER_NETWORKS)[number];

export const API_CONSUMER_RATE_CLASSES = [
  "basic",
  "pro",
  "enterprise",
] as const;
export type ApiConsumerRateClass = (typeof API_CONSUMER_RATE_CLASSES)[number];

/** Default token lifetime: 90 days. */
export const DEFAULT_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Default overlap during rotation: 24 hours. */
export const DEFAULT_ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1000;
/** Maximum allowed overlap during rotation: 30 days. */
export const MAX_ROTATION_OVERLAP_MS = 30 * 24 * 60 * 60 * 1000;

// ── Types ────────────────────────────────────────────────────────────────────

export type ApiConsumerErrorCode =
  | "invalid_actor"
  | "invalid_owner"
  | "invalid_name"
  | "invalid_scopes"
  | "invalid_networks"
  | "invalid_rate_class"
  | "invalid_expiry"
  | "invalid_overlap"
  | "invalid_label"
  | "consumer_not_found"
  | "token_not_found"
  | "token_already_replaced"
  | "identity_disabled";

export class ApiConsumerError extends Error {
  constructor(
    public readonly code: ApiConsumerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApiConsumerError";
  }
}

export type ApiConsumerIdentityStatus = "active" | "disabled";

export interface TokenRotationHistoryEntry {
  id: string;
  /** Token affected by this entry. */
  tokenId: string;
  action: "issued" | "rotated" | "revoked";
  actor: string;
  at: number;
  reason: string | null;
  /** For `rotated`, the token that was superseded. */
  previousTokenId: string | null;
  /** For `rotated`, the replacement token. */
  replacementTokenId: string | null;
}

export interface ApiConsumerIdentity {
  id: string;
  owner: string;
  name: string;
  description: string | null;
  status: ApiConsumerIdentityStatus;
  createdAt: number;
  updatedAt: number;
  tokenIds: string[];
  rotationHistory: TokenRotationHistoryEntry[];
}

/**
 * Verifier-safe stored token material. Contains no plaintext secret.
 */
export interface StoredApiConsumerToken {
  id: string;
  consumerId: string;
  owner: string;
  label: string | null;
  /** Short display prefix derived from the plaintext token. */
  tokenPrefix: string;
  /** SHA-256 hex digest of the complete plaintext bearer token. */
  verifierHash: string;
  hashAlgorithm: "sha256";
  scopes: ApiConsumerScope[];
  networks: ApiConsumerNetwork[];
  rateClass: ApiConsumerRateClass;
  issuedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  revocationReason: string | null;
  /** When set, this token was rotated and replaced by `replacedBy`. */
  replacedBy: string | null;
  /** For a replacement token, the token it replaced. */
  rotationOf: string | null;
  /** Last instant at which a rotated token is still accepted (exclusive). */
  overlapValidUntil: number | null;
}

/** Public token metadata (never includes the verifier hash or plaintext). */
export type ApiConsumerTokenMetadata = Omit<
  StoredApiConsumerToken,
  "verifierHash"
>;

export type ApiConsumerAuditAction =
  | "identity_created"
  | "identity_disabled"
  | "token_issued"
  | "token_rotated"
  | "token_revoked"
  | "request_authorized"
  | "request_denied";

export interface ApiConsumerAuditEntry {
  id: string;
  at: number;
  action: ApiConsumerAuditAction;
  actor: string;
  consumerId: string | null;
  owner: string | null;
  tokenId: string | null;
  reason: string | null;
  requestId: string | null;
  metadata: Record<string, unknown>;
}

export interface ApiConsumerPrincipal {
  consumerId: string;
  owner: string;
  tokenId: string;
  scopes: ApiConsumerScope[];
  networks: ApiConsumerNetwork[];
  rateClass: ApiConsumerRateClass;
  expiresAt: number;
}

export type ConsumerAuthorizationFailureReason =
  | "missing_token"
  | "malformed_token"
  | "invalid_token"
  | "identity_not_found"
  | "identity_disabled"
  | "token_revoked"
  | "token_expired"
  | "rotation_overlap_expired"
  | "network_not_allowed"
  | "scope_not_allowed";

export type ConsumerAuthorizationResult =
  | { ok: true; principal: ApiConsumerPrincipal }
  | {
      ok: false;
      reason: ConsumerAuthorizationFailureReason;
      missingScopes?: ApiConsumerScope[];
      allowedNetworks?: ApiConsumerNetwork[];
    };

export interface CreateIdentityInput {
  owner: string;
  name: string;
  actor: string;
  description?: string;
}

export interface IssueTokenInput {
  consumerId: string;
  actor: string;
  scopes: readonly ApiConsumerScope[];
  networks: readonly ApiConsumerNetwork[];
  rateClass: ApiConsumerRateClass;
  label?: string;
  /** Absolute expiry (ms since epoch). Takes precedence over `ttlMs`. */
  expiresAt?: number;
  /** Relative lifetime when `expiresAt` is omitted. */
  ttlMs?: number;
}

export interface RotateTokenInput {
  tokenId: string;
  actor: string;
  overlapMs?: number;
  scopes?: readonly ApiConsumerScope[];
  networks?: readonly ApiConsumerNetwork[];
  rateClass?: ApiConsumerRateClass;
  label?: string;
  expiresAt?: number;
  ttlMs?: number;
  reason?: string;
}

export interface RevokeTokenInput {
  tokenId: string;
  actor: string;
  reason?: string;
}

export interface DisableIdentityInput {
  consumerId: string;
  actor: string;
  reason?: string;
}

export interface IssuedApiConsumerToken {
  /** Plaintext bearer token. Returned once; never stored or audited. */
  token: string;
  record: StoredApiConsumerToken;
  metadata: ApiConsumerTokenMetadata;
  identity: ApiConsumerIdentity;
}

export interface AuthenticateInput {
  token: string | null | undefined;
  scope?: ApiConsumerScope;
  requiredScopes?: readonly ApiConsumerScope[];
  network?: ApiConsumerNetwork;
  requestId?: string;
  actor?: string;
}

export interface ApiConsumerRegistryOptions {
  now?: () => number;
  generateId?: (prefix: string) => string;
  generateToken?: () => { tokenId: string; secret: string };
}

// ── Token helpers ────────────────────────────────────────────────────────────

/** Compute the verifier-safe SHA-256 hex digest of a plaintext token. */
export function hashApiConsumerToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Build the wire token from a public token id and secret. */
export function formatApiConsumerToken(tokenId: string, secret: string): string {
  return `${API_CONSUMER_TOKEN_PREFIX}_${tokenId}_${secret}`;
}

export interface ParsedApiConsumerToken {
  tokenId: string;
  secret: string;
}

/** Parse a bearer token into its lookup id and secret, or null if malformed. */
export function parseApiConsumerToken(
  token: string,
): ParsedApiConsumerToken | null {
  const prefix = `${API_CONSUMER_TOKEN_PREFIX}_`;
  if (typeof token !== "string" || !token.startsWith(prefix)) return null;
  const rest = token.slice(prefix.length);
  const separator = rest.indexOf("_");
  if (separator <= 0 || separator === rest.length - 1) return null;
  const tokenId = rest.slice(0, separator);
  const secret = rest.slice(separator + 1);
  if (!/^[A-Za-z0-9-]+$/.test(tokenId)) return null;
  if (secret.length < 16 || !/^[A-Za-z0-9_-]+$/.test(secret)) return null;
  return { tokenId, secret };
}

/** Timing-safe comparison of a plaintext token against a stored verifier hash. */
export function verifyApiConsumerTokenHash(
  token: string,
  expectedHash: string,
): boolean {
  const actual = createHash("sha256").update(token, "utf8").digest();
  let expected: Buffer;
  try {
    expected = Buffer.from(expectedHash, "hex");
  } catch {
    return false;
  }
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(actual, expected);
}

/** Strip verifier material from a stored token record. */
export function toPublicTokenMetadata(
  record: StoredApiConsumerToken,
): ApiConsumerTokenMetadata {
  const { verifierHash: _verifierHash, ...metadata } = record;
  return metadata;
}

function cloneRecord(record: StoredApiConsumerToken): StoredApiConsumerToken {
  return {
    ...record,
    scopes: [...record.scopes],
    networks: [...record.networks],
  };
}

function cloneIdentity(identity: ApiConsumerIdentity): ApiConsumerIdentity {
  return {
    ...identity,
    tokenIds: [...identity.tokenIds],
    rotationHistory: identity.rotationHistory.map((entry) => ({ ...entry })),
  };
}

function cloneAuditEntry(entry: ApiConsumerAuditEntry): ApiConsumerAuditEntry {
  return { ...entry, metadata: { ...entry.metadata } };
}

function normalizeScopes(
  scopes: readonly ApiConsumerScope[] | undefined,
): ApiConsumerScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new ApiConsumerError(
      "invalid_scopes",
      "At least one valid API consumer scope is required.",
    );
  }
  const seen = new Set<ApiConsumerScope>();
  for (const scope of scopes) {
    if (!(API_CONSUMER_SCOPES as readonly string[]).includes(scope)) {
      throw new ApiConsumerError(
        "invalid_scopes",
        `Unsupported scope: ${String(scope)}.`,
      );
    }
    seen.add(scope);
  }
  return [...seen].sort();
}

function normalizeNetworks(
  networks: readonly ApiConsumerNetwork[] | undefined,
): ApiConsumerNetwork[] {
  if (!Array.isArray(networks) || networks.length === 0) {
    throw new ApiConsumerError(
      "invalid_networks",
      "At least one network restriction is required.",
    );
  }
  const seen = new Set<ApiConsumerNetwork>();
  for (const network of networks) {
    if (!(API_CONSUMER_NETWORKS as readonly string[]).includes(network)) {
      throw new ApiConsumerError(
        "invalid_networks",
        `Unsupported network: ${String(network)}.`,
      );
    }
    seen.add(network);
  }
  return API_CONSUMER_NETWORKS.filter((network) => seen.has(network));
}

function validateRateClass(rateClass: ApiConsumerRateClass): ApiConsumerRateClass {
  if (!(API_CONSUMER_RATE_CLASSES as readonly string[]).includes(rateClass)) {
    throw new ApiConsumerError(
      "invalid_rate_class",
      `Unsupported rate class: ${String(rateClass)}.`,
    );
  }
  return rateClass;
}

function requireActor(actor: string): string {
  const value = typeof actor === "string" ? actor.trim() : "";
  if (!value) {
    throw new ApiConsumerError("invalid_actor", "actor is required.");
  }
  return value;
}

function positiveIntegerMs(value: unknown, code: ApiConsumerErrorCode): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    throw new ApiConsumerError(code, "Expiry must be a positive integer in ms.");
  }
  return value;
}

// ── Registry ─────────────────────────────────────────────────────────────────

export class ApiConsumerRegistry {
  private readonly identities = new Map<string, ApiConsumerIdentity>();
  private readonly tokens = new Map<string, StoredApiConsumerToken>();
  private readonly auditLog: ApiConsumerAuditEntry[] = [];
  private readonly now: () => number;
  private readonly generateId: (prefix: string) => string;
  private readonly generateToken: () => { tokenId: string; secret: string };

  constructor(options: ApiConsumerRegistryOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.generateId =
      options.generateId ??
      ((prefix) => `${prefix}_${randomUUID().replace(/-/g, "")}`);
    this.generateToken =
      options.generateToken ??
      (() => ({
        tokenId: randomBytes(12).toString("hex"),
        secret: randomBytes(32).toString("base64url"),
      }));
  }

  private audit(entry: Omit<ApiConsumerAuditEntry, "id" | "at">): void {
    this.auditLog.push({
      id: this.generateId("audit"),
      at: this.now(),
      ...entry,
      metadata: { ...entry.metadata },
    });
  }

  private mintTokenRecord(
    identity: ApiConsumerIdentity,
    input: {
      scopes: ApiConsumerScope[];
      networks: ApiConsumerNetwork[];
      rateClass: ApiConsumerRateClass;
      label: string | null;
      expiresAt: number;
      rotationOf: string | null;
    },
  ): { token: string; record: StoredApiConsumerToken } {
    let tokenId = "";
    let token = "";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const generated = this.generateToken();
      tokenId = generated.tokenId;
      if (!/^[A-Za-z0-9-]+$/.test(tokenId)) {
        throw new Error("Token id generator produced an invalid token id.");
      }
      if (!this.tokens.has(tokenId)) {
        token = formatApiConsumerToken(tokenId, generated.secret);
        break;
      }
    }
    if (!token) {
      throw new Error("Could not allocate a unique token id.");
    }
    const issuedAt = this.now();
    const record: StoredApiConsumerToken = {
      id: tokenId,
      consumerId: identity.id,
      owner: identity.owner,
      label: input.label,
      tokenPrefix: token.slice(0, 12),
      verifierHash: hashApiConsumerToken(token),
      hashAlgorithm: "sha256",
      scopes: [...input.scopes],
      networks: [...input.networks],
      rateClass: input.rateClass,
      issuedAt,
      expiresAt: input.expiresAt,
      revokedAt: null,
      revocationReason: null,
      replacedBy: null,
      rotationOf: input.rotationOf,
      overlapValidUntil: null,
    };
    this.tokens.set(tokenId, record);
    return { token, record };
  }

  // ── Identity operations ───────────────────────────────────────────────────

  createIdentity(input: CreateIdentityInput): ApiConsumerIdentity {
    const actor = requireActor(input.actor);
    const owner = typeof input.owner === "string" ? input.owner.trim() : "";
    if (!owner) {
      throw new ApiConsumerError("invalid_owner", "owner is required.");
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) {
      throw new ApiConsumerError("invalid_name", "name is required.");
    }
    const at = this.now();
    const identity: ApiConsumerIdentity = {
      id: this.generateId("consumer"),
      owner,
      name,
      description: input.description?.trim() || null,
      status: "active",
      createdAt: at,
      updatedAt: at,
      tokenIds: [],
      rotationHistory: [],
    };
    this.identities.set(identity.id, identity);
    this.audit({
      action: "identity_created",
      actor,
      consumerId: identity.id,
      owner,
      tokenId: null,
      reason: null,
      requestId: null,
      metadata: { name },
    });
    return cloneIdentity(identity);
  }

  disableIdentity(input: DisableIdentityInput): ApiConsumerIdentity {
    const actor = requireActor(input.actor);
    const identity = this.identities.get(input.consumerId);
    if (!identity) {
      throw new ApiConsumerError("consumer_not_found", "Consumer identity not found.");
    }
    if (identity.status === "disabled") {
      return cloneIdentity(identity);
    }
    identity.status = "disabled";
    identity.updatedAt = this.now();
    this.audit({
      action: "identity_disabled",
      actor,
      consumerId: identity.id,
      owner: identity.owner,
      tokenId: null,
      reason: input.reason?.trim() || null,
      requestId: null,
      metadata: {},
    });
    return cloneIdentity(identity);
  }

  // ── Token operations ──────────────────────────────────────────────────────

  issueToken(input: IssueTokenInput): IssuedApiConsumerToken {
    const actor = requireActor(input.actor);
    const identity = this.identities.get(input.consumerId);
    if (!identity) {
      throw new ApiConsumerError("consumer_not_found", "Consumer identity not found.");
    }
    if (identity.status !== "active") {
      throw new ApiConsumerError(
        "identity_disabled",
        "Cannot issue tokens for a disabled consumer identity.",
      );
    }
    const scopes = normalizeScopes(input.scopes);
    const networks = normalizeNetworks(input.networks);
    const rateClass = validateRateClass(input.rateClass);
    const label = input.label?.trim() || null;
    const at = this.now();
    const expiresAt =
      input.expiresAt !== undefined
        ? positiveIntegerMs(input.expiresAt, "invalid_expiry")
        : at +
          (input.ttlMs !== undefined
            ? positiveIntegerMs(input.ttlMs, "invalid_expiry")
            : DEFAULT_TOKEN_TTL_MS);
    if (expiresAt <= at) {
      throw new ApiConsumerError(
        "invalid_expiry",
        "Token expiry must be in the future.",
      );
    }

    const minted = this.mintTokenRecord(identity, {
      scopes,
      networks,
      rateClass,
      label,
      expiresAt,
      rotationOf: null,
    });
    identity.tokenIds.push(minted.record.id);
    identity.updatedAt = at;
    identity.rotationHistory.push({
      id: this.generateId("history"),
      tokenId: minted.record.id,
      action: "issued",
      actor,
      at,
      reason: null,
      previousTokenId: null,
      replacementTokenId: null,
    });
    this.audit({
      action: "token_issued",
      actor,
      consumerId: identity.id,
      owner: identity.owner,
      tokenId: minted.record.id,
      reason: null,
      requestId: null,
      metadata: {
        scopes,
        networks,
        rateClass,
        expiresAt,
        label,
      },
    });
    return {
      token: minted.token,
      record: cloneRecord(minted.record),
      metadata: toPublicTokenMetadata(minted.record),
      identity: cloneIdentity(identity),
    };
  }

  rotateToken(input: RotateTokenInput): IssuedApiConsumerToken {
    const actor = requireActor(input.actor);
    const old = this.tokens.get(input.tokenId);
    if (!old) {
      throw new ApiConsumerError("token_not_found", "Token not found.");
    }
    const identity = this.identities.get(old.consumerId);
    if (!identity) {
      throw new ApiConsumerError("consumer_not_found", "Consumer identity not found.");
    }
    if (identity.status !== "active") {
      throw new ApiConsumerError(
        "identity_disabled",
        "Cannot rotate tokens for a disabled consumer identity.",
      );
    }
    if (old.revokedAt !== null) {
      throw new ApiConsumerError(
        "token_already_replaced",
        "Cannot rotate a revoked token.",
      );
    }
    if (old.replacedBy !== null) {
      throw new ApiConsumerError(
        "token_already_replaced",
        "Token has already been rotated.",
      );
    }
    const overlapMs =
      input.overlapMs === undefined
        ? DEFAULT_ROTATION_OVERLAP_MS
        : input.overlapMs;
    if (
      typeof overlapMs !== "number" ||
      !Number.isInteger(overlapMs) ||
      overlapMs < 0 ||
      overlapMs > MAX_ROTATION_OVERLAP_MS
    ) {
      throw new ApiConsumerError(
        "invalid_overlap",
        `Rotation overlap must be an integer between 0 and ${MAX_ROTATION_OVERLAP_MS} ms.`,
      );
    }
    const scopes =
      input.scopes !== undefined ? normalizeScopes(input.scopes) : [...old.scopes];
    const networks =
      input.networks !== undefined
        ? normalizeNetworks(input.networks)
        : [...old.networks];
    const rateClass =
      input.rateClass !== undefined
        ? validateRateClass(input.rateClass)
        : old.rateClass;
    const label =
      input.label !== undefined ? input.label.trim() || null : old.label;
    const at = this.now();
    const lifetime = old.expiresAt - old.issuedAt;
    const expiresAt =
      input.expiresAt !== undefined
        ? positiveIntegerMs(input.expiresAt, "invalid_expiry")
        : at +
          (input.ttlMs !== undefined
            ? positiveIntegerMs(input.ttlMs, "invalid_expiry")
            : lifetime);
    if (expiresAt <= at) {
      throw new ApiConsumerError(
        "invalid_expiry",
        "Token expiry must be in the future.",
      );
    }

    const minted = this.mintTokenRecord(identity, {
      scopes,
      networks,
      rateClass,
      label,
      expiresAt,
      rotationOf: old.id,
    });

    old.replacedBy = minted.record.id;
    old.overlapValidUntil = Math.min(old.expiresAt, at + overlapMs);

    identity.tokenIds.push(minted.record.id);
    identity.updatedAt = at;
    identity.rotationHistory.push({
      id: this.generateId("history"),
      tokenId: old.id,
      action: "rotated",
      actor,
      at,
      reason: input.reason?.trim() || null,
      previousTokenId: old.id,
      replacementTokenId: minted.record.id,
    });
    this.audit({
      action: "token_rotated",
      actor,
      consumerId: identity.id,
      owner: identity.owner,
      tokenId: old.id,
      reason: input.reason?.trim() || null,
      requestId: null,
      metadata: {
        previousTokenId: old.id,
        replacementTokenId: minted.record.id,
        overlapMs,
        overlapValidUntil: old.overlapValidUntil,
        scopes,
        networks,
        rateClass,
        expiresAt,
      },
    });
    return {
      token: minted.token,
      record: cloneRecord(minted.record),
      metadata: toPublicTokenMetadata(minted.record),
      identity: cloneIdentity(identity),
    };
  }

  revokeToken(input: RevokeTokenInput): StoredApiConsumerToken {
    const actor = requireActor(input.actor);
    const record = this.tokens.get(input.tokenId);
    if (!record) {
      throw new ApiConsumerError("token_not_found", "Token not found.");
    }
    if (record.revokedAt !== null) {
      return cloneRecord(record);
    }
    const at = this.now();
    record.revokedAt = at;
    record.revocationReason = input.reason?.trim() || null;
    const identity = this.identities.get(record.consumerId);
    if (identity) {
      identity.updatedAt = at;
      identity.rotationHistory.push({
        id: this.generateId("history"),
        tokenId: record.id,
        action: "revoked",
        actor,
        at,
        reason: record.revocationReason,
        previousTokenId: null,
        replacementTokenId: null,
      });
    }
    this.audit({
      action: "token_revoked",
      actor,
      consumerId: record.consumerId,
      owner: record.owner,
      tokenId: record.id,
      reason: record.revocationReason,
      requestId: null,
      metadata: { revokedAt: at },
    });
    return cloneRecord(record);
  }

  // ── Authorization ─────────────────────────────────────────────────────────

  authenticate(input: AuthenticateInput): ConsumerAuthorizationResult {
    const rawToken = typeof input.token === "string" ? input.token.trim() : "";
    const actorFallback = input.actor?.trim() || "anonymous";

    const deny = (
      reason: ConsumerAuthorizationFailureReason,
      context: {
        consumerId?: string | null;
        owner?: string | null;
        tokenId?: string | null;
      } = {},
      extra: Pick<
        Extract<ConsumerAuthorizationResult, { ok: false }>,
        "missingScopes" | "allowedNetworks"
      > = {},
    ): ConsumerAuthorizationResult => {
      this.audit({
        action: "request_denied",
        actor: actorFallback,
        consumerId: context.consumerId ?? null,
        owner: context.owner ?? null,
        tokenId: context.tokenId ?? null,
        reason,
        requestId: input.requestId ?? null,
        metadata: {
          requestedScope: input.scope ?? null,
          requiredScopes: input.requiredScopes ? [...input.requiredScopes] : [],
          network: input.network ?? null,
        },
      });
      return { ok: false, reason, ...extra };
    };

    if (!rawToken) {
      return deny("missing_token");
    }
    const parsed = parseApiConsumerToken(rawToken);
    if (!parsed) {
      return deny("malformed_token");
    }
    const record = this.tokens.get(parsed.tokenId);
    if (!record) {
      // Perform equivalent hashing work to avoid early-exit timing leaks.
      verifyApiConsumerTokenHash(rawToken, "0".repeat(64));
      return deny("invalid_token", { tokenId: parsed.tokenId });
    }
    if (!verifyApiConsumerTokenHash(rawToken, record.verifierHash)) {
      return deny("invalid_token", {
        consumerId: record.consumerId,
        owner: record.owner,
        tokenId: record.id,
      });
    }
    const identity = this.identities.get(record.consumerId);
    if (!identity) {
      return deny("identity_not_found", {
        consumerId: record.consumerId,
        owner: record.owner,
        tokenId: record.id,
      });
    }
    const now = this.now();
    if (identity.status !== "active") {
      return deny(
        "identity_disabled",
        {
          consumerId: identity.id,
          owner: identity.owner,
          tokenId: record.id,
        },
      );
    }
    if (record.revokedAt !== null) {
      return deny("token_revoked", {
        consumerId: identity.id,
        owner: identity.owner,
        tokenId: record.id,
      });
    }
    if (now >= record.expiresAt) {
      return deny("token_expired", {
        consumerId: identity.id,
        owner: identity.owner,
        tokenId: record.id,
      });
    }
    if (
      record.replacedBy !== null &&
      (record.overlapValidUntil === null || now >= record.overlapValidUntil)
    ) {
      return deny("rotation_overlap_expired", {
        consumerId: identity.id,
        owner: identity.owner,
        tokenId: record.id,
      });
    }
    if (input.network !== undefined && !record.networks.includes(input.network)) {
      return deny(
        "network_not_allowed",
        {
          consumerId: identity.id,
          owner: identity.owner,
          tokenId: record.id,
        },
        { allowedNetworks: [...record.networks] },
      );
    }
    const requiredScopes: ApiConsumerScope[] = [
      ...(input.requiredScopes ?? []),
      ...(input.scope !== undefined ? [input.scope] : []),
    ];
    const missingScopes = [
      ...new Set(requiredScopes.filter((scope) => !record.scopes.includes(scope))),
    ];
    if (missingScopes.length > 0) {
      return deny(
        "scope_not_allowed",
        {
          consumerId: identity.id,
          owner: identity.owner,
          tokenId: record.id,
        },
        { missingScopes },
      );
    }

    this.audit({
      action: "request_authorized",
      actor: actorFallback === "anonymous" ? record.owner : actorFallback,
      consumerId: identity.id,
      owner: identity.owner,
      tokenId: record.id,
      reason: null,
      requestId: input.requestId ?? null,
      metadata: {
        requestedScope: input.scope ?? null,
        requiredScopes: [...new Set(requiredScopes)],
        network: input.network ?? null,
        rateClass: record.rateClass,
      },
    });
    return {
      ok: true,
      principal: {
        consumerId: identity.id,
        owner: identity.owner,
        tokenId: record.id,
        scopes: [...record.scopes],
        networks: [...record.networks],
        rateClass: record.rateClass,
        expiresAt: record.expiresAt,
      },
    };
  }

  // ── Read helpers ──────────────────────────────────────────────────────────

  getIdentity(consumerId: string): ApiConsumerIdentity | null {
    const identity = this.identities.get(consumerId);
    return identity ? cloneIdentity(identity) : null;
  }

  listIdentities(): ApiConsumerIdentity[] {
    return [...this.identities.values()].map(cloneIdentity);
  }

  /** Returns verifier-safe stored material for a token. */
  getToken(tokenId: string): StoredApiConsumerToken | null {
    const record = this.tokens.get(tokenId);
    return record ? cloneRecord(record) : null;
  }

  listTokens(): ApiConsumerTokenMetadata[] {
    return [...this.tokens.values()].map(toPublicTokenMetadata);
  }

  getRotationHistory(consumerId: string): TokenRotationHistoryEntry[] {
    const identity = this.identities.get(consumerId);
    return identity ? identity.rotationHistory.map((entry) => ({ ...entry })) : [];
  }

  getAuditEntries(): ApiConsumerAuditEntry[] {
    return this.auditLog.map(cloneAuditEntry);
  }

  /** Plaintext tokens must never appear in serialized registry state. */
  toVerifierSafeSnapshot(): {
    identities: ApiConsumerIdentity[];
    tokens: StoredApiConsumerToken[];
    audit: ApiConsumerAuditEntry[];
  } {
    return {
      identities: this.listIdentities(),
      tokens: [...this.tokens.values()].map(cloneRecord),
      audit: this.getAuditEntries(),
    };
  }
}

// ── Default registry ─────────────────────────────────────────────────────────

let defaultRegistry: ApiConsumerRegistry | null = null;

export function getApiConsumerRegistry(): ApiConsumerRegistry {
  return (defaultRegistry ??= new ApiConsumerRegistry());
}

export function setApiConsumerRegistry(
  registry: ApiConsumerRegistry | null,
): void {
  defaultRegistry = registry;
}
