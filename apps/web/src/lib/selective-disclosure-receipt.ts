import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from "node:crypto";

/**
 * Selective-disclosure donor receipts (issue #389).
 *
 * Allows a donor to prove a contribution or impact claim publicly without
 * publishing their wallet address, identity, or unrelated transaction history.
 *
 * The signed claim is deliberately minimal:
 * - it carries only an explicit allowlist of disclosed fields,
 * - `campaignScope` is an opaque per-campaign pseudonym derived with a server
 *   secret from (donor reference, campaign id), so the same donor's proofs in
 *   different campaigns cannot be correlated by external verifiers,
 * - `evidenceCommitment` is a SHA-256 commitment to the private receipt; the
 *   receipt itself never leaves the server,
 * - claims carry an `audience`, `issuedAt`, `expiresAt` and `consentId`.
 *
 * Verification requires only the signed claim, the issuer's public key, the
 * expected audience and a clock/revocation list. It never reads donor account
 * data, wallet addresses, private keys of the donor, or the private receipt.
 */

export const SELECTIVE_DISCLOSURE_SCHEMA_VERSION = 1 as const;
export const SELECTIVE_DISCLOSURE_ALGORITHM = "ed25519" as const;
export const SELECTIVE_DISCLOSURE_SIGNATURE_DOMAIN =
  "fundable-selective-disclosure-receipt-v1";

/** Default proof lifetime (7 days). */
export const DEFAULT_SELECTIVE_DISCLOSURE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Maximum accepted proof lifetime (30 days). */
export const MAX_SELECTIVE_DISCLOSURE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Fields a donor may explicitly choose to disclose. */
export const DISCLOSABLE_FIELDS = [
  "campaignId",
  "campaignTitle",
  "region",
  "plantedAt",
  "treeCount",
  "co2Tonnes",
  "contributionAmount",
  "contributionCurrency",
  "donorDisplayName",
] as const;

export type DisclosableField = (typeof DISCLOSABLE_FIELDS)[number];
export type DisclosedValue = string | number | boolean;
export type DisclosedFields = Partial<Record<DisclosableField, DisclosedValue>>;

/**
 * Field names that must never appear in a public claim, even if a caller asks
 * for them. Matching is case-insensitive and covers wallet/identity/history
 * handles that could link a donor to their account.
 */
const FORBIDDEN_FIELD_PATTERN =
  /wallet|address|email|phone|txhash|transactionhash|transaction|receiptid|receipthash|account|secret|privatekey|signature|nonce|nullifier|ipaddress|identity|userid|donorid/i;

const CLAIM_ID_PATTERN = /^clm_[a-z0-9]{8,32}$/i;
const SCOPE_PATTERN = /^scope_[0-9a-f]{32}$/;
const KEY_ID_PATTERN = /^sha256:[0-9a-f]{16}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_PATTERN = /^\d+(\.\d+)?$/;
const CURRENCY_PATTERN = /^[A-Za-z0-9]{2,12}$/;

const CLAIM_TOP_LEVEL_KEYS = new Set([
  "schemaVersion",
  "claimId",
  "issuer",
  "keyId",
  "algorithm",
  "audience",
  "issuedAt",
  "expiresAt",
  "consentId",
  "campaignScope",
  "evidenceCommitment",
  "disclosedFields",
  "disclosed",
  "signature",
]);

export type SelectiveDisclosureErrorCode =
  | "INVALID_INPUT"
  | "INVALID_ISSUER"
  | "INVALID_AUDIENCE"
  | "INVALID_DONOR_REF"
  | "INVALID_SCOPE_SECRET"
  | "INVALID_CONSENT"
  | "FORBIDDEN_DISCLOSED_FIELD"
  | "DISCLOSED_FIELD_NOT_ALLOWED"
  | "NO_DISCLOSED_FIELDS"
  | "INVALID_DISCLOSED_VALUE"
  | "INVALID_EVIDENCE"
  | "INVALID_TIME_WINDOW"
  | "INVALID_KEYS"
  | "INVALID_OPTIONS";

export class SelectiveDisclosureError extends Error {
  readonly code: SelectiveDisclosureErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: SelectiveDisclosureErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SelectiveDisclosureError";
    this.code = code;
    this.details = details;
  }
}

export function isSelectiveDisclosureError(
  error: unknown,
): error is SelectiveDisclosureError {
  return error instanceof SelectiveDisclosureError;
}

