import { type KeyValueStorage, readJSON, writeJSON } from "./storage";

export const WALLET_HANDOFF_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_WALLET_HANDOFFS = 8;
export const MAX_HANDOFF_ID_LENGTH = 128;
export const MAX_HANDOFF_FIELD_LENGTH = 256;
export const MAX_HANDOFF_URL_LENGTH = 2048;
export const MAX_HANDOFF_CONTEXT_ENTRIES = 16;
export const MAX_HANDOFF_CONTEXT_KEY_LENGTH = 64;
export const MAX_HANDOFF_CONTEXT_VALUE_LENGTH = 256;

export type WalletHandoffStatus =
  | "pending"
  | "resumed"
  | "cancelled"
  | "expired"
  | "failed";

export type WalletHandoffError =
  | "missing"
  | "corrupt"
  | "unsupported-version"
  | "expired"
  | "invalid-account"
  | "invalid-network"
  | "invalid-operation"
  | "invalid-callback"
  | "account-mismatch"
  | "network-mismatch"
  | "operation-mismatch"
  | "cancelled"
  | "not-pending";

export interface WalletHandoffRecord {
  handoffId: string;
  schemaVersion: number;
  account: string;
  network: string;
  operation: string;
  callbackUrl?: string;
  returnUrl?: string;
  createdAt: number;
  expiresAt: number;
  status: WalletHandoffStatus;
  originScreen?: string;
  context?: Record<string, string>;
}

export interface CreateWalletHandoffInput {
  handoffId: string;
  account: string;
  network: string;
  operation: string;
  callbackUrl?: string;
  returnUrl?: string;
  createdAt?: number;
  expiresAt?: number;
  ttlMs?: number;
  originScreen?: string;
  context?: Record<string, string>;
}

export type CreateWalletHandoffResult =
  | { ok: true; record: WalletHandoffRecord; deduped: boolean }
  | { ok: false; error: WalletHandoffError };

export type GetWalletHandoffResult =
  | { ok: true; record: WalletHandoffRecord }
  | { ok: false; error: WalletHandoffError };

export interface ResumeWalletHandoffExpected {
  account: string;
  network: string;
  operation: string;
}

export type ResumeWalletHandoffResult =
  | { ok: true; record: WalletHandoffRecord; duplicate: boolean }
  | { ok: false; error: WalletHandoffError; record?: WalletHandoffRecord };

export interface WalletHandoffStoreOptions {
  namespace?: string;
  clock?: () => number;
  maxRecords?: number;
  defaultTtlMs?: number;
}

interface PersistedWalletHandoffs {
  version: 1;
  records: WalletHandoffRecord[];
}

export interface WalletHandoffStore {
  storage: KeyValueStorage;
  namespace: string;
  clock: () => number;
  maxRecords: number;
  defaultTtlMs: number;
}

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const FIELD_PATTERN = /^[^\u0000-\u001f\u007f]{1,256}$/;

function now(store: WalletHandoffStore): number {
  return store.clock();
}

function key(store: WalletHandoffStore): string {
  return `${store.namespace}.records`;
}

function asTrimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidId(value: unknown): value is string {
  const v = asTrimmed(value);
  return v !== null && v.length <= MAX_HANDOFF_ID_LENGTH && ID_PATTERN.test(v);
}

function isValidField(value: unknown, max = MAX_HANDOFF_FIELD_LENGTH): value is string {
  const v = asTrimmed(value);
  return v !== null && v.length <= max && FIELD_PATTERN.test(v);
}

function isValidUrl(value: unknown): value is string {
  const v = asTrimmed(value);
  if (!v || v.length > MAX_HANDOFF_URL_LENGTH) return false;
  try {
    const parsed = new URL(v);
    return parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "fundable:";
  } catch {
    return false;
  }
}

