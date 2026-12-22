import { type KeyValueStorage, readJSON, writeJSON } from "./storage";

export const FIELD_WORK_DELETION_CONFLICT = "deleted";
export const FIELD_WORK_PERMISSION_CONFLICT = "permissions";
export const DEFAULT_MAX_SEEN_FIELD_WORK_KEYS = 100;

export type FieldWorkChoice = "local" | "remote";

export type FieldWorkSyncOutcomeType =
  | "applied"
  | "conflict"
  | "deleted"
  | "permission-denied"
  | "duplicate"
  | "skipped";

export interface FieldWorkRecord<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  id: string;
  revision: number;
  baseVersion: number;
  updatedAt: number;
  updatedBy: string;
  deleted?: boolean;
  fields: T;
}

export interface FieldConflict {
  field: string;
  localValue: unknown;
  remoteValue: unknown;
  localUpdatedAt?: number;
  remoteUpdatedAt?: number;
}

export interface FieldWorkConflictPreview<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  recordId: string;
  idempotencyKey: string;
  conflicts: FieldConflict[];
  localRecord: FieldWorkRecord<T>;
  remoteRecord: FieldWorkRecord<T> | null;
  requiresReview: boolean;
}

export interface FieldWorkPermissionChange {
  status?: number;
  from?: readonly string[];
  to?: readonly string[];
  at?: number;
  reason?: string;
}

export interface FieldWorkConflictPreviewOptions<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  base?: FieldWorkRecord<T> | T | null;
  localUpdatedAt?: Readonly<Record<string, number>>;
  remoteUpdatedAt?: Readonly<Record<string, number>>;
  permissionChange?: boolean | FieldWorkPermissionChange;
  now?: number;
}

export interface FieldWorkResolutionOptions {
  updatedAt?: number;
  updatedBy?: string;
  base?: Record<string, unknown> | null;
}

export interface FieldWorkSyncOutcomeBase<
  TType extends FieldWorkSyncOutcomeType = FieldWorkSyncOutcomeType,
> {
  type: TType;
  status: TType;
  readonly outcome: TType;
  recordId: string;
  idempotencyKey: string;
}

export type FieldWorkAppliedOutcome<
  T extends Record<string, unknown> = Record<string, unknown>,
> = FieldWorkSyncOutcomeBase<"applied"> & {
  record: FieldWorkRecord<T>;
};

export type FieldWorkConflictOutcome<
  T extends Record<string, unknown> = Record<string, unknown>,
> = FieldWorkSyncOutcomeBase<"conflict"> & {
  preview: FieldWorkConflictPreview<T>;
};

export type FieldWorkDeletedOutcome<
  T extends Record<string, unknown> = Record<string, unknown>,
> = FieldWorkSyncOutcomeBase<"deleted"> & {
  record?: FieldWorkRecord<T>;
};

export type FieldWorkPermissionDeniedOutcome<
  T extends Record<string, unknown> = Record<string, unknown>,
> = FieldWorkSyncOutcomeBase<"permission-denied"> & {
  httpStatus?: number;
  message?: string;
  record?: FieldWorkRecord<T>;
};

export type FieldWorkDuplicateOutcome<
  T extends Record<string, unknown> = Record<string, unknown>,
> = FieldWorkSyncOutcomeBase<"duplicate"> & {
  record?: FieldWorkRecord<T>;
};

export type FieldWorkSkippedOutcome<
  T extends Record<string, unknown> = Record<string, unknown>,
> = FieldWorkSyncOutcomeBase<"skipped"> & {
  reason?: string;
  record?: FieldWorkRecord<T>;
};

export type FieldWorkSyncOutcome<
  T extends Record<string, unknown> = Record<string, unknown>,
> =
  | FieldWorkAppliedOutcome<T>
  | FieldWorkConflictOutcome<T>
  | FieldWorkDeletedOutcome<T>
  | FieldWorkPermissionDeniedOutcome<T>
  | FieldWorkDuplicateOutcome<T>
  | FieldWorkSkippedOutcome<T>;

export interface FieldWorkSyncSummary {
  attempted: number;
  total: number;
  applied: number;
  conflicts: number;
  deleted: number;
  permissionDenied: number;
  duplicates: number;
  skipped: number;
  requiresReview: boolean;
}

type CanonicalValue =
  | ["u"]
  | ["n"]
  | ["b", boolean]
  | ["d", string]
  | ["s", string]
  | ["a", CanonicalValue[]]
  | ["o", Array<[string, CanonicalValue]>];

function canonicalValue(value: unknown): CanonicalValue {
  if (value === undefined) return ["u"];
  if (value === null) return ["n"];
  if (typeof value === "boolean") return ["b", value];
  if (typeof value === "number") {
    if (Number.isFinite(value)) return ["d", String(value)];
    return ["d", value > 0 ? "Infinity" : value < 0 ? "-Infinity" : "NaN"];
  }
  if (typeof value === "bigint") return ["d", `bigint:${value.toString()}`];
  if (typeof value === "string") return ["s", value];
  if (Array.isArray(value)) {
    return ["a", value.map((item) => canonicalValue(item))];
  }
  if (typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key): [string, CanonicalValue] => [
          key,
          canonicalValue((value as Record<string, unknown>)[key]),
        ],
      );
    return ["o", entries];
  }
  return ["s", `unsupported:${String(value)}`];
}

