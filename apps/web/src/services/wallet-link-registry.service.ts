import { createHash, randomUUID } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

export type WalletLinkAction = "link" | "unlink" | "set_primary";
export type WalletLinkChallengeStatus = "pending" | "verified" | "expired" | "failed";
export type WalletLinkStatus = "linked" | "unlinked";

export interface LinkedWalletRecord {
  subjectId: string;
  address: string;
  network: string;
  status: WalletLinkStatus;
  isPrimary: boolean;
  linkedAt: string;
  unlinkedAt?: string;
  lastVerifiedAt: string;
}

export interface WalletLinkChallenge {
  id: string;
  subjectId: string;
  address: string;
  network: string;
  action: WalletLinkAction;
  nonce: string;
  message: string;
  issuedAt: string;
  expiresAt: string;
  status: WalletLinkChallengeStatus;
  attemptCount: number;
  resolvedAt?: string;
}

export interface WalletLinkAuditEvent {
  id: string;
  subjectId: string;
  address: string;
  action: "challenge_issued" | "linked" | "link_rejected" | "unlinked" | "unlink_rejected" | "primary_changed" | "primary_change_rejected";
  at: string;
  challengeId?: string;
  details?: Record<string, unknown>;
}

export interface WalletLinkPublicRecord {
  address: string;
  network: string;
  status: WalletLinkStatus;
  isPrimary: boolean;
  linkedAt: string;
  unlinkedAt?: string;
  lastVerifiedAt: string;
}

export interface IssueWalletChallengeInput {
  subjectId: string;
  address: string;
  network?: string;
  action: WalletLinkAction;
  now?: number;
}

export interface VerifyWalletChallengeInput {
  subjectId: string;
  challengeId: string;
  signature: string;
  publicKey?: string;
  now?: number;
}

export interface WalletLinkRegistryOptions {
  challengeTtlMs?: number;
  maxAttempts?: number;
  now?: () => number;
}

export const DEFAULT_WALLET_CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_WALLET_MAX_ATTEMPTS = 5;
export const DEFAULT_WALLET_NETWORK = "stellar";

export class WalletLinkRegistryError extends Error {
  readonly code:
    | "INVALID_INPUT"
    | "NOT_FOUND"
    | "UNAUTHORIZED"
    | "CONFLICT"
    | "EXPIRED"
    | "REPLAYED"
    | "VERIFICATION_FAILED";
  readonly statusCode: number;

