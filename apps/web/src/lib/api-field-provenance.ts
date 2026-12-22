import { createHash } from "node:crypto";

/**
 * API field-level provenance metadata (issue #388).
 *
 * Financial and impact responses expose a companion `fieldProvenance` object
 * that tells API consumers whether each value is:
 *
 * - `user_entered`      — supplied directly by a user (for example a donation amount),
 * - `indexed`           — observed from an indexer or off-chain mirror,
 * - `contract_confirmed`— confirmed by an on-chain ledger transaction/contract,
 * - `derived`           — computed from other public fields (see `derivedFrom`).
 *
 * Metadata is stable and strictly public: it never contains internal record
 * identifiers, database row keys, wallet addresses or other private handles.
 * Validation rejects such identifiers so they cannot leak into responses,
 * caches, paginated pages or report exports.
 */

export const API_FIELD_PROVENANCE_SCHEMA_VERSION = 1 as const;

export const FIELD_PROVENANCE_SOURCES = [
  "user_entered",
  "indexed",
  "contract_confirmed",
  "derived",
] as const;

export type FieldProvenanceSource = (typeof FIELD_PROVENANCE_SOURCES)[number];

export interface FieldProvenanceEntry {
  source: FieldProvenanceSource;
  /** Public field paths a `derived` value is computed from. */
  derivedFrom?: readonly string[];
  /** ISO-8601 time the underlying source data was observed/confirmed. */
  asOf?: string;
}

export interface FieldProvenanceMetadata {
  schemaVersion: typeof API_FIELD_PROVENANCE_SCHEMA_VERSION;
  /** Stable public domain name, e.g. `donation_total`, `impact_figure`. */
  domain: string;
  fields: Record<string, FieldProvenanceEntry>;
}

export type FieldProvenanceErrorCode =
  | "INVALID_SCHEMA"
  | "INVALID_DOMAIN"
  | "INVALID_SOURCE"
  | "INVALID_FIELD_PATH"
  | "INTERNAL_IDENTIFIER"
  | "MISSING_DERIVED_FROM"
  | "UNEXPECTED_DERIVED_FROM"
  | "INVALID_AS_OF";

export class FieldProvenanceError extends Error {
  readonly code: FieldProvenanceErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: FieldProvenanceErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "FieldProvenanceError";
    this.code = code;
    this.details = details;
  }
}

export function isFieldProvenanceError(error: unknown): error is FieldProvenanceError {
  return error instanceof FieldProvenanceError;
}

const DOMAIN_PATTERN = /^[a-z][a-z0-9_]{1,48}$/;
const FIELD_SEGMENT_PATTERN = /^[a-z][a-zA-Z0-9]*(?:\[\])?$/;

const BANNED_SEGMENTS = new Set([
  "id",
  "internal",
  "internals",
  "database",
  "db",
  "table",
  "row",
  "record",
  "secret",
  "secrets",
  "private",
  "wallet",
  "address",
  "email",
  "phone",
  "token",
  "hash",
  "key",
  "tenant",
  "user",
  "account",
  "session",
  "credential",
  "credentials",
  "connection",
  "cursor",
]);

function stripArraySuffix(segment: string): string {
  return segment.endsWith("[]") ? segment.slice(0, -2) : segment;
}

function splitWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

function hasBannedIdentifier(segment: string): boolean {
  const clean = stripArraySuffix(segment);
  return splitWords(clean).some((word) => BANNED_SEGMENTS.has(word));
}

/** Validate that a field path is public and free of internal identifiers. */
export function assertPublicFieldPath(path: unknown): string {
  if (typeof path !== "string" || path.trim().length === 0) {
    throw new FieldProvenanceError("INVALID_FIELD_PATH", "Provenance field path must be a non-empty string");
  }
  const normalized = path.trim();
  if (normalized.length > 120 || /\s/.test(normalized)) {
    throw new FieldProvenanceError(
      "INVALID_FIELD_PATH",
      `Invalid provenance field path: "${normalized}"`,
    );
  }
  const segments = normalized.split(".");
  for (const segment of segments) {
    if (!FIELD_SEGMENT_PATTERN.test(segment)) {
      throw new FieldProvenanceError(
        "INVALID_FIELD_PATH",
        `Invalid provenance field path segment: "${segment}"`,
      );
    }
    if (hasBannedIdentifier(segment)) {
      throw new FieldProvenanceError(
        "INTERNAL_IDENTIFIER",
        `Provenance field path must not embed internal identifiers: "${normalized}"`,
      );
    }
  }
  return normalized;
}