function canonicalJSON(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function areFieldWorkValuesEqual(left: unknown, right: unknown): boolean {
  return canonicalJSON(left) === canonicalJSON(right);
}

export function computeFieldWorkFieldDigest(
  fields: Record<string, unknown>,
): string {
  const canonical = canonicalJSON(fields);
  return `${fnv1a32(canonical, 0x811c9dc5)}${fnv1a32(canonical, 0x9e3779b9)}`;
}

export function computeFieldWorkIdempotencyKey<
  T extends Record<string, unknown> = Record<string, unknown>,
>(record: FieldWorkRecord<T>): string {
  const digest = computeFieldWorkFieldDigest(record.fields);
  const material = `${record.id.length}:${record.id}|${record.revision}|${record.updatedBy.length}:${record.updatedBy}|${digest}`;
  return `fw1.${fnv1a32(material, 0x811c9dc5)}${fnv1a32(material, 0x85ebca6b)}`;
}

function isFieldWorkRecord<T extends Record<string, unknown>>(
  value: FieldWorkRecord<T> | T,
): value is FieldWorkRecord<T> {
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.revision === "number" &&
    typeof candidate.fields === "object" &&
    candidate.fields !== null
  );
}

function baseFieldsOf<T extends Record<string, unknown>>(
  base: FieldWorkRecord<T> | T | null | undefined,
): T | null {
  if (base === null || base === undefined) return null;
  if (isFieldWorkRecord(base)) return base.fields;
  return base as T;
}

function sortedKeys(
  ...sources: Array<Record<string, unknown> | null | undefined>
): string[] {
  const keys = new Set<string>();
  for (const source of sources) {
    if (!source) continue;
    for (const key of Object.keys(source)) keys.add(key);
  }
  return [...keys].sort();
}

function changedFieldNames(
  base: Record<string, unknown> | null,
  next: Record<string, unknown>,
): string[] {
  if (base === null) return sortedKeys(next);
  return sortedKeys(base, next).filter(
    (key) => !areFieldWorkValuesEqual(base[key], next[key]),
  );
}

function normalizePermissionChange(
  change: boolean | FieldWorkPermissionChange | undefined,
): FieldWorkPermissionChange | null {
  if (!change) return null;
  if (change === true) return { status: 403 };
  return change;
}

export function buildFieldWorkConflictPreview<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  local: FieldWorkRecord<T>,
  remote: FieldWorkRecord<T> | null,
  options: FieldWorkConflictPreviewOptions<T> = {},
): FieldWorkConflictPreview<T> {
  const permissionChange = normalizePermissionChange(options.permissionChange);
  const conflicts: FieldConflict[] = [];
  const remoteFields =
    remote && !remote.deleted ? (remote.fields as Record<string, unknown>) : null;
  const localFields = local.fields as Record<string, unknown>;
  const hasExplicitBase = options.base !== undefined && options.base !== null;
  const base = hasExplicitBase ? baseFieldsOf(options.base) : null;
  const baseUnknown =
    !hasExplicitBase &&
    remote !== null &&
    remote.revision > local.baseVersion &&
    remoteFields !== null;

  if (remote === null || remote.deleted === true) {
    conflicts.push({
      field: FIELD_WORK_DELETION_CONFLICT,
      localValue: local.deleted === true,
      remoteValue: true,
      localUpdatedAt: local.updatedAt,
      remoteUpdatedAt: remote?.updatedAt ?? options.now ?? local.updatedAt,
    });
  } else if (remoteFields !== null) {
    const localChanged = changedFieldNames(base, localFields);
    const remoteChanged = changedFieldNames(base, remoteFields);
    const conflictingFields = baseUnknown
      ? sortedKeys(localFields, remoteFields).filter(
          (field) =>
            !areFieldWorkValuesEqual(localFields[field], remoteFields[field]),
        )
      : localChanged.filter((field) => remoteChanged.includes(field));

    for (const field of conflictingFields) {
      conflicts.push({
        field,
        localValue: localFields[field],
        remoteValue: remoteFields[field],
        localUpdatedAt: options.localUpdatedAt?.[field] ?? local.updatedAt,
        remoteUpdatedAt: options.remoteUpdatedAt?.[field] ?? remote.updatedAt,
      });
    }
  }

  if (permissionChange) {
    conflicts.push({
      field: FIELD_WORK_PERMISSION_CONFLICT,
      localValue: permissionChange.from ?? [],
      remoteValue: permissionChange.to ?? [],
      localUpdatedAt: local.updatedAt,
      remoteUpdatedAt:
        permissionChange.at ?? options.now ?? remote?.updatedAt ?? local.updatedAt,
    });
  }

  return {
    recordId: local.id,
    idempotencyKey: computeFieldWorkIdempotencyKey(local),
    conflicts,
    localRecord: local,
    remoteRecord: remote,
    requiresReview: conflicts.length > 0,
  };
}