/* -------------------------------------------------------------------------- */
/* Canonicalization and crypto helpers                                         */
/* -------------------------------------------------------------------------- */

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, canonicalize(entry)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export function canonicalizeSelectiveDisclosureClaim(claim: unknown): string {
  if (claim === null || typeof claim !== "object" || Array.isArray(claim)) {
    throw new SelectiveDisclosureError("INVALID_INPUT", "Claim must be an object");
  }
  const withoutSignature: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(claim as Record<string, unknown>)) {
    if (key === "signature") continue;
    withoutSignature[key] = value;
  }
  return JSON.stringify(canonicalize(withoutSignature));
}

function buildSigningPayload(claimWithoutSignature: unknown): Buffer {
  return Buffer.from(
    `${SELECTIVE_DISCLOSURE_SIGNATURE_DOMAIN}\n${canonicalizeSelectiveDisclosureClaim(
      claimWithoutSignature,
    )}`,
    "utf8",
  );
}

/** Derive a stable public key id from an Ed25519 SPKI public key PEM. */
export function computeSelectiveDisclosureKeyId(publicKeyPem: string): string {
  try {
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("Expected an Ed25519 public key");
    }
    const der = key.export({ type: "spki", format: "der" });
    const fingerprint = createHash("sha256").update(der).digest("hex").slice(0, 16);
    return `sha256:${fingerprint}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid public key";
    throw new SelectiveDisclosureError(
      "INVALID_KEYS",
      `Invalid Ed25519 public key: ${message}`,
    );
  }
}

export interface SelectiveDisclosureKeyPair {
  privateKeyPem: string;
  publicKeyPem: string;
  keyId: string;
}

/** Generate an Ed25519 key pair for tests, local tooling or key provisioning. */
export function generateSelectiveDisclosureKeyPair(): SelectiveDisclosureKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  const publicKeyPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  return {
    privateKeyPem,
    publicKeyPem,
    keyId: computeSelectiveDisclosureKeyId(publicKeyPem),
  };
}

/* -------------------------------------------------------------------------- */
/* Evidence commitment and campaign scoping                                    */
/* -------------------------------------------------------------------------- */

/**
 * Commit to the private receipt/evidence object. The verifier can later check
 * that a revealed receipt matches this digest without storing the receipt in
 * the public claim.
 */
export function computeEvidenceCommitment(evidence: Record<string, unknown>): string {
  if (
    evidence === null ||
    typeof evidence !== "object" ||
    Array.isArray(evidence) ||
    Object.keys(evidence).length === 0
  ) {
    throw new SelectiveDisclosureError(
      "INVALID_EVIDENCE",
      "Evidence must be a non-empty object",
    );
  }
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(evidence)), "utf8")
    .digest("hex");
}

export interface DeriveCampaignScopeInput {
  donorRef: string;
  campaignId: string;
  /** Server-held secret; never included in the claim. */
  secret: string;
}

/**
 * Derive an opaque, unlinkable per-campaign pseudonym.
 *
 * - Same donor + same campaign + same secret -> same scope.
 * - Same donor + different campaign -> independent scopes (no shared handle).
 * - The secret is never published, so external verifiers cannot brute-force a
 *   wallet address from the scope.
 */
export function deriveCampaignScope(input: DeriveCampaignScopeInput): string {
  const donorRef = input?.donorRef?.trim();
  const campaignId = input?.campaignId?.trim();
  const secret = input?.secret;
  if (!donorRef) {
    throw new SelectiveDisclosureError(
      "INVALID_DONOR_REF",
      "A donor reference is required to derive a campaign scope",
    );
  }
  if (!campaignId) {
    throw new SelectiveDisclosureError("INVALID_INPUT", "campaignId is required");
  }
  if (typeof secret !== "string" || secret.length < 16) {
    throw new SelectiveDisclosureError(
      "INVALID_SCOPE_SECRET",
      "Scope secret must be at least 16 characters",
    );
  }
  const digest = createHmac("sha256", secret)
    .update(`${campaignId}\u0000${donorRef}`, "utf8")
    .digest("hex");
  return `scope_${digest.slice(0, 32)}`;
}

/* -------------------------------------------------------------------------- */
/* Claim creation                                                              */
/* -------------------------------------------------------------------------- */

export interface SelectiveDisclosureClaim {
  schemaVersion: typeof SELECTIVE_DISCLOSURE_SCHEMA_VERSION;
  claimId: string;
  issuer: string;
  keyId: string;
  algorithm: typeof SELECTIVE_DISCLOSURE_ALGORITHM;
  audience: string;
  issuedAt: string;
  expiresAt: string;
  consentId: string;
  /** Opaque per-campaign pseudonym; unlinkable across campaigns. */
  campaignScope: string;
  /** SHA-256 commitment to the private receipt; never the receipt itself. */
  evidenceCommitment: string;
  /** Explicit list of disclosed field names, sorted. */
  disclosedFields: string[];
  /** Minimal disclosed values only. */
  disclosed: Record<string, DisclosedValue>;
  /** Base64 Ed25519 signature over the domain-separated canonical claim. */
  signature: string;
}

export interface CreateSelectiveDisclosureClaimInput {
  /** Private donor reference (for example wallet or internal donor handle). Never published. */
  donorRef: string;
  campaignId: string;
  /** Private evidence/receipt to commit to. Never published. */
  evidence: Record<string, unknown>;
  issuer: string;
  audience: string;
  consentId: string;
  disclose: DisclosedFields;
  /** Server-held secret used to derive an unlinkable campaign scope. */
  scopeSecret: string;
  issuedAt?: string;
  expiresAt?: string;
  ttlMs?: number;
  claimId?: string;
  now?: number;
}

export interface SelectiveDisclosureSigner {
  privateKeyPem: string;
}

function validateStringField(
  value: unknown,
  field: DisclosableField,
  minLength: number,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new SelectiveDisclosureError(
      "INVALID_DISCLOSED_VALUE",
      `${field} must be a string`,
    );
  }
  const trimmed = value.trim();
  if (trimmed.length < minLength || trimmed.length > maxLength) {
    throw new SelectiveDisclosureError(
      "INVALID_DISCLOSED_VALUE",
      `${field} must be ${minLength}-${maxLength} characters`,
    );
  }
  return trimmed;
}

function isRealCalendarDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function normalizeDisclosedValue(
  field: DisclosableField,
  value: unknown,
): DisclosedValue {
  switch (field) {
    case "campaignId":
      return validateStringField(value, field, 1, 128);
    case "campaignTitle":
      return validateStringField(value, field, 1, 120);
    case "region":
      return validateStringField(value, field, 1, 120);
    case "donorDisplayName":
      return validateStringField(value, field, 1, 80);
    case "plantedAt": {
      const date = validateStringField(value, field, 10, 10);
      if (!isRealCalendarDate(date)) {
        throw new SelectiveDisclosureError(
          "INVALID_DISCLOSED_VALUE",
          "plantedAt must be a real calendar date in YYYY-MM-DD form",
        );
      }
      return date;
    }
    case "treeCount": {
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 0 ||
        value > 1_000_000_000
      ) {
        throw new SelectiveDisclosureError(
          "INVALID_DISCLOSED_VALUE",
          "treeCount must be a non-negative whole number",
        );
      }
      return value;
    }
    case "co2Tonnes": {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new SelectiveDisclosureError(
          "INVALID_DISCLOSED_VALUE",
          "co2Tonnes must be a non-negative number",
        );
      }
      return value;
    }
    case "contributionAmount": {
      if (typeof value === "number") {
        if (!Number.isFinite(value) || value < 0) {
          throw new SelectiveDisclosureError(
            "INVALID_DISCLOSED_VALUE",
            "contributionAmount must be a non-negative decimal",
          );
        }
        return String(value);
      }
      if (typeof value !== "string") {
        throw new SelectiveDisclosureError(
          "INVALID_DISCLOSED_VALUE",
          "contributionAmount must be a decimal string or number",
        );
      }
      const amount = value.trim();
      if (amount.length === 0 || amount.length > 40 || !DECIMAL_PATTERN.test(amount)) {
        throw new SelectiveDisclosureError(
          "INVALID_DISCLOSED_VALUE",
          "contributionAmount must be a non-negative decimal",
        );
      }
      return amount;
    }
    case "contributionCurrency": {
      const currency = validateStringField(value, field, 2, 12);
      if (!CURRENCY_PATTERN.test(currency)) {
        throw new SelectiveDisclosureError(
          "INVALID_DISCLOSED_VALUE",
          "contributionCurrency must be 2-12 alphanumeric characters",
        );
      }
      return currency.toUpperCase();
    }
  }
}

function normalizeDisclosedFields(disclose: unknown): {
  disclosed: Record<string, DisclosedValue>;
  disclosedFields: string[];
} {
  if (disclose === null || typeof disclose !== "object" || Array.isArray(disclose)) {
    throw new SelectiveDisclosureError(
      "INVALID_INPUT",
      "disclose must be an object of explicitly disclosed fields",
    );
  }
  const entries = Object.entries(disclose as Record<string, unknown>).filter(
    ([, value]) => value !== undefined,
  );
  if (entries.length === 0) {
    throw new SelectiveDisclosureError(
      "NO_DISCLOSED_FIELDS",
      "At least one explicitly disclosed field is required",
    );
  }

  const normalized: Record<string, DisclosedValue> = {};
  for (const [key] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!(DISCLOSABLE_FIELDS as readonly string[]).includes(key)) {
      if (FORBIDDEN_FIELD_PATTERN.test(key)) {
        throw new SelectiveDisclosureError(
          "FORBIDDEN_DISCLOSED_FIELD",
          `Field \"${key}\" must never be disclosed in a public claim`,
        );
      }
      throw new SelectiveDisclosureError(
        "DISCLOSED_FIELD_NOT_ALLOWED",
        `Field \"${key}\" is not an allowed disclosed field`,
        { allowedFields: [...DISCLOSABLE_FIELDS] },
      );
    }
    normalized[key] = normalizeDisclosedValue(
      key as DisclosableField,
      (disclose as Record<string, unknown>)[key],
    );
  }

  return {
    disclosed: normalized,
    disclosedFields: Object.keys(normalized).sort(),
  };
}

