import { createHash, randomUUID } from "node:crypto";

/**
 * Session registry (issue #378).
 *
 * Tracks active app sessions per user/device with privacy-safe metadata and
 * per-session revocation. Device identifiers are hashed; no signing secrets or
 * raw tokens are stored.
 */

export type SessionStatus = "active" | "revoked" | "expired";

export interface SessionRecord {
  /** Internal session id (opaque). */
  id: string;
  /** Authenticated subject (user/account id). */
  subjectId: string;
  /** Hashed device identifier; raw device id is never stored. */
  deviceIdHash: string;
  /** Human-safe device label supplied by client (optional, sanitized). */
  deviceLabel?: string;
  /** Wallet/account context bound to this session (public address only). */
  walletAddress?: string;
  network?: string;
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number;
  revokedAt?: number;
  status: SessionStatus;
}

export interface SessionMetadataView {
  id: string;
  subjectId: string;
  deviceIdHash: string;
  deviceLabel?: string;
  walletAddress?: string;
  network?: string;
  createdAt: number;
  lastActiveAt: number;
  expiresAt: number;
  revokedAt?: number;
  status: SessionStatus;
  isCurrent: boolean;
}

export interface CreateSessionInput {
  subjectId: string;
  /** Raw device identifier from client; will be hashed before storage. */
  deviceId: string;
  deviceLabel?: string;
  walletAddress?: string;
  network?: string;
  ttlMs?: number;
  now?: number;
}

export interface SessionRegistryOptions {
  defaultTtlMs?: number;
  retentionMs?: number;
  now?: () => number;
}

export const DEFAULT_SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
export const DEFAULT_SESSION_RETENTION_MS = 1000 * 60 * 60 * 24 * 90; // 90 days after expiry/revocation

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sanitizeLabel(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const clean = label.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 64);
  return clean.length > 0 ? clean : undefined;
}

function sanitizePublicAddress(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const clean = value.trim();
  // public wallet address only; never accept secret seed/key material
  if (clean.length === 0 || clean.length > 128) return undefined;
  if (/^S[A-Z2-7]{55}$/.test(clean)) {
    // Looks like a Stellar secret seed - reject.
    return undefined;
  }
  return clean;
}

export class SessionRegistryError extends Error {
  readonly code: "NOT_FOUND" | "UNAUTHORIZED" | "INVALID_INPUT";
  readonly statusCode: number;
  constructor(code: SessionRegistryError["code"], message: string, statusCode: number) {
    super(message);
    this.name = "SessionRegistryError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function isSessionRegistryError(error: unknown): error is SessionRegistryError {
  return error instanceof SessionRegistryError;
}

export class SessionRegistryService {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly retentionMs: number;

  constructor(options: SessionRegistryOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.retentionMs = options.retentionMs ?? DEFAULT_SESSION_RETENTION_MS;
  }

  private normalize(record: SessionRecord): SessionRecord {
    if (record.status === "active" && record.expiresAt <= this.now()) {
      return { ...record, status: "expired" };
    }
    return record;
  }

  createSession(input: CreateSessionInput): { session: SessionRecord; sessionToken: string } {
    const subjectId = input.subjectId?.trim();
    const deviceId = input.deviceId?.trim();
    if (!subjectId) {
      throw new SessionRegistryError("INVALID_INPUT", "subjectId is required", 400);
    }
    if (!deviceId) {
      throw new SessionRegistryError("INVALID_INPUT", "deviceId is required", 400);
    }

    const now = input.now ?? this.now();
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    const session: SessionRecord = {
      id: randomUUID(),
      subjectId,
      deviceIdHash: sha256(deviceId),
      deviceLabel: sanitizeLabel(input.deviceLabel),
      walletAddress: sanitizePublicAddress(input.walletAddress),
      network: input.network?.trim() || undefined,
      createdAt: now,
      lastActiveAt: now,
      expiresAt: now + ttlMs,
      status: "active",
    };
    // Token is returned to caller once; registry stores only the session record.
    // The token is an opaque handle carrying no signing secret.
    const sessionToken = `sess_${session.id}_${randomUUID().replace(/-/g, "")}`;
    this.sessions.set(session.id, session);
    this.prune(subjectId);
    return { session, sessionToken };
  }