function assertPublicDomain(domain: unknown): string {
  if (typeof domain !== "string" || !DOMAIN_PATTERN.test(domain)) {
    throw new FieldProvenanceError(
      "INVALID_DOMAIN",
      "Provenance domain must be a stable lowercase public name",
    );
  }
  if (hasBannedIdentifier(domain)) {
    throw new FieldProvenanceError(
      "INTERNAL_IDENTIFIER",
      `Provenance domain must not embed internal identifiers: "${domain}"`,
    );
  }
  return domain;
}

function assertAsOf(value: unknown): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new FieldProvenanceError("INVALID_AS_OF", `Invalid asOf timestamp: "${String(value)}"`);
  }
  return value;
}

function normalizeEntry(field: string, raw: unknown): FieldProvenanceEntry {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FieldProvenanceError(
      "INVALID_SCHEMA",
      `Provenance entry for "${field}" must be an object`,
    );
  }
  const record = raw as Record<string, unknown>;
  const allowedKeys = new Set(["source", "derivedFrom", "asOf"]);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new FieldProvenanceError(
        "INTERNAL_IDENTIFIER",
        `Unexpected provenance entry key "${key}" for field "${field}"`,
      );
    }
  }

  const source = record.source;
  if (typeof source !== "string" || !(FIELD_PROVENANCE_SOURCES as readonly string[]).includes(source)) {
    throw new FieldProvenanceError(
      "INVALID_SOURCE",
      `Invalid provenance source for "${field}": "${String(source)}"`,
      { field, source },
    );
  }

  const normalized: { source: FieldProvenanceSource; derivedFrom?: string[]; asOf?: string } = {
    source: source as FieldProvenanceSource,
  };

  if (source === "derived") {
    if (!Array.isArray(record.derivedFrom) || record.derivedFrom.length === 0) {
      throw new FieldProvenanceError(
        "MISSING_DERIVED_FROM",
        `Derived field "${field}" must list at least one public source field in derivedFrom`,
      );
    }
    const derivedFrom = Array.from(
      new Set(record.derivedFrom.map((entry) => assertPublicFieldPath(entry))),
    ).sort();
    normalized.derivedFrom = derivedFrom;
  } else if (record.derivedFrom !== undefined) {
    throw new FieldProvenanceError(
      "UNEXPECTED_DERIVED_FROM",
      `Non-derived field "${field}" must not specify derivedFrom`,
    );
  }

  if (record.asOf !== undefined) {
    normalized.asOf = assertAsOf(record.asOf);
  }

  return normalized;
}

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

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/**
 * Validate and normalize provenance metadata. Field keys and derivedFrom lists
 * are sorted so equal metadata always serializes identically.
 */