function mergeResolvedFields<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  preview: FieldWorkConflictPreview<T>,
  choices: Record<string, FieldWorkChoice>,
  optionBase: Record<string, unknown> | null,
): T {
  const local = preview.localRecord.fields as Record<string, unknown>;
  const remote = preview.remoteRecord?.deleted
    ? null
    : ((preview.remoteRecord?.fields as Record<string, unknown> | undefined) ??
      null);
  const base = optionBase ?? null;
  const merged: Record<string, unknown> = { ...(remote ?? local) };
  const conflicts = new Map(
    preview.conflicts
      .filter(
        (conflict) =>
          conflict.field !== FIELD_WORK_DELETION_CONFLICT &&
          conflict.field !== FIELD_WORK_PERMISSION_CONFLICT,
      )
      .map((conflict): [string, FieldConflict] => [conflict.field, conflict]),
  );

  for (const field of sortedKeys(base, local, remote)) {
    const conflict = conflicts.get(field);
    if (conflict) {
      merged[field] =
        choices[field] === "remote" ? conflict.remoteValue : conflict.localValue;
      continue;
    }
    const localChanged =
      base === null ? field in local : !areFieldWorkValuesEqual(base[field], local[field]);
    const remoteChanged =
      remote === null
        ? false
        : base === null
          ? field in remote
          : !areFieldWorkValuesEqual(base[field], remote[field]);
    if (localChanged && !remoteChanged) merged[field] = local[field];
  }

  return merged as T;
}

export function applyFieldWorkResolution<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  preview: FieldWorkConflictPreview<T>,
  choices: Record<string, FieldWorkChoice>,
  options: FieldWorkResolutionOptions = {},
): FieldWorkRecord<T> {
  const missing = preview.conflicts
    .filter(
      (conflict) =>
        choices[conflict.field] !== "local" &&
        choices[conflict.field] !== "remote",
    )
    .map((conflict) => conflict.field);
  if (preview.requiresReview && missing.length > 0) {
    throw new Error(
      `Field work ${preview.recordId} requires review for: ${missing.join(", ")}`,
    );
  }

  const local = preview.localRecord;
  const remote = preview.remoteRecord;
  const revision = Math.max(local.revision, remote?.revision ?? local.revision) + 1;
  const baseVersion = Math.max(
    local.baseVersion,
    remote?.revision ?? local.baseVersion,
  );
  const deletionConflict = preview.conflicts.find(
    (conflict) => conflict.field === FIELD_WORK_DELETION_CONFLICT,
  );
  const deleted = deletionConflict
    ? choices[FIELD_WORK_DELETION_CONFLICT] === "remote"
    : (remote?.deleted ?? local.deleted ?? false);
  const fields = mergeResolvedFields(preview, choices, options.base ?? null);

  return {
    id: local.id,
    revision,
    baseVersion,
    updatedAt:
      options.updatedAt ?? Math.max(local.updatedAt, remote?.updatedAt ?? local.updatedAt),
    updatedBy: options.updatedBy ?? local.updatedBy,
    ...(deleted ? { deleted: true } : {}),
    fields,
  };
}

function withOutcomeAliases<TType extends FieldWorkSyncOutcomeType, O extends object>(
  outcome: O & { type: TType },
): O & FieldWorkSyncOutcomeBase<TType> {
  Object.defineProperties(outcome, {
    status: {
      value: outcome.type,
      enumerable: false,
      configurable: true,
      writable: true,
    },
    outcome: {
      value: outcome.type,
      enumerable: false,
      configurable: true,
      writable: true,
    },
  });
  return outcome as O & FieldWorkSyncOutcomeBase<TType>;
}

function outcomeBase<TType extends FieldWorkSyncOutcomeType>(
  type: TType,
  recordId: string,
  idempotencyKey: string,
): FieldWorkSyncOutcomeBase<TType> {
  return withOutcomeAliases({ type, recordId, idempotencyKey });
}

function appliedOutcome<T extends Record<string, unknown>>(
  record: FieldWorkRecord<T>,
  key: string,
): FieldWorkAppliedOutcome<T> {
  return withOutcomeAliases({ ...outcomeBase("applied", record.id, key), record });
}

function conflictOutcome<T extends Record<string, unknown>>(
  preview: FieldWorkConflictPreview<T>,
): FieldWorkConflictOutcome<T> {
  return withOutcomeAliases({
    ...outcomeBase("conflict", preview.recordId, preview.idempotencyKey),
    preview,
  });
}

function deletedOutcome<T extends Record<string, unknown>>(
  record: FieldWorkRecord<T>,
  key: string,
): FieldWorkDeletedOutcome<T> {
  return withOutcomeAliases({ ...outcomeBase("deleted", record.id, key), record });
}