function sanitizeContext(
  value: unknown,
): Record<string, string> | undefined | "invalid" {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "invalid";
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_HANDOFF_CONTEXT_ENTRIES) return "invalid";
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const keyName = asTrimmed(k);
    const val = asTrimmed(v);
    if (
      !keyName ||
      keyName.length > MAX_HANDOFF_CONTEXT_KEY_LENGTH ||
      !/^[A-Za-z0-9._-]+$/.test(keyName)
    ) {
      return "invalid";
    }
    if (!val || val.length > MAX_HANDOFF_CONTEXT_VALUE_LENGTH || !FIELD_PATTERN.test(val)) {
      return "invalid";
    }
    out[keyName] = val;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStatus(value: unknown): value is WalletHandoffStatus {
  return (
    value === "pending" ||
    value === "resumed" ||
    value === "cancelled" ||
    value === "expired" ||
    value === "failed"
  );
}

function normalizeRecord(value: unknown): WalletHandoffRecord | null {
  if (!isRecord(value)) return null;
  const handoffId = asTrimmed(value.handoffId);
  const account = asTrimmed(value.account);
  const network = asTrimmed(value.network);
  const operation = asTrimmed(value.operation);
  const originScreen =
    value.originScreen === undefined ? undefined : asTrimmed(value.originScreen);
  const callbackUrl =
    value.callbackUrl === undefined ? undefined : asTrimmed(value.callbackUrl);
  const returnUrl =
    value.returnUrl === undefined ? undefined : asTrimmed(value.returnUrl);
  const context = sanitizeContext(value.context);
  if (!handoffId || !isValidId(handoffId)) return null;
  if (value.schemaVersion !== WALLET_HANDOFF_SCHEMA_VERSION) return null;
  if (!account || !isValidField(account)) return null;
  if (!network || !isValidField(network)) return null;
  if (!operation || !isValidField(operation)) return null;
  if (!isStatus(value.status)) return null;
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return null;
  if (typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)) return null;
  if (value.expiresAt < value.createdAt) return null;
  if (callbackUrl !== undefined && (!callbackUrl || !isValidUrl(callbackUrl))) return null;
  if (returnUrl !== undefined && (!returnUrl || !isValidUrl(returnUrl))) return null;
  if (originScreen !== undefined && (!originScreen || !isValidField(originScreen))) return null;
  if (context === "invalid") return null;
  return {
    handoffId,
    schemaVersion: WALLET_HANDOFF_SCHEMA_VERSION,
    account,
    network,
    operation,
    ...(callbackUrl ? { callbackUrl } : {}),
    ...(returnUrl ? { returnUrl } : {}),
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
    status: value.status,
    ...(originScreen ? { originScreen } : {}),
    ...(context && Object.keys(context).length > 0 ? { context } : {}),
  };
}

async function loadState(
  store: WalletHandoffStore,
): Promise<{ ok: true; records: WalletHandoffRecord[] } | { ok: false; error: WalletHandoffError }> {
  const raw = await readJSON<unknown>(store.storage, key(store));
  if (raw === null) return { ok: true, records: [] };
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.records)) {
    return { ok: false, error: "corrupt" };
  }
  const records: WalletHandoffRecord[] = [];
  for (const item of raw.records) {
    if (!isRecord(item)) return { ok: false, error: "corrupt" };
    if (
      typeof item.schemaVersion === "number" &&
      item.schemaVersion !== WALLET_HANDOFF_SCHEMA_VERSION
    ) {
      return { ok: false, error: "unsupported-version" };
    }
    const normalized = normalizeRecord(item);
    if (!normalized) return { ok: false, error: "corrupt" };
    records.push(normalized);
  }
  return { ok: true, records };
}

async function saveRecords(
  store: WalletHandoffStore,
  records: WalletHandoffRecord[],
): Promise<void> {
  const bounded = [...records]
    .sort((a, b) => b.createdAt - a.createdAt || (a.handoffId < b.handoffId ? -1 : a.handoffId > b.handoffId ? 1 : 0))
    .slice(0, store.maxRecords);
  const state: PersistedWalletHandoffs = { version: 1, records: bounded };
  await writeJSON(store.storage, key(store), state);
}