  constructor(code: WalletLinkRegistryError["code"], message: string, statusCode: number) {
    super(message);
    this.name = "WalletLinkRegistryError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function isWalletLinkRegistryError(error: unknown): error is WalletLinkRegistryError {
  return error instanceof WalletLinkRegistryError;
}

function nowIso(now: number): string {
  return new Date(now).toISOString();
}

function normalizeSubjectId(value: string): string {
  const subjectId = value?.trim();
  if (!subjectId) {
    throw new WalletLinkRegistryError("INVALID_INPUT", "subjectId is required", 400);
  }
  return subjectId;
}

function normalizeAddress(value: string): string {
  const address = value?.trim();
  if (!address || !StrKey.isValidEd25519PublicKey(address)) {
    throw new WalletLinkRegistryError("INVALID_INPUT", "A valid Stellar public key is required", 400);
  }
  return address;
}

function normalizeNetwork(value: string | undefined): string {
  const network = (value ?? DEFAULT_WALLET_NETWORK).trim().toLowerCase();
  if (!network || network.length > 64 || !/^[a-z0-9:_-]+$/.test(network)) {
    throw new WalletLinkRegistryError("INVALID_INPUT", "Invalid network", 400);
  }
  return network;
}

function linkKey(subjectId: string, network: string, address: string): string {
  return `${subjectId}\u0000${network}\u0000${address}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function buildWalletLinkMessage(input: {
  domain: string;
  subjectId: string;
  action: WalletLinkAction;
  address: string;
  network: string;
  challengeId: string;
  nonce: string;
  expiresAt: string;
}): string {
  return [
    input.domain,
    `subject:${input.subjectId}`,
    `action:${input.action}`,
    `address:${input.address}`,
    `network:${input.network}`,
    `challenge:${input.challengeId}`,
    `nonce:${input.nonce}`,
    `expires_at:${input.expiresAt}`,
  ].join("\n");
}

export class WalletLinkRegistryService {
  private readonly links = new Map<string, LinkedWalletRecord>();
  private readonly challenges = new Map<string, WalletLinkChallenge>();
  private readonly consumedChallengeIds = new Set<string>();
  private readonly consumedProofHashes = new Set<string>();
  private readonly auditEvents: WalletLinkAuditEvent[] = [];
  private readonly now: () => number;
  private readonly challengeTtlMs: number;
  private readonly maxAttempts: number;
  private readonly domain: string;

  constructor(options: WalletLinkRegistryOptions & { domain?: string } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.challengeTtlMs = options.challengeTtlMs ?? DEFAULT_WALLET_CHALLENGE_TTL_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_WALLET_MAX_ATTEMPTS;
    this.domain = options.domain ?? "fundable:wallet-link:v1";
  }

  issueChallenge(input: IssueWalletChallengeInput): WalletLinkChallenge {
    const subjectId = normalizeSubjectId(input.subjectId);
    const address = normalizeAddress(input.address);
    const network = normalizeNetwork(input.network);
    const action = input.action;
    if (!["link", "unlink", "set_primary"].includes(action)) {
      throw new WalletLinkRegistryError("INVALID_INPUT", "Invalid action", 400);
    }
    const now = input.now ?? this.now();
    const key = linkKey(subjectId, network, address);
    const existing = this.links.get(key);

    if (action === "link") {
      if (existing?.status === "linked") {
        throw new WalletLinkRegistryError("CONFLICT", "Wallet is already linked to this account", 409);
      }
      this.assertAddressNotLinkedElsewhere(subjectId, network, address);
    }
    if (action === "unlink") {
      if (!existing || existing.status !== "linked") {
        throw new WalletLinkRegistryError("NOT_FOUND", "Linked wallet not found", 404);
      }
      if (existing.isPrimary && this.countActiveLinks(subjectId) > 1) {
        throw new WalletLinkRegistryError(
          "CONFLICT",
          "Primary wallet cannot be unlinked while other wallets are linked; set a new primary first",
          409,
        );
      }
    }
    if (action === "set_primary") {
      if (!existing || existing.status !== "linked") {
        throw new WalletLinkRegistryError("NOT_FOUND", "Linked wallet not found", 404);
      }
    }

    const challenge: WalletLinkChallenge = {
      id: randomUUID(),
      subjectId,
      address,
      network,
      action,
      nonce: randomUUID().replace(/-/g, ""),
      issuedAt: nowIso(now),
      expiresAt: nowIso(now + this.challengeTtlMs),
      status: "pending",
      attemptCount: 0,
      message: "",
    };
    challenge.message = buildWalletLinkMessage({
      domain: this.domain,
      subjectId,
      action,
      address,
      network,
      challengeId: challenge.id,
      nonce: challenge.nonce,
      expiresAt: challenge.expiresAt,
    });
    this.challenges.set(challenge.id, challenge);
    this.audit({
      subjectId,
      address,
      action: "challenge_issued",
      at: challenge.issuedAt,
      challengeId: challenge.id,
      details: { walletAction: action, network },
    });
    return { ...challenge };
  }

  verifyChallenge(input: VerifyWalletChallengeInput): { challenge: WalletLinkChallenge; wallet?: WalletLinkPublicRecord } {
    const subjectId = normalizeSubjectId(input.subjectId);
    const challenge = this.challenges.get(input.challengeId);
    if (!challenge) {
      throw new WalletLinkRegistryError("NOT_FOUND", "Wallet link challenge not found", 404);
    }
    if (challenge.subjectId !== subjectId) {
      throw new WalletLinkRegistryError("UNAUTHORIZED", "Challenge does not belong to subject", 403);
    }

    const now = input.now ?? this.now();
    if (this.consumedChallengeIds.has(challenge.id) || challenge.status === "verified") {
      throw new WalletLinkRegistryError("REPLAYED", "Challenge has already been used", 409);
    }
    if (challenge.status === "failed" || challenge.status === "expired") {
      throw new WalletLinkRegistryError("CONFLICT", `Challenge is ${challenge.status}`, 409);
    }
    if (new Date(challenge.expiresAt).getTime() <= now) {
      this.markChallenge(challenge, "expired", now);
      this.audit({
        subjectId,
        address: challenge.address,
        action: this.rejectAuditAction(challenge.action),
        at: nowIso(now),
        challengeId: challenge.id,
        details: { reason: "expired", walletAction: challenge.action },
      });
      throw new WalletLinkRegistryError("EXPIRED", "Wallet link challenge has expired", 410);
    }
    if (challenge.attemptCount >= this.maxAttempts) {
      this.markChallenge(challenge, "failed", now);
      throw new WalletLinkRegistryError("VERIFICATION_FAILED", "Challenge attempt limit exceeded", 429);
    }

    challenge.attemptCount += 1;
    this.challenges.set(challenge.id, challenge);

    const proofHash = sha256(`${challenge.id}:${input.signature}`);
    if (this.consumedProofHashes.has(proofHash)) {
      this.markChallenge(challenge, "failed", now);
      throw new WalletLinkRegistryError("REPLAYED", "Proof has already been used", 409);
    }

    const signatureOk = this.verifySignature(challenge, input.signature, input.publicKey);
    if (!signatureOk) {
      const terminal = challenge.attemptCount >= this.maxAttempts;
      this.markChallenge(challenge, terminal ? "failed" : "pending", now, terminal);
      this.audit({
        subjectId,
        address: challenge.address,
        action: this.rejectAuditAction(challenge.action),
        at: nowIso(now),
        challengeId: challenge.id,
        details: { reason: "invalid_signature", walletAction: challenge.action, terminal },
      });
      throw new WalletLinkRegistryError("VERIFICATION_FAILED", "Invalid wallet ownership proof", 401);
    }

    // Re-check invariants at verification time to prevent TOCTOU races.
    if (challenge.action === "link") {
      this.assertAddressNotLinkedElsewhere(subjectId, challenge.network, challenge.address);
    }

    this.consumedChallengeIds.add(challenge.id);
    this.consumedProofHashes.add(proofHash);
    this.markChallenge(challenge, "verified", now);

    const wallet = this.applyAction(challenge, now);
    return { challenge: { ...challenge }, wallet };
  }

  listWallets(subjectIdInput: string): WalletLinkPublicRecord[] {
    const subjectId = normalizeSubjectId(subjectIdInput);
    return Array.from(this.links.values())
      .filter((record) => record.subjectId === subjectId && record.status === "linked")
      .sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        return a.linkedAt.localeCompare(b.linkedAt);
      })
      .map((record) => this.toPublic(record));
  }

  getAuditEvents(subjectIdInput?: string): WalletLinkAuditEvent[] {
    const subjectId = subjectIdInput?.trim();
    return this.auditEvents
      .filter((event) => (subjectId ? event.subjectId === subjectId : true))
      .map((event) => ({ ...event, details: event.details ? { ...event.details } : undefined }));
  }

  private toPublic(record: LinkedWalletRecord): WalletLinkPublicRecord {
    return {
      address: record.address,
      network: record.network,
      status: record.status,
      isPrimary: record.isPrimary,
      linkedAt: record.linkedAt,
      unlinkedAt: record.unlinkedAt,
      lastVerifiedAt: record.lastVerifiedAt,
    };
  }

  private applyAction(challenge: WalletLinkChallenge, now: number): WalletLinkPublicRecord {
    const key = linkKey(challenge.subjectId, challenge.network, challenge.address);
    const existing = this.links.get(key);
    if (challenge.action === "link") {
      const hasPrimary = this.countActiveLinks(challenge.subjectId) > 0;
      const record: LinkedWalletRecord = {
        subjectId: challenge.subjectId,
        address: challenge.address,
        network: challenge.network,
        status: "linked",
        isPrimary: existing?.isPrimary ?? !hasPrimary,
        linkedAt: existing?.linkedAt ?? nowIso(now),
        unlinkedAt: undefined,
        lastVerifiedAt: nowIso(now),
      };
      this.links.set(key, record);
      this.audit({
        subjectId: challenge.subjectId,
        address: challenge.address,
        action: "linked",
        at: record.lastVerifiedAt,
        challengeId: challenge.id,
        details: { network: challenge.network, isPrimary: record.isPrimary },
      });
      return this.toPublic(record);
    }

    if (!existing || existing.status !== "linked") {
      throw new WalletLinkRegistryError("NOT_FOUND", "Linked wallet not found", 404);
    }

    if (challenge.action === "unlink") {
      if (existing.isPrimary && this.countActiveLinks(challenge.subjectId) > 1) {
        throw new WalletLinkRegistryError(
          "CONFLICT",
          "Primary wallet cannot be unlinked while other wallets are linked; set a new primary first",
          409,
        );
      }
      const updated: LinkedWalletRecord = {
        ...existing,
        status: "unlinked",
        isPrimary: false,
        unlinkedAt: nowIso(now),
        lastVerifiedAt: nowIso(now),
      };
      this.links.set(key, updated);
      this.audit({
        subjectId: challenge.subjectId,
        address: challenge.address,
        action: "unlinked",
        at: updated.unlinkedAt!,
        challengeId: challenge.id,
        details: { network: challenge.network },
      });
      if (this.countActiveLinks(challenge.subjectId) === 0) {
        // no-op: subject has no primary wallet
      }
      return this.toPublic(updated);
    }

    // set_primary
    for (const [k, record] of this.links.entries()) {
      if (record.subjectId !== challenge.subjectId || record.status !== "linked") continue;
      this.links.set(k, { ...record, isPrimary: k === key, lastVerifiedAt: k === key ? nowIso(now) : record.lastVerifiedAt });
    }
    const primary = this.links.get(key)!;
    this.audit({
      subjectId: challenge.subjectId,
      address: challenge.address,
      action: "primary_changed",
      at: nowIso(now),
      challengeId: challenge.id,
      details: { network: challenge.network },
    });
    return this.toPublic(primary);
  }

  private verifySignature(challenge: WalletLinkChallenge, signature: string, publicKey?: string): boolean {
    if (!signature || typeof signature !== "string") return false;
    if (publicKey && publicKey !== challenge.address) return false;
    try {
      const keypair = Keypair.fromPublicKey(challenge.address);
      const signatureBytes = Buffer.from(signature, "base64");
      if (signatureBytes.length !== 64) return false;
      return keypair.verify(Buffer.from(challenge.message, "utf8"), signatureBytes);
    } catch {
      return false;
    }
  }

  private assertAddressNotLinkedElsewhere(subjectId: string, network: string, address: string): void {
    for (const record of this.links.values()) {
      if (record.status !== "linked") continue;
      if (record.network !== network || record.address !== address) continue;
      if (record.subjectId !== subjectId) {
        // Do not reveal owning subject; prevent takeover/duplicate claim.
        throw new WalletLinkRegistryError("CONFLICT", "Wallet address is already linked", 409);
      }
    }
  }

  private countActiveLinks(subjectId: string): number {
    let count = 0;
    for (const record of this.links.values()) {
      if (record.subjectId === subjectId && record.status === "linked") count += 1;
    }
    return count;
  }

  private markChallenge(challenge: WalletLinkChallenge, status: WalletLinkChallengeStatus, now: number, terminal = status !== "pending"): void {
    challenge.status = status;
    if (terminal) challenge.resolvedAt = nowIso(now);
    this.challenges.set(challenge.id, challenge);
  }

  private rejectAuditAction(action: WalletLinkAction): WalletLinkAuditEvent["action"] {
    if (action === "link") return "link_rejected";
    if (action === "unlink") return "unlink_rejected";
    return "primary_change_rejected";
  }

  private audit(event: Omit<WalletLinkAuditEvent, "id">): void {
    this.auditEvents.push({ id: randomUUID(), ...event });
  }
}

let defaultWalletLinkRegistry: WalletLinkRegistryService | undefined;
export function getWalletLinkRegistry(): WalletLinkRegistryService {
  return (defaultWalletLinkRegistry ??= new WalletLinkRegistryService());
}
export function setWalletLinkRegistry(service: WalletLinkRegistryService): void {
  defaultWalletLinkRegistry = service;
}