function permissionDeniedOutcome<T extends Record<string, unknown>>(
  record: FieldWorkRecord<T>,
  key: string,
  status?: number,
  message?: string,
): FieldWorkPermissionDeniedOutcome<T> {
  return withOutcomeAliases({
    ...outcomeBase("permission-denied", record.id, key),
    ...(status === undefined ? {} : { httpStatus: status }),
    ...(message === undefined ? {} : { message }),
    record,
  });
}

function duplicateOutcome<T extends Record<string, unknown>>(
  recordId: string,
  key: string,
  record?: FieldWorkRecord<T>,
): FieldWorkDuplicateOutcome<T> {
  return withOutcomeAliases({
    ...outcomeBase("duplicate", recordId, key),
    ...(record ? { record } : {}),
  });
}

function skippedOutcome<T extends Record<string, unknown>>(
  recordId: string,
  key: string,
  reason: string,
  record?: FieldWorkRecord<T>,
): FieldWorkSkippedOutcome<T> {
  return withOutcomeAliases({
    ...outcomeBase("skipped", recordId, key),
    reason,
    ...(record ? { record } : {}),
  });
}

export function summarizeFieldWorkOutcomes<
  T extends Record<string, unknown> = Record<string, unknown>,
>(outcomes: readonly FieldWorkSyncOutcome<T>[]): FieldWorkSyncSummary {
  const summary: FieldWorkSyncSummary = {
    attempted: outcomes.length,
    total: outcomes.length,
    applied: 0,
    conflicts: 0,
    deleted: 0,
    permissionDenied: 0,
    duplicates: 0,
    skipped: 0,
    requiresReview: false,
  };

  for (const outcome of outcomes) {
    switch (outcome.type) {
      case "applied":
        summary.applied += 1;
        break;
      case "conflict":
        summary.conflicts += 1;
        break;
      case "deleted":
        summary.deleted += 1;
        break;
      case "permission-denied":
        summary.permissionDenied += 1;
        break;
      case "duplicate":
        summary.duplicates += 1;
        break;
      case "skipped":
        summary.skipped += 1;
        break;
    }
  }
  summary.requiresReview = summary.conflicts > 0;
  return summary;
}

export const summarizeFieldWorkSyncOutcomes = summarizeFieldWorkOutcomes;

export function fieldWorkSyncRequiresReview<
  T extends Record<string, unknown> = Record<string, unknown>,
>(outcomes: readonly FieldWorkSyncOutcome<T>[]): boolean {
  return outcomes.some(
    (outcome) => outcome.type === "conflict" || outcome.type === "permission-denied",
  );
}

export interface FieldWorkPendingEntry<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  record: FieldWorkRecord<T>;
  base: FieldWorkRecord<T> | null;
  queuedAt: number;
  attempts: number;
  preview?: FieldWorkConflictPreview<T>;
  reviewed?: boolean;
  reviewedRemoteKey?: string;
  reviewedRemoteRecord?: FieldWorkRecord<T> | null;
}

export interface FieldWorkRemote<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  records?:
    | Readonly<Record<string, FieldWorkRecord<T> | null>>
    | ReadonlyMap<string, FieldWorkRecord<T> | null>;
  get?(recordId: string): Promise<FieldWorkRecord<T> | null> | FieldWorkRecord<T> | null;
  load?(recordId: string): Promise<FieldWorkRecord<T> | null> | FieldWorkRecord<T> | null;
  fetch?(recordId: string): Promise<FieldWorkRecord<T> | null> | FieldWorkRecord<T> | null;
  apply?(
    record: FieldWorkRecord<T>,
    idempotencyKey: string,
  ): Promise<FieldWorkRecord<T> | void> | FieldWorkRecord<T> | void;
  put?(
    record: FieldWorkRecord<T>,
    idempotencyKey: string,
  ): Promise<FieldWorkRecord<T> | void> | FieldWorkRecord<T> | void;
  write?(
    record: FieldWorkRecord<T>,
    idempotencyKey: string,
  ): Promise<FieldWorkRecord<T> | void> | FieldWorkRecord<T> | void;
  permissionChanges?: Readonly<
    Record<string, boolean | FieldWorkPermissionChange>
  >;
  permissionChange?(
    recordId: string,
  ):
    | Promise<FieldWorkPermissionChange | null>
    | FieldWorkPermissionChange
    | null;
}

export type FieldWorkSyncBatchItem<
  T extends Record<string, unknown> = Record<string, unknown>,
> = string | FieldWorkRecord<T>;

export interface FieldWorkSyncBatchResult<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  outcomes: FieldWorkSyncOutcome<T>[];
  remainingPendingIds: string[];
  pendingIds: string[];
  summary: FieldWorkSyncSummary;
}

export interface FieldWorkLocalEditOptions<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  base?: FieldWorkRecord<T> | T | null;
  updatedAt?: number;
  updatedBy?: string;
}

export interface FieldWorkRemoteDeleteOptions<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  revision?: number;
  baseVersion?: number;
  updatedAt?: number;
  updatedBy?: string;
  fields?: T;
}

export interface FieldWorkSyncEngineOptions {
  namespace?: string;
  clock?: () => number;
  maxSeenKeys?: number;
}