  touch(sessionId: string, now = this.now()): SessionRecord | null {
    const record = this.sessions.get(sessionId);
    if (!record) return null;
    const normalized = this.normalize(record);
    if (normalized.status !== "active") {
      this.sessions.set(sessionId, normalized);
      return normalized;
    }
    const updated = { ...normalized, lastActiveAt: now };
    this.sessions.set(sessionId, updated);
    return updated;
  }

  getSession(sessionId: string): SessionRecord | null {
    const record = this.sessions.get(sessionId);
    if (!record) return null;
    const normalized = this.normalize(record);
    this.sessions.set(sessionId, normalized);
    return normalized;
  }

  /**
   * Validate that a session is active and belongs to the subject.
   * Revoked/expired sessions fail closed.
   */
  assertActiveSession(sessionId: string, subjectId?: string): SessionRecord {
    const record = this.getSession(sessionId);
    if (!record) {
      throw new SessionRegistryError("NOT_FOUND", "Session not found", 404);
    }
    if (subjectId && record.subjectId !== subjectId) {
      throw new SessionRegistryError("UNAUTHORIZED", "Session does not belong to subject", 403);
    }
    if (record.status === "revoked") {
      throw new SessionRegistryError("UNAUTHORIZED", "Session has been revoked", 401);
    }
    if (record.status === "expired") {
      throw new SessionRegistryError("UNAUTHORIZED", "Session has expired", 401);
    }
    return record;
  }

  listSessions(subjectId: string, currentSessionId?: string): SessionMetadataView[] {
    this.prune(subjectId);
    return Array.from(this.sessions.values())
      .map((r) => this.normalize(r))
      .filter((r) => r.subjectId === subjectId)
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      .map((r) => ({
        id: r.id,
        subjectId: r.subjectId,
        deviceIdHash: r.deviceIdHash,
        deviceLabel: r.deviceLabel,
        walletAddress: r.walletAddress,
        network: r.network,
        createdAt: r.createdAt,
        lastActiveAt: r.lastActiveAt,
        expiresAt: r.expiresAt,
        revokedAt: r.revokedAt,
        status: r.status,
        isCurrent: r.id === currentSessionId,
      }));
  }

  revokeSession(sessionId: string, subjectId: string): SessionRecord {
    const record = this.getSession(sessionId);
    if (!record) {
      throw new SessionRegistryError("NOT_FOUND", "Session not found", 404);
    }
    if (record.subjectId !== subjectId) {
      throw new SessionRegistryError("UNAUTHORIZED", "Session does not belong to subject", 403);
    }
    if (record.status === "revoked") return record;
    const updated: SessionRecord = {
      ...record,
      status: "revoked",
      revokedAt: this.now(),
    };
    this.sessions.set(sessionId, updated);
    return updated;
  }

  revokeAllOtherSessions(subjectId: string, currentSessionId: string): number {
    let count = 0;
    for (const record of this.sessions.values()) {
      if (record.subjectId !== subjectId || record.id === currentSessionId) continue;
      const normalized = this.normalize(record);
      if (normalized.status === "active") {
        this.sessions.set(record.id, {
          ...normalized,
          status: "revoked",
          revokedAt: this.now(),
        });
        count += 1;
      } else {
        this.sessions.set(record.id, normalized);
      }
    }
    return count;
  }

  /** Remove expired/revoked sessions past retention window. */
  prune(subjectId?: string): number {
    const cutoff = this.now() - this.retentionMs;
    let removed = 0;
    for (const [id, record] of this.sessions.entries()) {
      if (subjectId && record.subjectId !== subjectId) continue;
      const normalized = this.normalize(record);
      const terminalAt = normalized.revokedAt ?? normalized.expiresAt;
      if (normalized.status !== "active" && terminalAt < cutoff) {
        this.sessions.delete(id);
        removed += 1;
      } else {
        this.sessions.set(id, normalized);
      }
    }
    return removed;
  }
}

let defaultSessionRegistry: SessionRegistryService | undefined;
export function getSessionRegistry(): SessionRegistryService {
  return (defaultSessionRegistry ??= new SessionRegistryService());
}
export function setSessionRegistry(service: SessionRegistryService): void {
  defaultSessionRegistry = service;
}
