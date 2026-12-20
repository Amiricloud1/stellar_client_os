import { Address } from '@stellar/stellar-sdk';

/**
 * A network-scoped identity that explicitly binds a chain-derived value
 * (contract address or transaction hash) to the network it belongs to.
 *
 * This type is the core primitive for issue #379: every piece of chain data
 * carried out of the registry must travel with its network identity so that
 * identical contract addresses or transaction hashes on different networks
 * can never be confused or matched against each other.
 *
 * @example
 * ```ts
 * const ref: NetworkScopedRef = {
 *   network: 'testnet',
 *   value: 'CA3DIUFFHMAWENXSH2NBI7OVOQ7MU6LZMKHRV5ABWGIT24IUG3QKGIJX',
 * };
 * ```
 */
export interface NetworkScopedRef {
  /** Stellar network identifier (e.g. `'testnet'`, `'mainnet'`). */
  network: string;
  /** The chain-derived value (contract address C…, tx hash 64-hex, etc.). */
  value: string;
}

/**
 * Lifecycle states a deployment record may be in.
 *
 * - `pending`     – deployment transaction submitted but not yet confirmed.
 * - `active`      – deployment confirmed and live.
 * - `failed`      – deployment failed; may be retried.
 * - `deprecated`  – deployment superseded but still resolvable.
 * - `rolled_back` – deployment reverted; no longer live.
 */
export type DeploymentLifecycleState =
  | 'pending'
  | 'active'
  | 'failed'
  | 'deprecated'
  | 'rolled_back';

const LIFECYCLE_STATES: ReadonlySet<DeploymentLifecycleState> = new Set([
  'pending',
  'active',
  'failed',
  'deprecated',
  'rolled_back',
]);

/**
 * Allowed lifecycle transitions. Any transition not listed here is rejected.
 */
const ALLOWED_TRANSITIONS: Readonly<
  Record<DeploymentLifecycleState, ReadonlySet<DeploymentLifecycleState>>
> = {
  pending: new Set(['active', 'failed']),
  active: new Set(['deprecated', 'rolled_back', 'failed']),
  failed: new Set(['pending', 'active', 'rolled_back']),
  deprecated: new Set(['rolled_back']),
  rolled_back: new Set([]),
};

/**
 * A validated contract deployment record.
 *
 * Every chain-derived value (`address`, `wasmHash`, `txHash`) is permanently
 * coupled to `network` inside this record. No query or read path in
 * {@link DeploymentRegistry} can return one of these values without also
 * returning the `network` it belongs to, satisfying the network-aware data
 * access boundary required by issue #379.
 */
export interface DeploymentRecord {
  /** Logical environment name, e.g. `testnet`, `mainnet`, `staging`. */
  environment: string;
  /**
   * Stellar network identifier (e.g. `'testnet'`, `'mainnet'`).
   *
   * This field is mandatory and is part of the composite record key
   * `environment:network:address`, so records for the same contract address
   * deployed on different networks are stored and retrieved independently.
   */
  network: string;
  /** Contract address (C...). */
  address: string;
  /** Ledger sequence at which the deployment was confirmed. */
  ledger: number;
  /** Semantic version of the contract spec deployed. */
  specVersion: string;
  /** Current lifecycle state. */
  state: DeploymentLifecycleState;
  /**
   * SHA-256 hex hash (64 lowercase hex chars) of the WASM binary installed
   * on-chain. Binds the record to a specific build artifact.
   */
  wasmHash: string;
  /**
   * Transaction hash (64 lowercase hex chars) of the deployment transaction.
   * Scoped to `network`: the same 64-character string on testnet and mainnet
   * refers to entirely different on-chain events.
   */
  txHash: string;
  /**
   * Full 40-character git commit SHA of the source used to build the WASM.
   * Optional but strongly recommended for production deployments so stale
   * builds can be detected during promotion.
   */
  sourceCommit?: string;
  /** Optional free-form metadata. */
  metadata?: Record<string, unknown>;
  /** ISO timestamp of when the record was created. */
  createdAt: string;
  /** ISO timestamp of the last update. */
  updatedAt: string;
}

/**
 * Input accepted by {@link DeploymentRegistry.recordDeployment}.
 */