interface PersistedPending<T extends Record<string, unknown>> {
  entries: FieldWorkPendingEntry<T>[];
}

interface PersistedSeen {
  keys: string[];
}

interface PersistedDeletions<T extends Record<string, unknown>> {
  records: FieldWorkRecord<T>[];
}

interface PersistedApplied<T extends Record<string, unknown>> {
  entries: Array<{
    recordId: string;
    idempotencyKey: string;
    record?: FieldWorkRecord<T>;
  }>;
}

interface PersistedPartial<T extends Record<string, unknown>> {
  ids: string[];
  index: number;
  outcomes: FieldWorkSyncOutcome<T>[];
  fingerprint: string;
}

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  const status = candidate.status ?? candidate.statusCode ?? candidate.response?.status;
  return typeof status === "number" ? status : undefined;
}

function isPermissionStatus(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

function hasRemoteApply<T extends Record<string, unknown>>(
  remote: FieldWorkRemote<T>,
): boolean {
  return typeof remote.apply === "function" || typeof remote.put === "function" || typeof remote.write === "function";
}

async function readRemoteRecord<T extends Record<string, unknown>>(
  remote: FieldWorkRemote<T>,
  recordId: string,
): Promise<FieldWorkRecord<T> | null> {
  if (remote.get) return (await remote.get(recordId)) ?? null;
  if (remote.load) return (await remote.load(recordId)) ?? null;
  if (remote.fetch) return (await remote.fetch(recordId)) ?? null;
  if (remote.records instanceof Map) return remote.records.get(recordId) ?? null;
  const records = remote.records as
    | Readonly<Record<string, FieldWorkRecord<T> | null>>
    | undefined;
  return records?.[recordId] ?? null;
}

async function writeRemoteRecord<T extends Record<string, unknown>>(
  remote: FieldWorkRemote<T>,
  record: FieldWorkRecord<T>,
  key: string,
): Promise<void> {
  if (remote.apply) await remote.apply(record, key);
  else if (remote.put) await remote.put(record, key);
  else if (remote.write) await remote.write(record, key);
}

async function readRemotePermissionChange<T extends Record<string, unknown>>(
  remote: FieldWorkRemote<T>,
  recordId: string,
): Promise<FieldWorkPermissionChange | null> {
  if (remote.permissionChange) {
    return (await remote.permissionChange(recordId)) ?? null;
  }
  const change = remote.permissionChanges?.[recordId];
  if (!change) return null;
  if (change === true) return { status: 403 };
  return change;
}

function batchFingerprint(ids: readonly string[]): string {
  return `${ids.length}:${ids.map((id) => `${id.length}:${id}`).join("|")}`;
}

export class FieldWorkSyncEngine<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  private readonly namespace: string;
  private readonly clock: () => number;
  private readonly maxSeenKeys: number;

  constructor(
    private readonly storage: KeyValueStorage,
    options: FieldWorkSyncEngineOptions = {},
  ) {
    this.namespace = options.namespace ?? "fundable.offline.fieldWork";
    this.clock = options.clock ?? Date.now;
    this.maxSeenKeys = Math.max(
      0,
      Math.floor(options.maxSeenKeys ?? DEFAULT_MAX_SEEN_FIELD_WORK_KEYS),
    );
  }

  pendingKey(): string {
    return `${this.namespace}.pending`;
  }

  seenKey(): string {
    return `${this.namespace}.seen`;
  }

  deletionsKey(): string {
    return `${this.namespace}.deletions`;
  }

  appliedKey(): string {
    return `${this.namespace}.applied`;
  }

  partialKey(): string {
    return `${this.namespace}.partial`;
  }

  async pending(): Promise<FieldWorkPendingEntry<T>[]> {
    const state = await readJSON<PersistedPending<T>>(this.storage, this.pendingKey());
    return state?.entries ?? [];
  }

  async pendingIds(): Promise<string[]> {
    return (await this.pending()).map((entry) => entry.record.id);
  }

  async seenKeys(): Promise<string[]> {
    const state = await readJSON<PersistedSeen>(this.storage, this.seenKey());
    return Array.isArray(state?.keys) ? state.keys.filter((key) => typeof key === "string") : [];
  }

  async enqueue(
    record: FieldWorkRecord<T>,
    options: FieldWorkLocalEditOptions<T> = {},
  ): Promise<FieldWorkRecord<T>> {
    return this.recordLocalEdit(record, options);
  }

  async recordLocalEdit(
    record: FieldWorkRecord<T>,
    options: FieldWorkLocalEditOptions<T> = {},
  ): Promise<FieldWorkRecord<T>> {
    const entries = await this.pending();
    const index = entries.findIndex((entry) => entry.record.id === record.id);
    const previous = index >= 0 ? entries[index] : null;
    const next: FieldWorkRecord<T> = {
      ...record,
      ...(options.updatedAt === undefined ? {} : { updatedAt: options.updatedAt }),
      ...(options.updatedBy === undefined ? {} : { updatedBy: options.updatedBy }),
      fields: { ...record.fields },
    };
    const base =
      options.base !== undefined
        ? this.toBaseRecord(options.base)
        : (previous?.base ?? null);
    const stillReviewed =
      previous?.reviewed === true &&
      computeFieldWorkIdempotencyKey(previous.record) ===
        computeFieldWorkIdempotencyKey(next);
    const entry: FieldWorkPendingEntry<T> = {
      record: next,
      base,
      queuedAt: previous?.queuedAt ?? this.clock(),
      attempts: previous?.attempts ?? 0,
      ...(stillReviewed
        ? {
            reviewed: true,
            reviewedRemoteKey: previous.reviewedRemoteKey,
            reviewedRemoteRecord: previous.reviewedRemoteRecord,
          }
        : {}),
    };
    if (index >= 0) entries[index] = entry;
    else entries.push(entry);
    await this.persistPending(entries);
    return next;
  }

  async recordRemoteDelete(
    target: string | FieldWorkRecord<T>,
    options: FieldWorkRemoteDeleteOptions<T> = {},
  ): Promise<FieldWorkRecord<T>> {
    const existing =
      typeof target === "string"
        ? (await this.pending()).find((entry) => entry.record.id === target)?.record
        : target;
    const revision = options.revision ?? existing?.revision ?? 1;
    const record: FieldWorkRecord<T> = {
      id: typeof target === "string" ? target : target.id,
      revision,
      baseVersion: options.baseVersion ?? existing?.baseVersion ?? revision,
      updatedAt: options.updatedAt ?? this.clock(),
      updatedBy: options.updatedBy ?? "remote",
      deleted: true,
      fields: { ...(options.fields ?? existing?.fields ?? ({} as T)) },
    };
    const state = await this.readDeletions();
    const index = state.findIndex((item) => item.id === record.id);
    if (index >= 0) state[index] = record;
    else state.push(record);
    await writeJSON<PersistedDeletions<T>>(this.storage, this.deletionsKey(), {
      records: state,
    });
    return record;
  }

  async review(
    target: string | FieldWorkConflictPreview<T>,
    choices: Record<string, FieldWorkChoice>,
    options: FieldWorkResolutionOptions = {},
  ): Promise<FieldWorkRecord<T>> {
    const entries = await this.pending();
    const preview =
      typeof target === "string"
        ? entries.find((entry) => entry.record.id === target)?.preview
        : target;
    if (!preview) {
      throw new Error(
        `No field-work conflict preview available for ${String(target)}`,
      );
    }
    if (
      typeof target === "string" &&
      preview.recordId !== target &&
      preview.localRecord.id !== target
    ) {
      throw new Error(`Field-work conflict preview does not belong to ${target}`);
    }
    const storedBase = entries.find(
      (entry) => entry.record.id === preview.recordId,
    )?.base;
    const resolved = applyFieldWorkResolution(preview, choices, {
      updatedAt: options.updatedAt ?? this.clock(),
      updatedBy: options.updatedBy ?? preview.localRecord.updatedBy,
      base: options.base ?? baseFieldsOf(storedBase) ?? undefined,
    });
    const remote = preview.remoteRecord;
    const remoteKey = remote ? computeFieldWorkIdempotencyKey(remote) : "missing";
    const index = entries.findIndex(
      (entry) => entry.record.id === preview.recordId,
    );
    if (index >= 0) {
      entries[index] = {
        ...entries[index],
        record: resolved,
        base: remote ?? entries[index].base,
        preview: undefined,
        reviewed: true,
        reviewedRemoteKey: remoteKey,
        reviewedRemoteRecord: remote,
      };
    } else {
      entries.push({
        record: resolved,
        base: remote,
        queuedAt: this.clock(),
        attempts: 0,
        reviewed: true,
        reviewedRemoteKey: remoteKey,
        reviewedRemoteRecord: remote,
      });
    }
    await this.persistPending(entries);
    return resolved;
  }

  async resolveConflict(
    target: string | FieldWorkConflictPreview<T>,
    choices: Record<string, FieldWorkChoice>,
    options: FieldWorkResolutionOptions = {},
  ): Promise<FieldWorkRecord<T>> {
    return this.review(target, choices, options);
  }

  async approveResolution(
    target: string | FieldWorkConflictPreview<T>,
    choices: Record<string, FieldWorkChoice>,
    options: FieldWorkResolutionOptions = {},
  ): Promise<FieldWorkRecord<T>> {
    return this.review(target, choices, options);
  }

  async sync(
    batch: readonly FieldWorkSyncBatchItem<T>[] | undefined,
    remote: FieldWorkRemote<T>,
  ): Promise<FieldWorkSyncBatchResult<T>> {
    const requestedIds = await this.resolveBatchIds(batch ?? []);
    const fingerprint = batchFingerprint(requestedIds);
    const partial = await this.readPartial();
    const resume =
      partial !== null &&
      (requestedIds.length === 0 || partial.fingerprint === fingerprint) &&
      partial.index < partial.ids.length;
    const ids = resume ? partial.ids : requestedIds;
    const outcomes: FieldWorkSyncOutcome<T>[] = resume ? partial.outcomes : [];
    let index = resume ? partial.index : 0;

    const pending = await this.pending();
    const deletions = new Map(
      (await this.readDeletions()).map((record): [string, FieldWorkRecord<T>] => [
        record.id,
        record,
      ]),
    );
    const seen = await this.seenKeys();
    const seenSet = new Set(seen);
    const applied = new Map(
      (await this.readApplied()).entries.map(
        (entry): [string, string] => [entry.recordId, entry.idempotencyKey],
      ),
    );

    for (; index < ids.length; index += 1) {
      const recordId = ids[index];
      const pendingIndex = pending.findIndex(
        (entry) => entry.record.id === recordId,
      );
      if (pendingIndex < 0) {
        const previousKey = applied.get(recordId);
        outcomes.push(
          previousKey
            ? duplicateOutcome(recordId, previousKey)
            : skippedOutcome(
                recordId,
                computeFieldWorkIdempotencyKey({
                  id: recordId,
                  revision: 0,
                  baseVersion: 0,
                  updatedAt: 0,
                  updatedBy: "unknown",
                  fields: {} as T,
                }),
                "not-pending",
              ),
        );
        await this.persistPartial({
          ids,
          index: index + 1,
          outcomes,
          fingerprint,
        });
        continue;
      }

      const entry = pending[pendingIndex];
      const localKey = computeFieldWorkIdempotencyKey(entry.record);
      if (seenSet.has(localKey)) {
        outcomes.push(duplicateOutcome(recordId, localKey, entry.record));
        pending.splice(pendingIndex, 1);
        await this.persistPending(pending);
        await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
        continue;
      }

      let remoteRecord: FieldWorkRecord<T> | null;
      try {
        remoteRecord =
          deletions.get(recordId) ?? (await readRemoteRecord(remote, recordId));
      } catch (error) {
        const status = errorStatus(error);
        const message =
          typeof error === "object" && error !== null && "message" in error
            ? String((error as { message: unknown }).message)
            : undefined;
        entry.attempts += 1;
        outcomes.push(
          isPermissionStatus(status)
            ? permissionDeniedOutcome(entry.record, localKey, status, message)
            : skippedOutcome(
                recordId,
                localKey,
                error instanceof Error ? error.message : "remote-read-failed",
                entry.record,
              ),
        );
        await this.persistPending(pending);
        await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
        continue;
      }

      if (remoteRecord === null && entry.record.deleted !== true) {
        const preview = buildFieldWorkConflictPreview<T>(
          entry.record,
          null,
          { base: entry.base, now: this.clock() },
        );
        entry.preview = preview;
        outcomes.push(conflictOutcome(preview));
        await this.persistPending(pending);
        await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
        continue;
      }

      if (remoteRecord === null || remoteRecord.deleted === true) {
        outcomes.push(deletedOutcome(entry.record, localKey));
        pending.splice(pendingIndex, 1);
        await this.persistPending(pending);
        await this.addSeenKeys([localKey]);
        seenSet.add(localKey);
        applied.set(recordId, localKey);
        await this.persistApplied(applied);
        await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
        continue;
      }

      let permissionChange: FieldWorkPermissionChange | null;
      try {
        permissionChange = await readRemotePermissionChange(remote, recordId);
      } catch (error) {
        const status = errorStatus(error);
        entry.attempts += 1;
        outcomes.push(
          isPermissionStatus(status)
            ? permissionDeniedOutcome(entry.record, localKey, status)
            : skippedOutcome(recordId, localKey, "permission-read-failed", entry.record),
        );
        await this.persistPending(pending);
        await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
        continue;
      }

      const remoteKey = computeFieldWorkIdempotencyKey(remoteRecord);
      const alreadyReviewed =
        entry.reviewed === true &&
        entry.reviewedRemoteKey === remoteKey &&
        entry.record.revision > remoteRecord.revision;
      let recordToApply = entry.record;
      if (!alreadyReviewed) {
        const preview = buildFieldWorkConflictPreview<T>(
          entry.record,
          remoteRecord,
          {
            base: entry.base,
            permissionChange: permissionChange ?? undefined,
            now: this.clock(),
          },
        );
        if (preview.requiresReview) {
          entry.preview = preview;
          outcomes.push(conflictOutcome(preview));
          await this.persistPending(pending);
          await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
          continue;
        }
        entry.preview = undefined;
        recordToApply = applyFieldWorkResolution(preview, {}, {
          base: baseFieldsOf(entry.base) ?? undefined,
          updatedAt: this.clock(),
          updatedBy: entry.record.updatedBy,
        });
      }

      const applyKey = computeFieldWorkIdempotencyKey(recordToApply);
      if (seenSet.has(applyKey)) {
        outcomes.push(duplicateOutcome(recordId, applyKey, recordToApply));
        pending.splice(pendingIndex, 1);
        await this.persistPending(pending);
        await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
        continue;
      }

      if (!hasRemoteApply(remote)) {
        entry.attempts += 1;
        outcomes.push(
          skippedOutcome(recordId, applyKey, "remote-apply-unavailable", recordToApply),
        );
        await this.persistPending(pending);
        await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
        continue;
      }

      try {
        await writeRemoteRecord(remote, recordToApply, applyKey);
      } catch (error) {
        const status = errorStatus(error);
        const message =
          typeof error === "object" && error !== null && "message" in error
            ? String((error as { message: unknown }).message)
            : undefined;
        entry.attempts += 1;
        outcomes.push(
          status === 404
            ? deletedOutcome(recordToApply, applyKey)
            : isPermissionStatus(status)
              ? permissionDeniedOutcome(recordToApply, applyKey, status, message)
              : skippedOutcome(
                  recordId,
                  applyKey,
                  error instanceof Error ? error.message : "remote-apply-failed",
                  recordToApply,
                ),
        );
        if (status === 404) {
          pending.splice(pendingIndex, 1);
        }
        await this.persistPending(pending);
        await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
        continue;
      }

      entry.record = recordToApply;
      pending.splice(pendingIndex, 1);
      await this.persistPending(pending);
      await this.addSeenKeys([localKey, applyKey]);
      seenSet.add(localKey);
      seenSet.add(applyKey);
      applied.set(recordId, applyKey);
      await this.persistApplied(applied);
      outcomes.push(appliedOutcome(recordToApply, applyKey));
      await this.persistPartial({ ids, index: index + 1, outcomes, fingerprint });
    }

    if (index >= ids.length) await this.storage.removeItem(this.partialKey());
    const remainingPendingIds = await this.pendingIds();
    return {
      outcomes,
      remainingPendingIds,
      pendingIds: remainingPendingIds,
      summary: summarizeFieldWorkOutcomes(outcomes),
    };
  }

  async clear(): Promise<void> {
    await Promise.all(
      [this.pendingKey(), this.seenKey(), this.deletionsKey(), this.appliedKey(), this.partialKey()].map(
        (key) => this.storage.removeItem(key),
      ),
    );
  }

  private toBaseRecord(
    base: FieldWorkRecord<T> | T | null,
  ): FieldWorkRecord<T> | null {
    if (base === null) return null;
    if (isFieldWorkRecord(base)) return base;
    return {
      id: "base",
      revision: 0,
      baseVersion: 0,
      updatedAt: 0,
      updatedBy: "base",
      fields: base,
    };
  }

  private async resolveBatchIds(
    batch: readonly FieldWorkSyncBatchItem<T>[],
  ): Promise<string[]> {
    const pending = await this.pending();
    const ids: string[] = [];
    for (const item of batch) {
      if (typeof item === "string") {
        if (!ids.includes(item)) ids.push(item);
        continue;
      }
      if (!ids.includes(item.id)) ids.push(item.id);
      if (!pending.some((entry) => entry.record.id === item.id)) {
        await this.recordLocalEdit(item);
      }
    }
    return ids;
  }

  private async readDeletions(): Promise<FieldWorkRecord<T>[]> {
    const state = await readJSON<PersistedDeletions<T>>(
      this.storage,
      this.deletionsKey(),
    );
    return Array.isArray(state?.records) ? state.records : [];
  }

  private async readApplied(): Promise<PersistedApplied<T>> {
    const state = await readJSON<PersistedApplied<T>>(
      this.storage,
      this.appliedKey(),
    );
    return Array.isArray(state?.entries) ? state : { entries: [] };
  }

  private async readPartial(): Promise<PersistedPartial<T> | null> {
    const state = await readJSON<PersistedPartial<T>>(
      this.storage,
      this.partialKey(),
    );
    if (
      !state ||
      !Array.isArray(state.ids) ||
      !Array.isArray(state.outcomes) ||
      typeof state.index !== "number"
    ) {
      return null;
    }
    return state;
  }

  private async persistPending(entries: FieldWorkPendingEntry<T>[]): Promise<void> {
    await writeJSON<PersistedPending<T>>(this.storage, this.pendingKey(), {
      entries,
    });
  }

  private async persistApplied(
    applied: ReadonlyMap<string, string>,
  ): Promise<void> {
    const state: PersistedApplied<T> = {
      entries: Array.from(applied, ([recordId, idempotencyKey]) => ({
        recordId,
        idempotencyKey,
      })),
    };
    await writeJSON<PersistedApplied<T>>(this.storage, this.appliedKey(), state);
  }

  private async persistPartial(partial: PersistedPartial<T>): Promise<void> {
    await writeJSON<PersistedPartial<T>>(this.storage, this.partialKey(), partial);
  }

  private async addSeenKeys(keys: readonly string[]): Promise<void> {
    if (this.maxSeenKeys === 0) return;
    const seen = await this.seenKeys();
    for (const key of keys) {
      if (seen.includes(key)) continue;
      seen.push(key);
    }
    while (seen.length > this.maxSeenKeys) seen.shift();
    await writeJSON<PersistedSeen>(this.storage, this.seenKey(), { keys: seen });
  }
}