export function normalizeFieldProvenance(input: unknown): FieldProvenanceMetadata {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new FieldProvenanceError("INVALID_SCHEMA", "Provenance metadata must be an object");
  }
  const record = input as Record<string, unknown>;
  const allowedTopLevel = new Set(["schemaVersion", "domain", "fields"]);
  for (const key of Object.keys(record)) {
    if (!allowedTopLevel.has(key)) {
      throw new FieldProvenanceError(
        "INTERNAL_IDENTIFIER",
        `Unexpected provenance metadata key "${key}"`,
      );
    }
  }
  if (record.schemaVersion !== API_FIELD_PROVENANCE_SCHEMA_VERSION) {
    throw new FieldProvenanceError(
      "INVALID_SCHEMA",
      `Unsupported field provenance schemaVersion: ${String(record.schemaVersion)}`,
    );
  }
  const domain = assertPublicDomain(record.domain);
  if (
    record.fields === null ||
    typeof record.fields !== "object" ||
    Array.isArray(record.fields)
  ) {
    throw new FieldProvenanceError("INVALID_SCHEMA", "Provenance fields must be an object map");
  }

  const rawFields = record.fields as Record<string, unknown>;
  const normalizedFields: Record<string, FieldProvenanceEntry> = {};
  for (const key of Object.keys(rawFields).sort()) {
    const field = assertPublicFieldPath(key);
    normalizedFields[field] = normalizeEntry(field, rawFields[key]);
  }

  return {
    schemaVersion: API_FIELD_PROVENANCE_SCHEMA_VERSION,
    domain,
    fields: normalizedFields,
  };
}

export function isFieldProvenanceMetadata(value: unknown): value is FieldProvenanceMetadata {
  try {
    normalizeFieldProvenance(value);
    return true;
  } catch {
    return false;
  }
}

export interface FieldProvenanceRule {
  source: FieldProvenanceSource;
  derivedFrom?: readonly string[];
  asOf?: string;
}

/** Build validated, deterministically ordered provenance metadata. */
export function buildFieldProvenance(
  domain: string,
  rules: Record<string, FieldProvenanceRule>,
  options: { asOf?: string } = {},
): FieldProvenanceMetadata {
  const fields: Record<string, FieldProvenanceEntry> = {};
  for (const [field, rule] of Object.entries(rules)) {
    const entry: FieldProvenanceEntry = { source: rule.source };
    if (rule.derivedFrom !== undefined) entry.derivedFrom = rule.derivedFrom;
    if (rule.asOf !== undefined) entry.asOf = rule.asOf;
    else if (options.asOf !== undefined) entry.asOf = options.asOf;
    fields[field] = entry;
  }
  return normalizeFieldProvenance({
    schemaVersion: API_FIELD_PROVENANCE_SCHEMA_VERSION,
    domain,
    fields,
  });
}

/* -------------------------------------------------------------------------- */
/* Stable domain definitions                                                   */
/* -------------------------------------------------------------------------- */

export const DONATION_TOTAL_PROVENANCE_RULES: Record<string, FieldProvenanceRule> = {
  "donation.amount": { source: "user_entered" },
  "donation.confirmedAmount": { source: "contract_confirmed" },
  "donation.count": { source: "indexed" },
  "donation.latestAt": { source: "indexed" },
  "donation.pendingAmount": { source: "indexed" },
  "donation.totalAmount": {
    source: "derived",
    derivedFrom: ["donation.confirmedAmount", "donation.pendingAmount"],
  },
};

export const IMPACT_FIGURE_PROVENANCE_RULES: Record<string, FieldProvenanceRule> = {
  "impact.areaHectares": { source: "user_entered" },
  "impact.co2Tonnes": {
    source: "derived",
    derivedFrom: ["impact.species", "impact.treeCount"],
  },
  "impact.fundingRaisedAmount": { source: "contract_confirmed" },
  "impact.species": { source: "user_entered" },
  "impact.sponsorCount": { source: "indexed" },
  "impact.treeCount": { source: "indexed" },
};

export const SETTLEMENT_STATUS_PROVENANCE_RULES: Record<string, FieldProvenanceRule> = {
  "settlement.amount": { source: "contract_confirmed" },
  "settlement.currency": { source: "user_entered" },
  "settlement.ledgerState": { source: "contract_confirmed" },
  "settlement.providerStatus": { source: "indexed" },
  "settlement.status": {
    source: "derived",
    derivedFrom: ["settlement.ledgerState", "settlement.providerStatus"],
  },
  "settlement.updatedAt": { source: "indexed" },
};

export function buildDonationTotalProvenance(
  options: { asOf?: string } = {},
): FieldProvenanceMetadata {
  return buildFieldProvenance("donation_total", DONATION_TOTAL_PROVENANCE_RULES, options);
}

