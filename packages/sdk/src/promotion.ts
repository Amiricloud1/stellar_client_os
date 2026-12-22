/**
 * Verified deployment manifest promotion pipeline — issue #380
 *
 * Promotes a reviewed contract deployment set from testnet to production
 * without hand-editing contract IDs or losing provenance.
 *
 * A "promotion record" binds together:
 *   - the WASM hash of every contract (artifact identity)
 *   - the source revision that produced those WASMs (build provenance)
 *   - the source and target networks (network identity)
 *   - the deployer's Stellar public key (authorization)
 *   - the full contract ID set (deployment completeness)
 *
 * The record is then signed with an Ed25519 key and the signature is
 * verified before any downstream consumer may act on it, so the manifest
 * cannot be silently altered after the WASM artifacts are reviewed.
 *
 * CI validation is provided by {@link validatePromotionRecord} which rejects:
 *   - mismatched WASM hashes between source and target entries
 *   - stale builds (source commit absent when required)
 *   - incomplete contract sets (target is missing contracts present in source)
 *   - wrong network direction (must always be testnet → mainnet)
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PROMOTION_SCHEMA_VERSION = 1 as const;
export const PROMOTION_SIGNATURE_DOMAIN = "fundable-deployment-promotion-v1";

// ---------------------------------------------------------------------------
// Regex helpers (kept module-private)
// ---------------------------------------------------------------------------

const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX40_RE = /^[0-9a-f]{40}$/i;
const ACCOUNT_RE = /^G[A-Z2-7]{55}$/;
const CONTRACT_RE = /^C[A-Z2-7]{55}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[A-Za-z0-9.+-]+)?(\+[A-Za-z0-9.+-]+)?$/;
const ISO8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A single contract entry within a promotion record.
 *
 * Every field that could vary between testnet and mainnet deployments is
 * captured here so a promotion validator can compare source vs target entries
 * and reject mismatched artifacts.
 */
export interface PromotionContractEntry {
  /** On-chain Soroban contract address (C…). */
  contractId: string;
  /**
   * SHA-256 hex hash (64 lowercase chars) of the WASM binary installed
   * on-chain.  Source and target entries for the same contract name must carry
   * the same wasmHash — a mismatch means a different binary was deployed.
   */
  wasmHash: string;
  /** Semver contract spec version. */
  specVersion: string;
  /** Ledger sequence at which this deployment was confirmed (integer ≥ 1). */
  deploymentLedger: number;
  /** Transaction hash of the deployment transaction (64 lowercase hex). */
  txHash: string;
}

/**
 * The signed payload of a promotion record.
 *
 * All fields that have security or provenance significance are present here
 * and are covered by the Ed25519 signature, so any post-signing alteration
 * is detectable.
 */
export interface PromotionStatement {
  schemaVersion: 1;
  /**
   * Network the contracts were promoted FROM.  Must be `"testnet"`.
   * Restricting the source network prevents accidental mainnet→mainnet
   * "promotions" that bypass the review flow.
   */
  sourceNetwork: "testnet";
  /**
   * Network the contracts are being promoted TO.  Must be `"mainnet"`.
   */
  targetNetwork: "mainnet";
  /**
   * Full 40-character git commit SHA of the source code from which every
   * WASM in this promotion set was built.  Required — omitting it makes
   * stale-build detection impossible.
   */
  sourceCommit: string;
  /**
   * Stellar public key (G…) of the operator authorising this promotion.
   * Recorded in the signed payload so the authorization identity is
   * cryptographically bound to the artifact set.
   */
  deployerPublicKey: string;
  /**
   * Map of contract name → deployment metadata captured from the **source**
   * (testnet) manifest at the time of signing.
   */
  sourceContracts: Record<string, PromotionContractEntry>;
  /**
   * Map of contract name → deployment metadata captured from the **target**
   * (mainnet) manifest at the time of signing.
   *
   * Every name that appears in `sourceContracts` must also appear here.
   * The `wasmHash` for each contract must be identical to the corresponding
   * source entry.
   */
  targetContracts: Record<string, PromotionContractEntry>;
  /** ISO-8601 UTC timestamp when this promotion statement was created. */
  promotedAt: string;
  /** Free-form operator note (optional). */
  note?: string;
}