export interface DeploymentRecordInput {
  environment: string;
  network: string;
  address: string;
  ledger: number;
  specVersion: string;
  state?: DeploymentLifecycleState;
  /** SHA-256 hex hash of the installed WASM binary (64 lowercase hex chars). */
  wasmHash: string;
  /** Transaction hash of the deployment transaction (64 lowercase hex chars). */
  txHash: string;
  /** Full 40-character git commit SHA of the WASM source (optional). */
  sourceCommit?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Pluggable persistence backend for deployment records.
 *
 * Implementations may be in-memory, backed by a database, or remote.
 * All methods may throw to signal transient failures; the registry will
 * surface these via {@link DeploymentRegistryError} with `retryable: true`.
 *
 * Every read method returns full {@link DeploymentRecord} objects, so the
 * `network` field is always co-located with every chain-derived value —
 * callers cannot receive an address or hash without also receiving its
 * network identity (issue #379).
 */
export interface DeploymentStore {
  get(key: string): Promise<DeploymentRecord | undefined>;
  put(key: string, record: DeploymentRecord): Promise<void>;
  listByEnvironment(environment: string): Promise<DeploymentRecord[]>;
  /**
   * Return every record stored for the given network, across all environments.
   *
   * This method exists so the registry can answer network-scoped queries
   * without scanning across networks. An implementation that co-mingles
   * records from different networks would violate the network isolation
   * invariant; every record returned must have `record.network === network`.
   */
  listByNetwork(network: string): Promise<DeploymentRecord[]>;
}

/**
 * Authorization hook invoked before any write.
 *
 * Return `true` to allow, `false` to deny. May throw to signal an
 * authorization backend failure (treated as a non-retryable denial).
 */
export type DeploymentAuthorizer = (action: {
  type: 'record' | 'transition';
  environment: string;
  network: string;
  address: string;
}) => boolean | Promise<boolean>;

/**
 * Error codes surfaced by the registry.
 */
export type DeploymentRegistryErrorCode =
  | 'invalid_record'
  | 'invalid_transition'
  | 'unauthorized'
  | 'not_found'
  | 'storage_failure';

/**
 * Explicit error type for all registry failures.
 *
 * `retryable` indicates whether the caller may safely retry the operation
 * (e.g. after a transient storage failure).
 */
export class DeploymentRegistryError extends Error {
  readonly code: DeploymentRegistryErrorCode;
  readonly retryable: boolean;
  readonly cause?: unknown;

  constructor(
    code: DeploymentRegistryErrorCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'DeploymentRegistryError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.cause = options.cause;
  }
}

/**
 * In-memory {@link DeploymentStore} implementation. Useful for tests and
 * local development.
 */
export class InMemoryDeploymentStore implements DeploymentStore {
  private readonly records = new Map<string, DeploymentRecord>();

  async get(key: string): Promise<DeploymentRecord | undefined> {
    return this.records.get(key);
  }

  async put(key: string, record: DeploymentRecord): Promise<void> {
    this.records.set(key, record);
  }

  async listByEnvironment(environment: string): Promise<DeploymentRecord[]> {
    const out: DeploymentRecord[] = [];
    for (const record of this.records.values()) {
      if (record.environment === environment) {
        out.push(record);
      }
    }
    return out;
  }

  async listByNetwork(network: string): Promise<DeploymentRecord[]> {
    const out: DeploymentRecord[] = [];
    for (const record of this.records.values()) {
      if (record.network === network) {
        out.push(record);
      }
    }
    return out;
  }
}

export interface DeploymentRegistryOptions {
  store?: DeploymentStore;
  authorizer?: DeploymentAuthorizer;
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;

function recordKey(environment: string, network: string, address: string): string {
  return `${environment}:${network}:${address}`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidAddress(address: string): boolean {
  try {
    const parsed = new Address(address);
    return parsed.toString() === address;
  } catch {
    return false;
  }
}

/**
 * Validates a record input, throwing {@link DeploymentRegistryError} with
 * code `invalid_record` on failure.
 */
function validateInput(input: DeploymentRecordInput): void {
  if (!isNonEmptyString(input.environment)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      'environment must be a non-empty string',
    );
  }
  if (!isNonEmptyString(input.network)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      'network must be a non-empty string',
    );
  }
  if (!isNonEmptyString(input.address) || !isValidAddress(input.address)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      `address must be a valid Stellar contract address, got ${String(input.address)}`,
    );
  }
  if (
    typeof input.ledger !== 'number' ||
    !Number.isInteger(input.ledger) ||
    input.ledger < 0
  ) {
    throw new DeploymentRegistryError(
      'invalid_record',
      `ledger must be a non-negative integer, got ${String(input.ledger)}`,
    );
  }
  if (!isNonEmptyString(input.specVersion) || !SEMVER_RE.test(input.specVersion)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      `specVersion must be a semantic version, got ${String(input.specVersion)}`,
    );
  }
  if (!isNonEmptyString(input.wasmHash) || !HEX64_RE.test(input.wasmHash)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      `wasmHash must be 64 lowercase hex characters, got ${String(input.wasmHash)}`,
    );
  }
  if (!isNonEmptyString(input.txHash) || !HEX64_RE.test(input.txHash)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      `txHash must be 64 lowercase hex characters, got ${String(input.txHash)}`,
    );
  }
  if (input.sourceCommit !== undefined) {
    if (typeof input.sourceCommit !== 'string' || !HEX40_RE.test(input.sourceCommit)) {
      throw new DeploymentRegistryError(
        'invalid_record',
        `sourceCommit must be a 40-character lowercase hex git SHA, got ${String(input.sourceCommit)}`,
      );
    }
  }
  if (input.state !== undefined && !LIFECYCLE_STATES.has(input.state)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      `state must be one of ${[...LIFECYCLE_STATES].join(', ')}, got ${String(input.state)}`,
    );
  }
}