export function buildImpactFigureProvenance(
  options: { asOf?: string } = {},
): FieldProvenanceMetadata {
  return buildFieldProvenance("impact_figure", IMPACT_FIGURE_PROVENANCE_RULES, options);
}

export function buildSettlementStatusProvenance(
  options: { asOf?: string } = {},
): FieldProvenanceMetadata {
  return buildFieldProvenance("settlement_status", SETTLEMENT_STATUS_PROVENANCE_RULES, options);
}

export const DONATION_TOTAL_FIELD_PROVENANCE = buildDonationTotalProvenance();
export const IMPACT_FIGURE_FIELD_PROVENANCE = buildImpactFigureProvenance();
export const SETTLEMENT_STATUS_FIELD_PROVENANCE = buildSettlementStatusProvenance();

/** Public JSON Schema describing the metadata shape (schemaVersion 1). */
export const FIELD_PROVENANCE_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://fundable.network/schemas/field-provenance-v1.schema.json",
  title: "API Field Provenance Metadata",
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "domain", "fields"],
  properties: {
    schemaVersion: { const: 1 },
    domain: { type: "string", pattern: "^[a-z][a-z0-9_]{1,48}$" },
    fields: {
      type: "object",
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["source"],
        properties: {
          source: { enum: [...FIELD_PROVENANCE_SOURCES] },
          derivedFrom: {
            type: "array",
            minItems: 1,
            uniqueItems: true,
            items: { type: "string" },
          },
          asOf: { type: "string", format: "date-time" },
        },
        allOf: [
          {
            if: { properties: { source: { const: "derived" } } },
            then: { required: ["derivedFrom"] },
            else: { not: { required: ["derivedFrom"] } },
          },
        ],
      },
    },
  },
} as const;

/* -------------------------------------------------------------------------- */
/* Response helpers                                                            */
/* -------------------------------------------------------------------------- */

export interface WithFieldProvenance {
  fieldProvenance: FieldProvenanceMetadata;
}

/**
 * Return a shallow copy of an API response body with validated, normalized
 * `fieldProvenance` metadata attached. Replaces any stale provenance already
 * present on the body.
 */
export function withFieldProvenance<T extends object>(
  body: T,
  metadata: FieldProvenanceMetadata,
): T & WithFieldProvenance {
  return {
    ...body,
    fieldProvenance: normalizeFieldProvenance(metadata),
  };
}

/* -------------------------------------------------------------------------- */
/* Cache path                                                                  */
/* -------------------------------------------------------------------------- */

/** Deterministic SHA-256 fingerprint of normalized provenance metadata. */
export function fieldProvenanceFingerprint(metadata: FieldProvenanceMetadata): string {
  const normalized = normalizeFieldProvenance(metadata);
  return createHash("sha256").update(canonicalJson(normalized), "utf8").digest("hex");
}

/**
 * Build a cache key that includes the provenance fingerprint, so a cached
 * response produced under different provenance rules or observation times is
 * never served under the wrong metadata.
 */
export function fieldProvenanceCacheKey(
  baseKey: string,
  metadata: FieldProvenanceMetadata,
): string {
  if (typeof baseKey !== "string" || baseKey.trim().length === 0) {
    throw new FieldProvenanceError("INVALID_SCHEMA", "Cache base key must be a non-empty string");
  }
  return `${baseKey.trim()}:pv:${fieldProvenanceFingerprint(metadata).slice(0, 16)}`;
}

/** True when a cached body already carries the expected normalized provenance. */
export function isCachedProvenanceFresh(
  cachedBody: Record<string, unknown>,
  metadata: FieldProvenanceMetadata,
): boolean {
  const existing = cachedBody.fieldProvenance;
  if (!isFieldProvenanceMetadata(existing)) return false;
  return (
    fieldProvenanceFingerprint(existing) === fieldProvenanceFingerprint(metadata)
  );
}

/**
 * Stamp fresh provenance metadata onto a cached response body (read or write).
 * The returned object is a copy; the cached body is not mutated.
 */