/**
 * A signed promotion record — the `PromotionStatement` together with the
 * Ed25519 signature envelope that authenticates it.
 */
export interface SignedPromotionRecord {
  schemaVersion: 1;
  algorithm: "ed25519";
  /** Identifier for the signing key (e.g. `sha256:<16-hex>` fingerprint). */
  keyId: string;
  /** Human- or automation-readable signer identity. */
  signer: string;
  /** ISO-8601 UTC timestamp when the record was signed. */
  signedAt: string;
  /** SHA-256 hex digest of the canonicalized promotion statement. */
  statementSha256: string;
  /** Base64-encoded Ed25519 signature over the domain-separated payload. */
  signature: string;
  /** The signed statement (embedded for self-contained verification). */
  statement: PromotionStatement;
}

/** Options accepted by {@link signPromotionRecord}. */
export interface SignPromotionRecordOptions {
  privateKeyPem: string;
  signer: string;
  keyId?: string;
  /** Override the signing timestamp (useful in tests). */
  signedAt?: string;
}

/** Error codes that {@link PromotionError} can carry. */
export type PromotionErrorCode =
  | "INVALID_STATEMENT"
  | "SIGNING_KEY_INVALID"
  | "SIGNATURE_INVALID"
  | "UNTRUSTED_SIGNER"
  | "WRONG_NETWORK_DIRECTION"
  | "WASM_HASH_MISMATCH"
  | "MISSING_CONTRACT"
  | "STALE_BUILD"
  | "INCOMPLETE_CONTRACT_SET";

/** Explicit error type for all promotion failures. */
export class PromotionError extends Error {
  readonly code: PromotionErrorCode;
  readonly recoveryHint: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: PromotionErrorCode,
    message: string,
    recoveryHint: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PromotionError";
    this.code = code;
    this.recoveryHint = recoveryHint;
    this.details = details;
    Object.setPrototypeOf(this, PromotionError.prototype);
  }
}

export function isPromotionError(error: unknown): error is PromotionError {
  return error instanceof PromotionError;
}

/**
 * Verification result returned by {@link verifyPromotionRecord}.
 *
 * The discriminated union makes it easy to handle success and failure in a
 * type-safe way without try/catch at the call site.
 */
export type PromotionVerificationResult =
  | {
      ok: true;
      keyId: string;
      signer: string;
      statementSha256: string;
      promotedContracts: string[];
    }
  | {
      ok: false;
      code: PromotionErrorCode;
      message: string;
      recoveryHint: string;
      details?: Record<string, unknown>;
    };