function parseIssuedAndExpiry(
  input: CreateSelectiveDisclosureClaimInput,
): { issuedAt: string; expiresAt: string } {
  const now = input.now ?? Date.now();
  const issuedAtRaw = input.issuedAt ?? new Date(now).toISOString();
  const issuedAtMs = Date.parse(issuedAtRaw);
  if (Number.isNaN(issuedAtMs)) {
    throw new SelectiveDisclosureError(
      "INVALID_TIME_WINDOW",
      "issuedAt must be a valid ISO-8601 timestamp",
    );
  }

  let expiresAtMs: number;
  if (input.expiresAt !== undefined) {
    expiresAtMs = Date.parse(input.expiresAt);
    if (Number.isNaN(expiresAtMs)) {
      throw new SelectiveDisclosureError(
        "INVALID_TIME_WINDOW",
        "expiresAt must be a valid ISO-8601 timestamp",
      );
    }
  } else {
    const ttlMs = input.ttlMs ?? DEFAULT_SELECTIVE_DISCLOSURE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new SelectiveDisclosureError(
        "INVALID_TIME_WINDOW",
        "ttlMs must be a positive number",
      );
    }
    expiresAtMs = issuedAtMs + ttlMs;
  }

  if (expiresAtMs <= issuedAtMs) {
    throw new SelectiveDisclosureError(
      "INVALID_TIME_WINDOW",
      "expiresAt must be after issuedAt",
    );
  }
  if (expiresAtMs - issuedAtMs > MAX_SELECTIVE_DISCLOSURE_TTL_MS) {
    throw new SelectiveDisclosureError(
      "INVALID_TIME_WINDOW",
      "Proof lifetime must not exceed 30 days",
    );
  }

  return {
    issuedAt: new Date(issuedAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/**
 * Create a signed, minimal selective-disclosure claim.
 *
 * Private inputs (`donorRef`, `evidence`, `scopeSecret`) are used only to
 * compute the opaque scope and evidence commitment; they are never included in
 * the returned claim.
 */
export function createSelectiveDisclosureClaim(
  input: CreateSelectiveDisclosureClaimInput,
  signer: SelectiveDisclosureSigner,
): SelectiveDisclosureClaim {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input)
  ) {
    throw new SelectiveDisclosureError("INVALID_INPUT", "Claim input must be an object");
  }

  const donorRef = typeof input.donorRef === "string" ? input.donorRef.trim() : "";
  if (!donorRef || donorRef.length > 256) {
    throw new SelectiveDisclosureError(
      "INVALID_DONOR_REF",
      "A donor reference of 1-256 characters is required",
    );
  }
  const campaignId =
    typeof input.campaignId === "string" ? input.campaignId.trim() : "";
  if (!campaignId || campaignId.length > 128) {
    throw new SelectiveDisclosureError(
      "INVALID_INPUT",
      "A campaignId of 1-128 characters is required",
    );
  }
  const issuer = typeof input.issuer === "string" ? input.issuer.trim() : "";
  if (!issuer || issuer.length > 120) {
    throw new SelectiveDisclosureError(
      "INVALID_ISSUER",
      "An issuer of 1-120 characters is required",
    );
  }
  const audience = typeof input.audience === "string" ? input.audience.trim() : "";
  if (!audience || audience.length > 256) {
    throw new SelectiveDisclosureError(
      "INVALID_AUDIENCE",
      "An audience of 1-256 characters is required",
    );
  }
  const consentId =
    typeof input.consentId === "string" ? input.consentId.trim() : "";
  if (!consentId || consentId.length > 128) {
    throw new SelectiveDisclosureError(
      "INVALID_CONSENT",
      "A consentId of 1-128 characters is required",
    );
  }

  const campaignScope = deriveCampaignScope({
    donorRef,
    campaignId,
    secret: input.scopeSecret,
  });
  const evidenceCommitment = computeEvidenceCommitment(input.evidence);
  const { disclosed, disclosedFields } = normalizeDisclosedFields(input.disclose);
  const { issuedAt, expiresAt } = parseIssuedAndExpiry(input);
  const claimId = input.claimId?.trim() || `clm_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  if (!CLAIM_ID_PATTERN.test(claimId)) {
    throw new SelectiveDisclosureError(
      "INVALID_INPUT",
      "claimId must match clm_<8-32 alphanumeric characters>",
    );
  }

  let privateKey;
  let publicKeyPem: string;
  try {
    privateKey = createPrivateKey(signer?.privateKeyPem ?? "");
    if (privateKey.asymmetricKeyType !== "ed25519") {
      throw new Error("Signing key must be Ed25519");
    }
    publicKeyPem = createPublicKey(privateKey)
      .export({ type: "spki", format: "pem" })
      .toString();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid private key";
    throw new SelectiveDisclosureError(
      "INVALID_KEYS",
      `Invalid issuer signing key: ${message}`,
    );
  }
  const keyId = computeSelectiveDisclosureKeyId(publicKeyPem);

  const unsignedClaim = {
    schemaVersion: SELECTIVE_DISCLOSURE_SCHEMA_VERSION,
    claimId,
    issuer,
    keyId,
    algorithm: SELECTIVE_DISCLOSURE_ALGORITHM,
    audience,
    issuedAt,
    expiresAt,
    consentId,
    campaignScope,
    evidenceCommitment,
    disclosedFields,
    disclosed,
  };

  const signature = sign(null, buildSigningPayload(unsignedClaim), privateKey).toString(
    "base64",
  );

  return {
    ...unsignedClaim,
    signature,
  };
}

/* -------------------------------------------------------------------------- */
/* Verification                                                                */
/* -------------------------------------------------------------------------- */

export type SelectiveDisclosureFailureCode =
  | "INVALID_CLAIM"
  | "FORBIDDEN_FIELD_LEAK"
  | "DISCLOSED_FIELD_NOT_ALLOWED"
  | "DISCLOSED_FIELD_MISMATCH"
  | "INVALID_DISCLOSED_VALUE"
  | "UNTRUSTED_ISSUER"
  | "ISSUER_REVOKED"
  | "INVALID_SIGNATURE"
  | "AUDIENCE_MISMATCH"
  | "NOT_YET_VALID"
  | "EXPIRED"
  | "REVOKED_CONSENT"
  | "CAMPAIGN_SCOPE_MISMATCH";

export type SelectiveDisclosureVerificationResult =
  | {
      verified: true;
      claimId: string;
      issuer: string;
      keyId: string;
      audience: string;
      consentId: string;
      campaignScope: string;
      evidenceCommitment: string;
      issuedAt: string;
      expiresAt: string;
      disclosedFields: string[];
      disclosed: Record<string, DisclosedValue>;
    }
  | {
      verified: false;
      code: SelectiveDisclosureFailureCode;
      reason: string;
    };

export interface TrustedSelectiveDisclosureIssuer {
  issuer: string;
  keyId?: string;
  publicKeyPem: string;
  revoked?: boolean;
}

export interface VerifySelectiveDisclosureOptions {
  trustedIssuers: readonly TrustedSelectiveDisclosureIssuer[];
  /** The verifier's own audience identifier. */
  expectedAudience: string;
  /** Injectable clock for deterministic tests. */
  now?: number | Date | string;
  /** Consent ids revoked by the donor. */
  revokedConsentIds?: readonly string[];
  /** Claim ids explicitly revoked (for example after disclosure withdrawal). */
  revokedClaimIds?: readonly string[];
  /** Optional scope binding for campaign-specific verification. */
  expectedCampaignScope?: string;
  /** Optional clock skew tolerance for not-yet-valid checks (default 0). */
  clockSkewMs?: number;
}

function fail(
  code: SelectiveDisclosureFailureCode,
  reason: string,
): SelectiveDisclosureVerificationResult {
  return { verified: false, code, reason };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateClaimShape(raw: unknown): {
  ok: true;
  claim: SelectiveDisclosureClaim;
} | { ok: false; result: SelectiveDisclosureVerificationResult } {
  if (!isPlainObject(raw)) {
    return { ok: false, result: fail("INVALID_CLAIM", "Claim must be an object") };
  }
  for (const key of Object.keys(raw)) {
    if (!CLAIM_TOP_LEVEL_KEYS.has(key)) {
      if (FORBIDDEN_FIELD_PATTERN.test(key)) {
        return {
          ok: false,
          result: fail("FORBIDDEN_FIELD_LEAK", `Forbidden field "${key}" is present in the claim`),
        };
      }
      return { ok: false, result: fail("INVALID_CLAIM", `Unexpected claim field "${key}"`) };
    }
  }

  if (raw.schemaVersion !== SELECTIVE_DISCLOSURE_SCHEMA_VERSION) {
    return { ok: false, result: fail("INVALID_CLAIM", "Unsupported claim schemaVersion") };
  }
  if (raw.algorithm !== SELECTIVE_DISCLOSURE_ALGORITHM) {
    return { ok: false, result: fail("INVALID_CLAIM", "Unsupported claim algorithm") };
  }

  const stringFields = [
    "claimId",
    "issuer",
    "keyId",
    "audience",
    "issuedAt",
    "expiresAt",
    "consentId",
    "campaignScope",
    "evidenceCommitment",
    "signature",
  ] as const;
  for (const field of stringFields) {
    if (typeof raw[field] !== "string" || raw[field].trim().length === 0) {
      return {
        ok: false,
        result: fail("INVALID_CLAIM", `Claim field "${field}" must be a non-empty string`),
      };
    }
  }

  if (!CLAIM_ID_PATTERN.test(raw.claimId as string)) {
    return { ok: false, result: fail("INVALID_CLAIM", "Malformed claimId") };
  }
  if (!KEY_ID_PATTERN.test(raw.keyId as string)) {
    return { ok: false, result: fail("INVALID_CLAIM", "Malformed keyId") };
  }
  if (!SCOPE_PATTERN.test(raw.campaignScope as string)) {
    return { ok: false, result: fail("INVALID_CLAIM", "Malformed campaignScope") };
  }
  if (!SHA256_HEX_PATTERN.test(raw.evidenceCommitment as string)) {
    return { ok: false, result: fail("INVALID_CLAIM", "Malformed evidenceCommitment") };
  }

  const issuedAtMs = Date.parse(raw.issuedAt as string);
  const expiresAtMs = Date.parse(raw.expiresAt as string);
  if (Number.isNaN(issuedAtMs) || Number.isNaN(expiresAtMs)) {
    return { ok: false, result: fail("INVALID_CLAIM", "Malformed issuedAt or expiresAt") };
  }
  if (expiresAtMs <= issuedAtMs) {
    return { ok: false, result: fail("INVALID_CLAIM", "expiresAt must be after issuedAt") };
  }
  if (expiresAtMs - issuedAtMs > MAX_SELECTIVE_DISCLOSURE_TTL_MS) {
    return { ok: false, result: fail("INVALID_CLAIM", "Proof lifetime exceeds the 30-day maximum") };
  }

  if (!Array.isArray(raw.disclosedFields) || raw.disclosedFields.length === 0) {
    return { ok: false, result: fail("INVALID_CLAIM", "disclosedFields must be a non-empty array") };
  }
  const disclosedFields: string[] = [];
  for (const field of raw.disclosedFields) {
    if (typeof field !== "string") {
      return { ok: false, result: fail("INVALID_CLAIM", "disclosedFields must contain strings") };
    }
    disclosedFields.push(field);
  }
  if (new Set(disclosedFields).size !== disclosedFields.length) {
    return { ok: false, result: fail("INVALID_CLAIM", "disclosedFields must not contain duplicates") };
  }

  if (!isPlainObject(raw.disclosed)) {
    return { ok: false, result: fail("INVALID_CLAIM", "disclosed must be an object") };
  }
  const disclosedKeys = Object.keys(raw.disclosed);
  for (const key of disclosedKeys) {
    if (!(DISCLOSABLE_FIELDS as readonly string[]).includes(key)) {
      if (FORBIDDEN_FIELD_PATTERN.test(key)) {
        return {
          ok: false,
          result: fail("FORBIDDEN_FIELD_LEAK", `Forbidden field "${key}" is present in the claim`),
        };
      }
      return {
        ok: false,
        result: fail("DISCLOSED_FIELD_NOT_ALLOWED", `Field "${key}" is not allowed in a public claim`),
      };
    }
  }

  const normalizedDisclosed: Record<string, DisclosedValue> = {};
  for (const key of disclosedKeys) {
    try {
      normalizedDisclosed[key] = normalizeDisclosedValue(
        key as DisclosableField,
        raw.disclosed[key],
      );
    } catch (error) {
      return {
        ok: false,
        result: fail(
          "INVALID_DISCLOSED_VALUE",
          error instanceof Error ? error.message : `Invalid value for "${key}"`,
        ),
      };
    }
    // Values are normalized; a non-canonical value (e.g. lowercase currency)
    // is rejected so the signed bytes always match the normalized claim.
    if (normalizedDisclosed[key] !== raw.disclosed[key]) {
      return {
        ok: false,
        result: fail("INVALID_DISCLOSED_VALUE", `Value for "${key}" is not canonical`),
      };
    }
  }

  const expectedFields = [...disclosedKeys].sort();
  if (
    disclosedFields.length !== expectedFields.length ||
    disclosedFields.some((field, index) => field !== expectedFields[index])
  ) {
    return {
      ok: false,
      result: fail(
        "DISCLOSED_FIELD_MISMATCH",
        "disclosedFields must exactly match the keys in disclosed",
      ),
    };
  }

  return {
    ok: true,
    claim: {
      schemaVersion: SELECTIVE_DISCLOSURE_SCHEMA_VERSION,
      claimId: raw.claimId as string,
      issuer: raw.issuer as string,
      keyId: raw.keyId as string,
      algorithm: SELECTIVE_DISCLOSURE_ALGORITHM,
      audience: raw.audience as string,
      issuedAt: raw.issuedAt as string,
      expiresAt: raw.expiresAt as string,
      consentId: raw.consentId as string,
      campaignScope: raw.campaignScope as string,
      evidenceCommitment: raw.evidenceCommitment as string,
      disclosedFields,
      disclosed: normalizedDisclosed,
      signature: raw.signature as string,
    },
  };
}

function normalizeNow(now: VerifySelectiveDisclosureOptions["now"]): number {
  if (now === undefined) return Date.now();
  if (typeof now === "number") return now;
  if (now instanceof Date) return now.getTime();
  const parsed = Date.parse(now);
  if (Number.isNaN(parsed)) {
    throw new SelectiveDisclosureError("INVALID_OPTIONS", "now must be a valid time");
  }
  return parsed;
}

/**
 * Verify a signed selective-disclosure claim using only public information:
 * the claim, the issuer's public key, the expected audience, the clock and
 * revocation lists. No donor account data is read.
 */
export function verifySelectiveDisclosureClaim(
  claim: unknown,
  options: VerifySelectiveDisclosureOptions,
): SelectiveDisclosureVerificationResult {
  if (
    !options ||
    typeof options !== "object" ||
    !Array.isArray(options.trustedIssuers) ||
    typeof options.expectedAudience !== "string" ||
    options.expectedAudience.trim().length === 0
  ) {
    throw new SelectiveDisclosureError(
      "INVALID_OPTIONS",
      "trustedIssuers and expectedAudience are required for verification",
    );
  }

  const shape = validateClaimShape(claim);
  if (!shape.ok) return shape.result;
  const normalizedClaim = shape.claim;

  const issuerEntry = options.trustedIssuers.find((entry) => {
    if (entry.issuer !== normalizedClaim.issuer) return false;
    if (entry.keyId !== undefined) return entry.keyId === normalizedClaim.keyId;
    try {
      return computeSelectiveDisclosureKeyId(entry.publicKeyPem) === normalizedClaim.keyId;
    } catch {
      return false;
    }
  });
  if (!issuerEntry) {
    return fail(
      "UNTRUSTED_ISSUER",
      `Issuer "${normalizedClaim.issuer}" / key "${normalizedClaim.keyId}" is not trusted`,
    );
  }
  if (issuerEntry.revoked) {
    return fail("ISSUER_REVOKED", `Issuer "${normalizedClaim.issuer}" key is revoked`);
  }

  let publicKey;
  try {
    publicKey = createPublicKey(issuerEntry.publicKeyPem);
    if (publicKey.asymmetricKeyType !== "ed25519") {
      throw new Error("Expected an Ed25519 public key");
    }
  } catch {
    return fail("UNTRUSTED_ISSUER", "Trusted issuer key is invalid");
  }

  const signatureBytes = Buffer.from(normalizedClaim.signature, "base64");
  const payload = buildSigningPayload(normalizedClaim);
  const signatureValid =
    signatureBytes.length === 64 &&
    verify(null, payload, publicKey, signatureBytes);
  if (!signatureValid) {
    return fail("INVALID_SIGNATURE", "Claim signature verification failed");
  }

  if (normalizedClaim.audience !== options.expectedAudience.trim()) {
    return fail(
      "AUDIENCE_MISMATCH",
      `Claim is bound to audience "${normalizedClaim.audience}", not "${options.expectedAudience}"`,
    );
  }

  const now = normalizeNow(options.now);
  const issuedAtMs = Date.parse(normalizedClaim.issuedAt);
  const expiresAtMs = Date.parse(normalizedClaim.expiresAt);
  const skew = Math.max(0, options.clockSkewMs ?? 0);
  if (now + skew < issuedAtMs) {
    return fail("NOT_YET_VALID", "Claim is not yet valid");
  }
  if (now >= expiresAtMs) {
    return fail("EXPIRED", `Claim expired at ${normalizedClaim.expiresAt}`);
  }

  if (
    options.revokedConsentIds?.includes(normalizedClaim.consentId) ||
    options.revokedClaimIds?.includes(normalizedClaim.claimId)
  ) {
    return fail("REVOKED_CONSENT", "Donor consent for this claim has been revoked");
  }

  if (
    options.expectedCampaignScope !== undefined &&
    normalizedClaim.campaignScope !== options.expectedCampaignScope
  ) {
    return fail(
      "CAMPAIGN_SCOPE_MISMATCH",
      "Claim campaign scope does not match the expected campaign",
    );
  }

  return {
    verified: true,
    claimId: normalizedClaim.claimId,
    issuer: normalizedClaim.issuer,
    keyId: normalizedClaim.keyId,
    audience: normalizedClaim.audience,
    consentId: normalizedClaim.consentId,
    campaignScope: normalizedClaim.campaignScope,
    evidenceCommitment: normalizedClaim.evidenceCommitment,
    issuedAt: normalizedClaim.issuedAt,
    expiresAt: normalizedClaim.expiresAt,
    disclosedFields: [...normalizedClaim.disclosedFields],
    disclosed: { ...normalizedClaim.disclosed },
  };
}

/* -------------------------------------------------------------------------- */
/* Cross-campaign correlation limits                                           */
/* -------------------------------------------------------------------------- */

export interface CrossCampaignCorrelationViolation {
  handle: "campaignScope" | "consentId" | "claimId";
  value: string;
  campaigns: string[];
}

export interface CrossCampaignCorrelationResult {
  isolated: boolean;
  violations: CrossCampaignCorrelationViolation[];
}

/**
 * Check that a set of claims does not share a stable correlation handle across
 * different campaigns. Claims are grouped by their disclosed `campaignId` when
 * present; otherwise the opaque `campaignScope` is used, so unlabelled claims
 * cannot be correlated to each other either.
 */
export function checkCrossCampaignCorrelation(
  claims: readonly SelectiveDisclosureClaim[],
): CrossCampaignCorrelationResult {
  const campaignsByScope = new Map<string, Set<string>>();
  const campaignsByConsent = new Map<string, Set<string>>();
  const claimIdCounts = new Map<string, number>();

  for (const claim of claims) {
    const disclosedCampaign = claim.disclosed?.campaignId;
    const campaignKey =
      typeof disclosedCampaign === "string" && disclosedCampaign.trim().length > 0
        ? disclosedCampaign.trim()
        : claim.campaignScope;

    const add = (map: Map<string, Set<string>>, handle: string, campaign: string) => {
      const existing = map.get(handle) ?? new Set<string>();
      existing.add(campaign);
      map.set(handle, existing);
    };
    add(campaignsByScope, claim.campaignScope, campaignKey);
    add(campaignsByConsent, claim.consentId, campaignKey);
    claimIdCounts.set(claim.claimId, (claimIdCounts.get(claim.claimId) ?? 0) + 1);
  }

  const violations: CrossCampaignCorrelationViolation[] = [];
  for (const [value, campaigns] of campaignsByScope) {
    if (campaigns.size > 1) {
      violations.push({
        handle: "campaignScope",
        value,
        campaigns: [...campaigns].sort(),
      });
    }
  }
  for (const [value, campaigns] of campaignsByConsent) {
    if (campaigns.size > 1) {
      violations.push({
        handle: "consentId",
        value,
        campaigns: [...campaigns].sort(),
      });
    }
  }
  for (const [value, count] of claimIdCounts) {
    if (count > 1) {
      violations.push({
        handle: "claimId",
        value,
        campaigns: [],
      });
    }
  }

  return { isolated: violations.length === 0, violations };
}