export function stampCachedResponse<T extends object>(
  cachedBody: T,
  metadata: FieldProvenanceMetadata,
): T & WithFieldProvenance {
  return withFieldProvenance(cachedBody, metadata);
}

/* -------------------------------------------------------------------------- */
/* Pagination path                                                             */
/* -------------------------------------------------------------------------- */

/** Prefix item-level field paths with `items[].` for paginated responses. */
export function buildPaginatedFieldProvenance(
  metadata: FieldProvenanceMetadata,
): FieldProvenanceMetadata {
  const normalized = normalizeFieldProvenance(metadata);
  const fields: Record<string, FieldProvenanceEntry> = {};

  const prefix = (path: string): string =>
    path.startsWith("items[].") ? path : `items[].${path}`;

  for (const [field, entry] of Object.entries(normalized.fields)) {
    const next: FieldProvenanceEntry = { source: entry.source };
    if (entry.derivedFrom) {
      next.derivedFrom = entry.derivedFrom.map(prefix);
    }
    if (entry.asOf) next.asOf = entry.asOf;
    fields[prefix(field)] = next;
  }

  return normalizeFieldProvenance({
    schemaVersion: API_FIELD_PROVENANCE_SCHEMA_VERSION,
    domain: normalized.domain,
    fields,
  });
}

/**
 * Attach page-stable provenance metadata to a paginated response. Every page
 * carries the same metadata regardless of page number, size or cursor, so
 * consumers can rely on identical provenance across pages.
 */
export function withPaginatedFieldProvenance<
  T extends object & { items: readonly unknown[] },
>(
  page: T,
  itemMetadata: FieldProvenanceMetadata,
): T & WithFieldProvenance {
  return {
    ...page,
    fieldProvenance: buildPaginatedFieldProvenance(itemMetadata),
  };
}

/* -------------------------------------------------------------------------- */
/* Report export path                                                          */
/* -------------------------------------------------------------------------- */

export interface FieldProvenanceExportRow {
  field: string;
  source: FieldProvenanceSource;
  derivedFrom: string[];
  asOf: string | null;
}

/** Deterministically sorted provenance rows for report/JSON exports. */
export function fieldProvenanceExportRows(
  metadata: FieldProvenanceMetadata,
): FieldProvenanceExportRow[] {
  const normalized = normalizeFieldProvenance(metadata);
  return Object.entries(normalized.fields).map(([field, entry]) => ({
    field,
    source: entry.source,
    derivedFrom: entry.derivedFrom ? [...entry.derivedFrom] : [],
    asOf: entry.asOf ?? null,
  }));
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** CSV representation of provenance rows (header included, LF line endings). */
export function fieldProvenanceToCsv(metadata: FieldProvenanceMetadata): string {
  const rows = fieldProvenanceExportRows(metadata);
  const lines = ["field,source,derived_from,as_of"];
  for (const row of rows) {
    lines.push(
      [
        csvEscape(row.field),
        csvEscape(row.source),
        csvEscape(row.derivedFrom.join("|")),
        csvEscape(row.asOf ?? ""),
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

export interface FieldProvenanceExportManifest {
  schemaVersion: typeof API_FIELD_PROVENANCE_SCHEMA_VERSION;
  domain: string;
  exportedAt: string | null;
  fields: FieldProvenanceExportRow[];
}

/**
 * Build the manifest included alongside JSON/CSV report exports so exported
 * figures keep their provenance. Contains only public field names/sources and
 * never internal identifiers.
 */
export function buildFieldProvenanceExportManifest(
  metadata: FieldProvenanceMetadata,
  options: { exportedAt?: string } = {},
): FieldProvenanceExportManifest {
  const normalized = normalizeFieldProvenance(metadata);
  const exportedAt =
    options.exportedAt === undefined ? null : assertAsOf(options.exportedAt);
  return {
    schemaVersion: API_FIELD_PROVENANCE_SCHEMA_VERSION,
    domain: normalized.domain,
    exportedAt,
    fields: fieldProvenanceExportRows(normalized),
  };
}