/** Policy options for {@link verifyPromotionRecord}. */
export interface PromotionVerificationPolicy {
  /**
   * Trusted signer public keys.  At least one must match the keyId in the
   * signed record.
   */
  trustedSigners: Array<{ keyId: string; publicKeyPem: string }>;
  /**
   * When true (default), every contract in `sourceContracts` must also appear
   * in `targetContracts` and their `wasmHash` values must agree.
   */
  requireCompleteContractSet?: boolean;
  /**
   * When true (default), `sourceCommit` must be a non-empty 40-char hex SHA.
   * Set to false only in test environments.
   */
  requireSourceCommit?: boolean;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isNonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Deterministic JSON canonicalisation (sorted keys, no whitespace). */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${(value as unknown[]).map(canonicalize).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const entries = sortedKeys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`);
  return `{${entries.join(",")}}`;
}

/** Compute SHA-256 hex of canonicalized statement. */
function statementDigest(statement: PromotionStatement): string {
  const canonical = canonicalize(statement);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Build the bytes that are signed/verified (domain-separated). */
function signingPayload(statementSha256: string): Buffer {
  return Buffer.from(
    `${PROMOTION_SIGNATURE_DOMAIN}\n${statementSha256}`,
    "utf8",
  );
}

/** Derive a short key fingerprint from a PEM public key. */
function computeKeyId(publicKeyPem: string): string {
  try {
    const keyObj = createPublicKey(publicKeyPem);
    const der = keyObj.export({ type: "spki", format: "der" });
    const fp = createHash("sha256").update(der).digest("hex").slice(0, 16);
    return `sha256:${fp}`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PromotionError(
      "SIGNING_KEY_INVALID",
      `Cannot derive key ID from public key: ${msg}`,
      "Provide a valid Ed25519 SPKI PEM public key",
    );
  }
}

// ---------------------------------------------------------------------------
// Statement validation
// ---------------------------------------------------------------------------

/**
 * Validate the structural integrity of a {@link PromotionStatement}.
 *
 * Throws {@link PromotionError} with `INVALID_STATEMENT` on any failure.
 */
export function validatePromotionStatement(statement: unknown): PromotionStatement {
  if (!statement || typeof statement !== "object" || Array.isArray(statement)) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      "Promotion statement must be a non-null object",
      "Provide a valid schemaVersion 1 PromotionStatement",
    );
  }

  const s = statement as Record<string, unknown>;

  if (s["schemaVersion"] !== PROMOTION_SCHEMA_VERSION) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `Unsupported schemaVersion: ${String(s["schemaVersion"])}`,
      "Use schemaVersion 1",
    );
  }

  // ── network direction ──────────────────────────────────────────────────────
  if (s["sourceNetwork"] !== "testnet") {
    throw new PromotionError(
      "WRONG_NETWORK_DIRECTION",
      `sourceNetwork must be "testnet", got "${String(s["sourceNetwork"])}"`,
      "Only testnet→mainnet promotions are supported",
    );
  }
  if (s["targetNetwork"] !== "mainnet") {
    throw new PromotionError(
      "WRONG_NETWORK_DIRECTION",
      `targetNetwork must be "mainnet", got "${String(s["targetNetwork"])}"`,
      "Only testnet→mainnet promotions are supported",
    );
  }

  // ── sourceCommit ───────────────────────────────────────────────────────────
  if (!isNonEmpty(s["sourceCommit"]) || !HEX40_RE.test(s["sourceCommit"] as string)) {
    throw new PromotionError(
      "STALE_BUILD",
      `sourceCommit must be a 40-character lowercase hex git SHA, got "${String(s["sourceCommit"])}"`,
      "Provide the full git commit SHA of the source that produced the WASM artifacts",
    );
  }

  // ── deployerPublicKey ──────────────────────────────────────────────────────
  if (!isNonEmpty(s["deployerPublicKey"]) || !ACCOUNT_RE.test(s["deployerPublicKey"] as string)) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `deployerPublicKey must be a Stellar public key (G…), got "${String(s["deployerPublicKey"])}"`,
      "Set deployerPublicKey to the G… address of the deployment operator",
    );
  }

  // ── promotedAt ─────────────────────────────────────────────────────────────
  if (!isNonEmpty(s["promotedAt"]) || !ISO8601_RE.test(s["promotedAt"] as string)) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `promotedAt must be an ISO-8601 UTC timestamp, got "${String(s["promotedAt"])}"`,
      "Set promotedAt to an ISO-8601 UTC timestamp (e.g. 2026-01-01T00:00:00Z)",
    );
  }

  // ── contract entries ───────────────────────────────────────────────────────
  for (const side of ["sourceContracts", "targetContracts"] as const) {
    const contracts = s[side];
    if (!contracts || typeof contracts !== "object" || Array.isArray(contracts)) {
      throw new PromotionError(
        "INVALID_STATEMENT",
        `${side} must be a non-null object`,
        `Populate ${side} with at least one contract entry`,
      );
    }

    const entries = contracts as Record<string, unknown>;
    if (Object.keys(entries).length === 0) {
      throw new PromotionError(
        "INCOMPLETE_CONTRACT_SET",
        `${side} must contain at least one contract entry`,
        `Add all deployed contracts to ${side}`,
      );
    }

    for (const [name, entry] of Object.entries(entries)) {
      validateContractEntry(name, entry, side);
    }
  }

  return statement as PromotionStatement;
}

function validateContractEntry(
  name: string,
  entry: unknown,
  side: string,
): void {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `${side}.${name} must be an object`,
      `Provide a valid PromotionContractEntry for ${name}`,
    );
  }

  const e = entry as Record<string, unknown>;

  if (!isNonEmpty(e["contractId"]) || !CONTRACT_RE.test(e["contractId"] as string)) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `${side}.${name}.contractId must be a Stellar contract address (C…), got "${String(e["contractId"])}"`,
      "Use the on-chain C… address returned by the deploy operation",
    );
  }

  if (!isNonEmpty(e["wasmHash"]) || !HEX64_RE.test(e["wasmHash"] as string)) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `${side}.${name}.wasmHash must be 64 lowercase hex chars, got "${String(e["wasmHash"])}"`,
      "Use the SHA-256 hex hash of the installed WASM binary",
    );
  }

  if (!isNonEmpty(e["specVersion"]) || !SEMVER_RE.test(e["specVersion"] as string)) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `${side}.${name}.specVersion must be a semver string, got "${String(e["specVersion"])}"`,
      "Use a semver version matching the contract Cargo.toml",
    );
  }

  if (
    typeof e["deploymentLedger"] !== "number" ||
    !Number.isInteger(e["deploymentLedger"]) ||
    (e["deploymentLedger"] as number) < 1
  ) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `${side}.${name}.deploymentLedger must be an integer ≥ 1, got ${String(e["deploymentLedger"])}`,
      "Set deploymentLedger to the ledger sequence at which the contract was deployed",
    );
  }

  if (!isNonEmpty(e["txHash"]) || !HEX64_RE.test(e["txHash"] as string)) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      `${side}.${name}.txHash must be 64 lowercase hex chars, got "${String(e["txHash"])}"`,
      "Use the transaction hash of the deployment transaction",
    );
  }
}

// ---------------------------------------------------------------------------
// Promotion validation (CI check — no crypto)
// ---------------------------------------------------------------------------

/**
 * Validate a {@link PromotionStatement} for CI promotion-gate checks.
 *
 * This function does **not** verify the cryptographic signature — use
 * {@link verifyPromotionRecord} for that.  It enforces the business rules:
 *
 * 1. Every contract in `sourceContracts` must appear in `targetContracts`.
 * 2. `wasmHash` must be identical between source and target entries.
 * 3. `sourceCommit` must be present (stale-build check).
 * 4. Network direction must be testnet → mainnet.
 *
 * Returns `{ valid: true }` on success; `{ valid: false, errors }` on failure
 * so CI can report all issues in one pass.
 */
export function validatePromotionRecord(
  statement: PromotionStatement,
  options: { requireSourceCommit?: boolean } = {},
): { valid: true } | { valid: false; errors: string[] } {
  const errors: string[] = [];
  const requireSourceCommit = options.requireSourceCommit ?? true;

  // ── network direction ──────────────────────────────────────────────────────
  if (statement.sourceNetwork !== "testnet" || statement.targetNetwork !== "mainnet") {
    errors.push(
      `Network direction must be testnet→mainnet, got ` +
        `${statement.sourceNetwork}→${statement.targetNetwork}`,
    );
  }

  // ── stale build ────────────────────────────────────────────────────────────
  if (requireSourceCommit) {
    if (!isNonEmpty(statement.sourceCommit) || !HEX40_RE.test(statement.sourceCommit)) {
      errors.push(
        "sourceCommit is missing or invalid — cannot verify build provenance",
      );
    }
  }

  // ── completeness: every source contract must appear in target ──────────────
  const sourceNames = Object.keys(statement.sourceContracts);
  const targetNames = new Set(Object.keys(statement.targetContracts));

  if (sourceNames.length === 0) {
    errors.push("sourceContracts is empty — nothing to promote");
  }

  for (const name of sourceNames) {
    if (!targetNames.has(name)) {
      errors.push(
        `Contract "${name}" is present in sourceContracts but missing from targetContracts`,
      );
      continue;
    }

    // ── wasmHash match ────────────────────────────────────────────────────────
    const srcHash = statement.sourceContracts[name].wasmHash;
    const tgtHash = statement.targetContracts[name].wasmHash;
    if (srcHash !== tgtHash) {
      errors.push(
        `contracts.${name}: wasmHash mismatch — ` +
          `source="${srcHash}" target="${tgtHash}". ` +
          `Rebuild the mainnet deployment from the same source commit.`,
      );
    }
  }

  // ── target must not have extra contracts not in source ────────────────────
  for (const name of targetNames) {
    if (!statement.sourceContracts[name]) {
      errors.push(
        `Contract "${name}" is present in targetContracts but missing from sourceContracts`,
      );
    }
  }

  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

/**
 * Sign a {@link PromotionStatement} with an Ed25519 private key.
 *
 * Returns a {@link SignedPromotionRecord} that embeds the statement alongside
 * the signature so it is fully self-contained for offline verification.
 *
 * @throws {@link PromotionError} with `INVALID_STATEMENT` if the statement is
 *   structurally invalid, or `SIGNING_KEY_INVALID` if the key cannot be used.
 */
export function signPromotionRecord(
  statement: PromotionStatement,
  options: SignPromotionRecordOptions,
): SignedPromotionRecord {
  // Validate structure before signing — no point signing a bad statement.
  validatePromotionStatement(statement);

  const signerIdentity = options.signer?.trim();
  if (!signerIdentity) {
    throw new PromotionError(
      "INVALID_STATEMENT",
      "signer identity is required",
      "Provide a non-empty signer identity (e.g. the CI workflow or operator ID)",
    );
  }

  let privateKey: ReturnType<typeof createPrivateKey>;
  let derivedPublicKeyPem: string;

  try {
    privateKey = createPrivateKey(options.privateKeyPem);
    if (privateKey.asymmetricKeyType !== "ed25519") {
      throw new Error("Signing key must be an Ed25519 private key");
    }
    const pubKey = createPublicKey(privateKey);
    derivedPublicKeyPem = pubKey.export({ type: "spki", format: "pem" }).toString();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new PromotionError(
      "SIGNING_KEY_INVALID",
      `Invalid signing key: ${msg}`,
      "Provide a valid Ed25519 PKCS#8 PEM private key",
    );
  }

  const keyId = options.keyId?.trim() || computeKeyId(derivedPublicKeyPem);
  const signedAt = options.signedAt ?? new Date().toISOString();
  const digest = statementDigest(statement);
  const payload = signingPayload(digest);

  const rawSignature = sign(null, payload, privateKey);
  const signature = rawSignature.toString("base64");

  return {
    schemaVersion: PROMOTION_SCHEMA_VERSION,
    algorithm: "ed25519",
    keyId,
    signer: signerIdentity,
    signedAt,
    statementSha256: digest,
    signature,
    statement,
  };
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/**
 * Verify a {@link SignedPromotionRecord} against a trust policy.
 *
 * Returns a {@link PromotionVerificationResult} — a discriminated union so
 * callers can handle success and failure without try/catch.
 *
 * Checks performed (in order):
 * 1. Structural validity of the embedded statement.
 * 2. The signing key is in `policy.trustedSigners`.
 * 3. The cryptographic signature is valid.
 * 4. The statement digest matches what is recorded in the envelope.
 * 5. Business-rule validation (network direction, completeness, wasmHash match).
 */
export function verifyPromotionRecord(
  record: SignedPromotionRecord,
  policy: PromotionVerificationPolicy,
): PromotionVerificationResult {
  const requireCompleteSet = policy.requireCompleteContractSet ?? true;
  const requireSourceCommit = policy.requireSourceCommit ?? true;

  // ── 1. Structural check ────────────────────────────────────────────────────
  try {
    validatePromotionStatement(record.statement);
  } catch (err) {
    if (isPromotionError(err)) {
      return { ok: false, code: err.code, message: err.message, recoveryHint: err.recoveryHint };
    }
    return {
      ok: false,
      code: "INVALID_STATEMENT",
      message: `Statement validation failed: ${String(err)}`,
      recoveryHint: "Ensure the promotion statement conforms to the PromotionStatement schema",
    };
  }

  // ── 2. Trusted signer lookup ───────────────────────────────────────────────
  const trustedSigner = policy.trustedSigners.find((s) => s.keyId === record.keyId);
  if (!trustedSigner) {
    return {
      ok: false,
      code: "UNTRUSTED_SIGNER",
      message: `Signing key "${record.keyId}" is not in the trusted signers list`,
      recoveryHint: "Add the signer's public key to the trusted signers policy",
      details: { keyId: record.keyId },
    };
  }

  // ── 3. Recompute digest and compare ───────────────────────────────────────
  const expectedDigest = statementDigest(record.statement);
  if (record.statementSha256 !== expectedDigest) {
    return {
      ok: false,
      code: "SIGNATURE_INVALID",
      message: "Statement digest does not match the envelope — record may have been tampered",
      recoveryHint: "Re-sign the promotion record from the original unmodified statement",
      details: { expected: expectedDigest, got: record.statementSha256 },
    };
  }

  // ── 4. Cryptographic signature verification ────────────────────────────────
  try {
    const publicKey = createPublicKey(trustedSigner.publicKeyPem);
    const payload = signingPayload(record.statementSha256);
    const rawSignature = Buffer.from(record.signature, "base64");
    const isValid = verify(null, payload, publicKey, rawSignature);
    if (!isValid) {
      return {
        ok: false,
        code: "SIGNATURE_INVALID",
        message: "Ed25519 signature verification failed",
        recoveryHint: "Re-sign the promotion record with the correct private key",
      };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "SIGNING_KEY_INVALID",
      message: `Failed to verify signature: ${msg}`,
      recoveryHint: "Ensure the public key PEM in trustedSigners is a valid Ed25519 SPKI key",
    };
  }

  // ── 5. Business-rule validation ────────────────────────────────────────────
  if (requireCompleteSet || requireSourceCommit) {
    const bizResult = validatePromotionRecord(record.statement, { requireSourceCommit });
    if (!bizResult.valid) {
      // Map to the most specific error code.
      const firstError = bizResult.errors[0] ?? "Promotion record failed business-rule validation";
      let code: PromotionErrorCode = "INVALID_STATEMENT";
      if (firstError.includes("wasmHash mismatch")) code = "WASM_HASH_MISMATCH";
      else if (firstError.includes("missing from targetContracts")) code = "MISSING_CONTRACT";
      else if (firstError.includes("sourceCommit")) code = "STALE_BUILD";
      else if (firstError.includes("empty")) code = "INCOMPLETE_CONTRACT_SET";
      else if (firstError.includes("Network direction")) code = "WRONG_NETWORK_DIRECTION";
      return {
        ok: false,
        code,
        message: firstError,
        recoveryHint: "Fix all reported promotion record errors before re-signing",
        details: { allErrors: bizResult.errors },
      };
    }
  }

  // ── Success ────────────────────────────────────────────────────────────────
  return {
    ok: true,
    keyId: record.keyId,
    signer: record.signer,
    statementSha256: record.statementSha256,
    promotedContracts: Object.keys(record.statement.targetContracts),
  };
}