function sameInput(a: WalletHandoffRecord, b: CreateWalletHandoffInput): boolean {
  return (
    a.account === b.account.trim() &&
    a.network === b.network.trim() &&
    a.operation === b.operation.trim() &&
    (a.callbackUrl ?? undefined) === (b.callbackUrl?.trim() || undefined) &&
    (a.returnUrl ?? undefined) === (b.returnUrl?.trim() || undefined)
  );
}

function validateCreateInput(
  store: WalletHandoffStore,
  input: CreateWalletHandoffInput,
): { ok: true; record: WalletHandoffRecord } | { ok: false; error: WalletHandoffError } {
  const handoffId = asTrimmed(input.handoffId);
  const account = asTrimmed(input.account);
  const network = asTrimmed(input.network);
  const operation = asTrimmed(input.operation);
  const callbackUrl = input.callbackUrl === undefined ? undefined : asTrimmed(input.callbackUrl);
  const returnUrl = input.returnUrl === undefined ? undefined : asTrimmed(input.returnUrl);
  const originScreen = input.originScreen === undefined ? undefined : asTrimmed(input.originScreen);
  const context = sanitizeContext(input.context);

  if (!handoffId || !isValidId(handoffId)) return { ok: false, error: "missing" };
  if (!account || !isValidField(account)) return { ok: false, error: "invalid-account" };
  if (!network || !isValidField(network)) return { ok: false, error: "invalid-network" };
  if (!operation || !isValidField(operation)) return { ok: false, error: "invalid-operation" };
  if (callbackUrl !== undefined && (!callbackUrl || !isValidUrl(callbackUrl))) {
    return { ok: false, error: "invalid-callback" };
  }
  if (returnUrl !== undefined && (!returnUrl || !isValidUrl(returnUrl))) {
    return { ok: false, error: "invalid-callback" };
  }
  if (originScreen !== undefined && (!originScreen || !isValidField(originScreen))) {
    return { ok: false, error: "corrupt" };
  }
  if (context === "invalid") return { ok: false, error: "corrupt" };

  const createdAt = input.createdAt ?? now(store);
  const expiresAt = input.expiresAt ?? createdAt + (input.ttlMs ?? store.defaultTtlMs);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt < createdAt) {
    return { ok: false, error: "corrupt" };
  }

  return {
    ok: true,
    record: {
      handoffId,
      schemaVersion: WALLET_HANDOFF_SCHEMA_VERSION,
      account,
      network,
      operation,
      ...(callbackUrl ? { callbackUrl } : {}),
      ...(returnUrl ? { returnUrl } : {}),
      createdAt,
      expiresAt,
      status: "pending",
      ...(originScreen ? { originScreen } : {}),
      ...(context && Object.keys(context).length > 0 ? { context } : {}),
    },
  };
}

export function createWalletHandoffStore(
  storage: KeyValueStorage,
  options: WalletHandoffStoreOptions = {},
): WalletHandoffStore {
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_WALLET_HANDOFFS;
  return {
    storage,
    namespace: options.namespace ?? "fundable.offline.walletHandoff",
    clock: options.clock ?? Date.now,
    maxRecords: Math.max(1, Math.floor(maxRecords)),
    defaultTtlMs: options.defaultTtlMs ?? DEFAULT_TTL_MS,
  };
}

export async function createWalletHandoff(
  store: WalletHandoffStore,
  input: CreateWalletHandoffInput,
): Promise<CreateWalletHandoffResult> {
  const validated = validateCreateInput(store, input);
  if (!validated.ok) return validated;
  const state = await loadState(store);
  if (!state.ok) return state;
  const existing = state.records.find((r) => r.handoffId === validated.record.handoffId);
  if (existing) {
    if (sameInput(existing, input)) {
      return { ok: true, record: existing, deduped: true };
    }
    return { ok: false, error: "operation-mismatch" };
  }
  const next = [validated.record, ...state.records];
  await saveRecords(store, next);
  return { ok: true, record: validated.record, deduped: false };
}