/**
 * Validates a stored record on read, throwing {@link DeploymentRegistryError}
 * with code `invalid_record` if the persisted data is corrupt.
 */
function validateStoredRecord(record: DeploymentRecord): void {
  validateInput(record);
  if (!LIFECYCLE_STATES.has(record.state)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      `stored record has invalid state ${String(record.state)}`,
    );
  }
  if (!isNonEmptyString(record.createdAt) || !isNonEmptyString(record.updatedAt)) {
    throw new DeploymentRegistryError(
      'invalid_record',
      'stored record is missing timestamps',
    );
  }
}

/**
 * Registry of validated contract deployments.
 *
 * Records are validated on write and on read. Writes are gated by an
 * injected {@link DeploymentAuthorizer}. Storage failures are surfaced as
 * {@link DeploymentRegistryError} with `retryable: true` so callers can
 * implement retry/recovery.
 */
export class DeploymentRegistry {
  private readonly store: DeploymentStore;
  private readonly authorizer: DeploymentAuthorizer;

  constructor(options: DeploymentRegistryOptions = {}) {
    this.store = options.store ?? new InMemoryDeploymentStore();
    this.authorizer = options.authorizer ?? (() => true);
  }

  /**
   * Record a new deployment. Rejects invalid records and unauthorized writes.
   * If a record already exists for the same (environment, network, address),
   * it is replaced only when the new state is a valid transition from the
   * existing state.
   */
  async recordDeployment(input: DeploymentRecordInput): Promise<DeploymentRecord> {
    validateInput(input);

    const state: DeploymentLifecycleState = input.state ?? 'pending';
    const key = recordKey(input.environment, input.network, input.address);

    await this.assertAuthorized({
      type: 'record',
      environment: input.environment,
      network: input.network,
      address: input.address,
    });

    let existing: DeploymentRecord | undefined;
    try {
      existing = await this.store.get(key);
    } catch (err) {
      throw new DeploymentRegistryError(
        'storage_failure',
        `failed to read existing deployment record: ${errorMessage(err)}`,
        { retryable: true, cause: err },
      );
    }

    if (existing) {
      validateStoredRecord(existing);
      if (existing.state !== state) {
        assertTransition(existing.state, state);
      }
    }

    const now = new Date().toISOString();
    const record: DeploymentRecord = {
      environment: input.environment,
      network: input.network,
      address: input.address,
      ledger: input.ledger,
      specVersion: input.specVersion,
      state,
      wasmHash: input.wasmHash,
      txHash: input.txHash,
      sourceCommit: input.sourceCommit,
      metadata: input.metadata,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    try {
      await this.store.put(key, record);
    } catch (err) {
      throw new DeploymentRegistryError(
        'storage_failure',
        `failed to persist deployment record: ${errorMessage(err)}`,
        { retryable: true, cause: err },
      );
    }

    return record;
  }

  /**
   * Retrieve a deployment record. Throws `not_found` if absent and
   * `invalid_record` if the stored data fails validation.
   */
  async getDeployment(
    environment: string,
    network: string,
    address: string,
  ): Promise<DeploymentRecord> {
    const key = recordKey(environment, network, address);
    let record: DeploymentRecord | undefined;
    try {
      record = await this.store.get(key);
    } catch (err) {
      throw new DeploymentRegistryError(
        'storage_failure',
        `failed to read deployment record: ${errorMessage(err)}`,
        { retryable: true, cause: err },
      );
    }
    if (!record) {
      throw new DeploymentRegistryError(
        'not_found',
        `no deployment record for ${key}`,
      );
    }
    validateStoredRecord(record);
    return record;
  }

  /**
   * List all deployment records for an environment.
   */
  async listByEnvironment(environment: string): Promise<DeploymentRecord[]> {
    if (!isNonEmptyString(environment)) {
      throw new DeploymentRegistryError(
        'invalid_record',
        'environment must be a non-empty string',
      );
    }
    let records: DeploymentRecord[];
    try {
      records = await this.store.listByEnvironment(environment);
    } catch (err) {
      throw new DeploymentRegistryError(
        'storage_failure',
        `failed to list deployment records: ${errorMessage(err)}`,
        { retryable: true, cause: err },
      );
    }
    for (const record of records) {
      validateStoredRecord(record);
    }
    return records;
  }

  /**
   * List all deployment records for a network, across all environments.
   *
   * This is the primary network-scoped read path (issue #379). Callers
   * wanting all contracts on a given network use this method rather than
   * fetching by environment and filtering client-side, which would risk
   * accidentally mixing records from different networks.
   *
   * Every returned record is guaranteed to have `record.network === network`
   * (enforced by {@link validateStoredRecord}).
   */
  async listByNetwork(network: string): Promise<DeploymentRecord[]> {
    if (!isNonEmptyString(network)) {
      throw new DeploymentRegistryError(
        'invalid_record',
        'network must be a non-empty string',
      );
    }
    let records: DeploymentRecord[];
    try {
      records = await this.store.listByNetwork(network);
    } catch (err) {
      throw new DeploymentRegistryError(
        'storage_failure',
        `failed to list deployment records by network: ${errorMessage(err)}`,
        { retryable: true, cause: err },
      );
    }
    for (const record of records) {
      validateStoredRecord(record);
      // Double-check the store implementation honoured the network filter.
      if (record.network !== network) {
        throw new DeploymentRegistryError(
          'invalid_record',
          `store returned record with network '${record.network}' for query network '${network}'`,
        );
      }
    }
    return records;
  }

  /**
   * Transition a deployment record to a new lifecycle state.
   * Rejects invalid transitions and unauthorized writes.
   */
  async transitionState(
    environment: string,
    network: string,
    address: string,
    nextState: DeploymentLifecycleState,
  ): Promise<DeploymentRecord> {
    if (!LIFECYCLE_STATES.has(nextState)) {
      throw new DeploymentRegistryError(
        'invalid_transition',
        `unknown lifecycle state ${String(nextState)}`,
      );
    }

    await this.assertAuthorized({
      type: 'transition',
      environment,
      network,
      address,
    });

    const key = recordKey(environment, network, address);
    let existing: DeploymentRecord | undefined;
    try {
      existing = await this.store.get(key);
    } catch (err) {
      throw new DeploymentRegistryError(
        'storage_failure',
        `failed to read deployment record: ${errorMessage(err)}`,
        { retryable: true, cause: err },
      );
    }
    if (!existing) {
      throw new DeploymentRegistryError(
        'not_found',
        `no deployment record for ${key}`,
      );
    }
    validateStoredRecord(existing);
    assertTransition(existing.state, nextState);

    const updated: DeploymentRecord = {
      ...existing,
      state: nextState,
      updatedAt: new Date().toISOString(),
    };

    try {
      await this.store.put(key, updated);
    } catch (err) {
      throw new DeploymentRegistryError(
        'storage_failure',
        `failed to persist state transition: ${errorMessage(err)}`,
        { retryable: true, cause: err },
      );
    }

    return updated;
  }

  private async assertAuthorized(action: {
    type: 'record' | 'transition';
    environment: string;
    network: string;
    address: string;
  }): Promise<void> {
    let allowed: boolean;
    try {
      allowed = await this.authorizer(action);
    } catch (err) {
      throw new DeploymentRegistryError(
        'unauthorized',
        `authorization check failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    if (!allowed) {
      throw new DeploymentRegistryError(
        'unauthorized',
        `not authorized to ${action.type} deployment for ${action.environment}:${action.network}:${action.address}`,
      );
    }
  }
}

function assertTransition(
  from: DeploymentLifecycleState,
  to: DeploymentLifecycleState,
): void {
  if (from === to) {
    return;
  }
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    throw new DeploymentRegistryError(
      'invalid_transition',
      `cannot transition from ${from} to ${to}`,
    );
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}