export async function getWalletHandoff(
  store: WalletHandoffStore,
  handoffId: string,
): Promise<GetWalletHandoffResult> {
  if (!isValidId(handoffId)) return { ok: false, error: "missing" };
  const state = await loadState(store);
  if (!state.ok) return state;
  const record = state.records.find((r) => r.handoffId === handoffId.trim());
  if (!record) return { ok: false, error: "missing" };
  return { ok: true, record };
}

export async function listWalletHandoffs(
  store: WalletHandoffStore,
): Promise<{ ok: true; records: WalletHandoffRecord[] } | { ok: false; error: WalletHandoffError }> {
  const state = await loadState(store);
  if (!state.ok) return state;
  return { ok: true, records: [...state.records].sort((a, b) => b.createdAt - a.createdAt) };
}

export async function clearWalletHandoffs(
  store: WalletHandoffStore,
): Promise<void> {
  await store.storage.removeItem(key(store));
}

export async function cancelWalletHandoff(
  store: WalletHandoffStore,
  handoffId: string,
): Promise<GetWalletHandoffResult> {
  if (!isValidId(handoffId)) return { ok: false, error: "missing" };
  const state = await loadState(store);
  if (!state.ok) return state;
  const idx = state.records.findIndex((r) => r.handoffId === handoffId.trim());
  if (idx < 0) return { ok: false, error: "missing" };
  const record = state.records[idx] as WalletHandoffRecord;
  if (record.status === "cancelled") return { ok: true, record };
  if (record.status === "resumed") return { ok: false, error: "not-pending" };
  if (record.status === "expired") return { ok: false, error: "expired" };
  const updated: WalletHandoffRecord = { ...record, status: "cancelled" };
  const next = [...state.records];
  next[idx] = updated;
  await saveRecords(store, next);
  return { ok: true, record: updated };
}

export async function resumeWalletHandoff(
  store: WalletHandoffStore,
  handoffId: string,
  expected: ResumeWalletHandoffExpected,
): Promise<ResumeWalletHandoffResult> {
  if (!isValidId(handoffId)) return { ok: false, error: "missing" };
  const account = asTrimmed(expected.account);
  const network = asTrimmed(expected.network);
  const operation = asTrimmed(expected.operation);
  if (!account || !isValidField(account)) return { ok: false, error: "invalid-account" };
  if (!network || !isValidField(network)) return { ok: false, error: "invalid-network" };
  if (!operation || !isValidField(operation)) return { ok: false, error: "invalid-operation" };

  const state = await loadState(store);
  if (!state.ok) return state;
  const idx = state.records.findIndex((r) => r.handoffId === handoffId.trim());
  if (idx < 0) return { ok: false, error: "missing" };
  const record = state.records[idx] as WalletHandoffRecord;

  if (record.status === "cancelled") return { ok: false, error: "cancelled", record };
  if (record.status === "failed") return { ok: false, error: "not-pending", record };

  const expired = now(store) >= record.expiresAt;
  if (record.status === "expired" || expired) {
    if (record.status !== "expired") {
      const next = [...state.records];
      const expiredRecord: WalletHandoffRecord = { ...record, status: "expired" };
      next[idx] = expiredRecord;
      await saveRecords(store, next);
      return { ok: false, error: "expired", record: expiredRecord };
    }
    return { ok: false, error: "expired", record };
  }

  if (record.account !== account) return { ok: false, error: "account-mismatch", record };
  if (record.network !== network) return { ok: false, error: "network-mismatch", record };
  if (record.operation !== operation) return { ok: false, error: "operation-mismatch", record };

  if (record.status === "resumed") {
    return { ok: true, record, duplicate: true };
  }

  const updated: WalletHandoffRecord = { ...record, status: "resumed" };
  const next = [...state.records];
  next[idx] = updated;
  await saveRecords(store, next);
  return { ok: true, record: updated, duplicate: false };
}
