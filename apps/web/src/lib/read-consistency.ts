/**
 * Multi-region read consistency contracts (issue #382).
 *
 * Every read endpoint is assigned one of three explicit consistency classes:
 *
 *  - `strong`        — served only by the authoritative primary. No replica
 *                      read is allowed. Used for user-visible balances and
 *                      settlement status.
 *  - `bounded-stale` — may be served by a healthy replica whose replication lag
 *                      is within the declared bound (default 5000 ms). Falls
 *                      back to the authoritative primary when no replica is
 *                      within bound. Used for campaign detail/list views.
 *  - `eventual`      — may be served by any healthy replica regardless of lag.
 *                      Responses are explicitly non-authoritative and can never
 *                      confirm settlement. Used for rankings and discovery.
 *
 * Writes are never routed through this module's read classes: writes always
 * require the authoritative primary. Stale replicas are never represented as
 * confirmed settlement state by `presentSettlementStatus`.
 */

export type ReadConsistencyClass = "strong" | "bounded-stale" | "eventual";

export const READ_CONSISTENCY_CLASSES: readonly ReadConsistencyClass[] = [
  "strong",
  "bounded-stale",
  "eventual",
] as const;

export type SettlementConfirmationMode =
  | "authoritative-primary-only"
  | "never";

export interface ReadConsistencyContract {
  class: ReadConsistencyClass;
  description: string;
  /** Whether a non-primary replica may serve this read class. */
  replicaReadsAllowed: boolean;
  /**
   * Maximum allowed replica lag in ms for replica eligibility.
   * `null` means unbounded (eventual), `0` means primary only.
   */
  maxReplicaLagMs: number | null;
  /** Whether an authoritative healthy primary is required to serve. */
  requiresAuthoritativePrimary: boolean;
  /** Fallback to the authoritative primary when no replica is eligible. */
  fallbackToPrimary: boolean;
  /** Whether this class may ever represent confirmed settlement status. */
  settlementConfirmation: SettlementConfirmationMode;
}

export const DEFAULT_BOUNDED_STALE_MAX_LAG_MS = 5_000;

export const READ_CONSISTENCY_CONTRACTS: Readonly<
  Record<ReadConsistencyClass, ReadConsistencyContract>
> = {
  strong: {
    class: "strong",
    description:
      "Linearizable reads served only by the authoritative primary. Replica reads and replication lag are not permitted.",
    replicaReadsAllowed: false,
    maxReplicaLagMs: 0,
    requiresAuthoritativePrimary: true,
    fallbackToPrimary: false,
    settlementConfirmation: "authoritative-primary-only",
  },
  "bounded-stale": {
    class: "bounded-stale",
    description:
      "Reads may be served by a healthy replica whose replication lag is at most 5000 ms. Falls back to the authoritative primary when no replica is within the bound.",
    replicaReadsAllowed: true,
    maxReplicaLagMs: DEFAULT_BOUNDED_STALE_MAX_LAG_MS,
    requiresAuthoritativePrimary: false,
    fallbackToPrimary: true,
    settlementConfirmation: "authoritative-primary-only",
  },
  eventual: {
    class: "eventual",
    description:
      "Reads may be served by any healthy replica regardless of replication lag and are marked non-authoritative. Never used to confirm settlement.",
    replicaReadsAllowed: true,
    maxReplicaLagMs: null,
    requiresAuthoritativePrimary: false,
    fallbackToPrimary: true,
    settlementConfirmation: "never",
  },
};

export function isReadConsistencyClass(
  value: unknown,
): value is ReadConsistencyClass {
  return (
    typeof value === "string" &&
    (READ_CONSISTENCY_CLASSES as readonly string[]).includes(value)
  );
}

export function getReadConsistencyContract(
  consistencyClass: ReadConsistencyClass,
): ReadConsistencyContract {
  const contract = READ_CONSISTENCY_CONTRACTS[consistencyClass];
  if (!contract) {
    throw new Error(`Unknown read consistency class: ${String(consistencyClass)}`);
  }
  return { ...contract };
}

export function listReadConsistencyContracts(): ReadConsistencyContract[] {
  return READ_CONSISTENCY_CLASSES.map((cls) => ({
    ...READ_CONSISTENCY_CONTRACTS[cls],
  }));
}

// ── Endpoint routing table ───────────────────────────────────────────────────

export type ReadEndpointMethod = "GET" | "HEAD";

export interface ReadEndpointRoute {
  method: ReadEndpointMethod;
  /** Path pattern with `:param` segments. Query strings are ignored. */
  pattern: string;
  consistency: ReadConsistencyClass;
  rationale: string;
}

/**
 * Authoritative mapping of read endpoints to consistency classes.
 *
 * New read endpoints MUST be added here so their consistency guarantee is
 * explicit. Unknown endpoints have no declared contract and are rejected by the
 * router rather than silently served with an unsafe class.
 */
export const READ_ENDPOINT_ROUTES: readonly ReadEndpointRoute[] = [
  // Strong: user-visible balances and settlement status.
  {
    method: "GET",
    pattern: "/api/carbon-credits/balances",
    consistency: "strong",
    rationale:
      "User-visible token balances must reflect committed primary state; replica lag could show spendable funds that are already moved.",
  },
  {
    method: "GET",
    pattern: "/api/carbon-credits/balances/:address",
    consistency: "strong",
    rationale:
      "Per-address balance reads require authoritative committed state.",
  },
  {
    method: "GET",
    pattern: "/api/settlements/:id/status",
    consistency: "strong",
    rationale:
      "Settlement status is authoritative accounting state and must never be confirmed from a stale replica.",
  },
  {
    method: "HEAD",
    pattern: "/api/settlements/:id/status",
    consistency: "strong",
    rationale:
      "Header-only settlement status probes share the same authoritative guarantee.",
  },

  // Bounded-stale: campaign views that tolerate short, documented lag.
  {
    method: "GET",
    pattern: "/api/campaigns",
    consistency: "bounded-stale",
    rationale:
      "Campaign discovery lists tolerate sub-5s replication lag; fallback to primary keeps them available during failover.",
  },
  {
    method: "GET",
    pattern: "/api/campaigns/:id",
    consistency: "bounded-stale",
    rationale:
      "Campaign detail tolerates bounded replication lag and falls back to primary when the lag bound is exceeded.",
  },
  {
    method: "GET",
    pattern: "/api/campaigns/:id/progress",
    consistency: "bounded-stale",
    rationale:
      "Progress aggregates tolerate bounded lag but are never used for settlement confirmation.",
  },
  {
    method: "GET",
    pattern: "/api/campaigns/:id/analytics",
    consistency: "bounded-stale",
    rationale:
      "Campaign analytics tolerates bounded lag; no accounting decision is made from this read.",
  },

  // Eventual: rankings and non-financial discovery views.
  {
    method: "GET",
    pattern: "/api/campaigns/leaderboard",
    consistency: "eventual",
    rationale:
      "Leaderboards are best-effort rankings and may lag without affecting user-visible balances or settlement.",
  },
  {
    method: "GET",
    pattern: "/api/campaigns/trending",
    consistency: "eventual",
    rationale:
      "Trending ranks are non-authoritative discovery signals served from any healthy replica.",
  },
  {
    method: "GET",
    pattern: "/api/campaigns/impact-leaderboard",
    consistency: "eventual",
    rationale:
      "Impact leaderboards are non-financial rankings that may be served eventually consistent.",
  },
];

const CONSISTENCY_RANK: Record<ReadConsistencyClass, number> = {
  strong: 3,
  "bounded-stale": 2,
  eventual: 1,
};

/** Strip query/hash and trailing slashes from a request pathname. */
export function normalizeReadEndpointPath(path: string): string {
  let value = typeof path === "string" ? path.trim() : "";
  if (!value) return "/";
  const queryIndex = value.search(/[?#]/);
  if (queryIndex >= 0) value = value.slice(0, queryIndex);
  if (!value.startsWith("/")) value = `/${value}`;
  if (value.length > 1 && value.endsWith("/")) value = value.slice(0, -1);
  return value || "/";
}

function pathSegments(path: string): string[] {
  return normalizeReadEndpointPath(path).split("/").filter(Boolean);
}

function patternMatches(pattern: string, pathname: string): boolean {
  const patternSegs = pathSegments(pattern);
  const pathSegs = pathSegments(pathname);
  if (patternSegs.length !== pathSegs.length) return false;
  for (let i = 0; i < patternSegs.length; i += 1) {
    if (patternSegs[i].startsWith(":")) continue;
    if (patternSegs[i] !== pathSegs[i]) return false;
  }
  return true;
}

function staticSegmentCount(pattern: string): number {
  return pathSegments(pattern).filter((segment) => !segment.startsWith(":"))
    .length;
}

export interface ResolvedReadEndpoint {
  route: ReadEndpointRoute;
  contract: ReadConsistencyContract;
}

/**
 * Resolve the declared consistency contract for a read endpoint.
 *
 * Static segments take precedence over `:param` segments so
 * `/api/campaigns/leaderboard` resolves to its own route instead of
 * `/api/campaigns/:id`. Returns `null` for undeclared endpoints.
 */
export function resolveReadConsistency(
  pathname: string,
  method: string = "GET",
): ResolvedReadEndpoint | null {
  const upperMethod = method.toUpperCase();
  const normalized = normalizeReadEndpointPath(pathname);
  let best: ReadEndpointRoute | null = null;
  let bestStatic = -1;
  for (const route of READ_ENDPOINT_ROUTES) {
    if (route.method !== upperMethod) continue;
    if (!patternMatches(route.pattern, normalized)) continue;
    const staticCount = staticSegmentCount(route.pattern);
    if (staticCount > bestStatic) {
      best = route;
      bestStatic = staticCount;
    }
  }
  if (!best) return null;
  return {
    route: { ...best },
    contract: { ...READ_CONSISTENCY_CONTRACTS[best.consistency] },
  };
}

/** Return a copy of the declared endpoint routing table. */
export function listReadEndpointRoutes(): ReadEndpointRoute[] {
  return READ_ENDPOINT_ROUTES.map((route) => ({ ...route }));
}

// ── Response metadata and headers ────────────────────────────────────────────

export interface ReadConsistencyMetadata {
  consistencyClass: ReadConsistencyClass;
  servedByReplica: boolean;
  region: string | null;
  lagMs: number | null;
  authoritative: boolean;
  settlementConfirmation: "confirmed" | "unconfirmed";
}

export const READ_CONSISTENCY_HEADERS = {
  consistencyClass: "X-Read-Consistency",
  servedByReplica: "X-Read-Served-By-Replica",
  region: "X-Read-Region",
  lagMs: "X-Read-Replica-Lag-Ms",
  authoritative: "X-Read-Authoritative",
  settlementConfirmation: "X-Settlement-Confirmation",
} as const;

export function buildReadConsistencyHeaders(
  metadata: ReadConsistencyMetadata,
): Record<string, string> {
  const headers: Record<string, string> = {
    [READ_CONSISTENCY_HEADERS.consistencyClass]: metadata.consistencyClass,
    [READ_CONSISTENCY_HEADERS.servedByReplica]: String(
      metadata.servedByReplica,
    ),
    [READ_CONSISTENCY_HEADERS.authoritative]: String(metadata.authoritative),
    [READ_CONSISTENCY_HEADERS.settlementConfirmation]:
      metadata.settlementConfirmation,
  };
  if (metadata.region) {
    headers[READ_CONSISTENCY_HEADERS.region] = metadata.region;
  }
  if (metadata.lagMs !== null) {
    headers[READ_CONSISTENCY_HEADERS.lagMs] = String(metadata.lagMs);
  }
  return headers;
}

// ── Settlement confirmation guard ────────────────────────────────────────────

export type SettlementStatus = "pending" | "confirmed" | "failed";

export interface SettlementStatusRecord {
  settlementId: string;
  status: SettlementStatus;
  confirmedAt: string | null;
}

export interface SettlementConsistencyDecision {
  ok: boolean;
  consistency: ReadConsistencyClass;
  servedByReplica?: boolean;
  region?: string | null;
  lagMs?: number | null;
  authoritative?: boolean;
  settlementConfirmation?: "confirmed" | "unconfirmed";
  reason?: string;
}

export interface SettlementStatusPresentation {
  settlementId: string;
  available: boolean;
  status: SettlementStatus | "unavailable";
  confirmedAt: string | null;
  confirmation: "confirmed" | "unconfirmed";
  authoritative: boolean;
  downgraded: boolean;
  consistencyClass: ReadConsistencyClass;
  servedByReplica: boolean;
  region: string | null;
  lagMs: number | null;
  reason: string | null;
}

/**
 * Present a settlement status under an explicit consistency decision.
 *
 * A `confirmed` settlement is downgraded to `pending` with `confirmedAt: null`
 * and `confirmation: "unconfirmed"` whenever the read was not served by the
 * authoritative primary with a confirming contract. This guarantees that stale
 * replicas and eventual reads are never represented as confirmed settlement.
 */
export function presentSettlementStatus(
  record: SettlementStatusRecord,
  decision: SettlementConsistencyDecision,
): SettlementStatusPresentation {
  if (!decision.ok) {
    return {
      settlementId: record.settlementId,
      available: false,
      status: "unavailable",
      confirmedAt: null,
      confirmation: "unconfirmed",
      authoritative: false,
      downgraded: false,
      consistencyClass: decision.consistency,
      servedByReplica: false,
      region: null,
      lagMs: null,
      reason: decision.reason ?? "read_unavailable",
    };
  }

  const servedByReplica = decision.servedByReplica === true;
  const canConfirm =
    decision.settlementConfirmation === "confirmed" &&
    decision.authoritative === true;

  const wasConfirmed = record.status === "confirmed";
  const downgraded = wasConfirmed && !canConfirm;
  const status: SettlementStatus = downgraded ? "pending" : record.status;

  let reason: string | null = null;
  if (downgraded) {
    if (servedByReplica) reason = "stale_replica";
    else if (decision.consistency === "eventual") reason = "eventual_read";
    else reason = "non_authoritative_read";
  }

  return {
    settlementId: record.settlementId,
    available: true,
    status,
    confirmedAt: downgraded ? null : record.confirmedAt,
    confirmation: canConfirm ? "confirmed" : "unconfirmed",
    authoritative: canConfirm,
    downgraded,
    consistencyClass: decision.consistency,
    servedByReplica,
    region: decision.region ?? null,
    lagMs: decision.lagMs ?? null,
    reason,
  };
}

/**
 * Pick the stricter of two consistency classes. Useful when a caller requests a
 * consistency guarantee and the route already requires a stricter one.
 */
export function stricterReadConsistency(
  a: ReadConsistencyClass,
  b: ReadConsistencyClass,
): ReadConsistencyClass {
  return CONSISTENCY_RANK[a] >= CONSISTENCY_RANK[b] ? a : b;
}

// ── Replica topology and failover routing ────────────────────────────────────

export type ReplicaRole = "primary" | "replica";

export interface ReadReplicaNode {
  /** Stable identifier. Used as the deterministic final tie-breaker. */
  id: string;
  region: string;
  role: ReplicaRole;
  healthy: boolean;
  /** Replication lag behind the primary in milliseconds. The primary is 0. */
  lagMs: number;
}

export interface ReadRoutingInput {
  pathname: string;
  method?: string;
  replicas: readonly ReadReplicaNode[];
  /** Preferred region; an eligible local replica is preferred when present. */
  preferredRegion?: string | null;
}

export type ReadRoutingFailureReason =
  | "unknown_endpoint"
  | "no_healthy_primary"
  | "no_eligible_replica";

export interface ReadRoutingDecision {
  ok: boolean;
  route: ReadEndpointRoute | null;
  contract: ReadConsistencyContract | null;
  target: ReadReplicaNode | null;
  consistencyClass: ReadConsistencyClass | null;
  metadata: ReadConsistencyMetadata | null;
  headers: Record<string, string>;
  reason: ReadRoutingFailureReason | null;
}

export interface WriteRoutingDecision {
  ok: boolean;
  target: ReadReplicaNode | null;
  authoritative: boolean;
  reason: "no_healthy_primary" | null;
}

function findHealthyPrimary(
  replicas: readonly ReadReplicaNode[],
): ReadReplicaNode | null {
  const primaries = replicas
    .filter((node) => node.role === "primary" && node.healthy)
    .sort((a, b) => a.id.localeCompare(b.id));
  return primaries[0] ?? null;
}

function selectReplica(
  replicas: readonly ReadReplicaNode[],
  options: { maxLagMs: number | null; preferredRegion: string | null },
): ReadReplicaNode | null {
  const candidates = replicas.filter(
    (node) =>
      node.role === "replica" &&
      node.healthy &&
      (options.maxLagMs === null || node.lagMs <= options.maxLagMs),
  );
  if (candidates.length === 0) return null;
  const preferred = options.preferredRegion;
  return candidates.sort((a, b) => {
    if (preferred) {
      const aLocal = a.region === preferred ? 0 : 1;
      const bLocal = b.region === preferred ? 0 : 1;
      if (aLocal !== bLocal) return aLocal - bLocal;
    }
    if (a.lagMs !== b.lagMs) return a.lagMs - b.lagMs;
    return a.id.localeCompare(b.id);
  })[0];
}

function failureHeaders(
  consistencyClass: ReadConsistencyClass,
): Record<string, string> {
  return {
    [READ_CONSISTENCY_HEADERS.consistencyClass]: consistencyClass,
    [READ_CONSISTENCY_HEADERS.servedByReplica]: "false",
    [READ_CONSISTENCY_HEADERS.authoritative]: "false",
    [READ_CONSISTENCY_HEADERS.settlementConfirmation]: "unconfirmed",
  };
}

/**
 * Route a read request to an eligible node under its declared consistency
 * contract.
 *
 *  - `strong` reads are served only by a healthy primary. If the primary is
 *    unavailable the read fails closed even when healthy replicas exist.
 *  - `bounded-stale` reads prefer a healthy replica within the contract's lag
 *    bound, then fall back to the healthy primary.
 *  - `eventual` reads prefer any healthy replica regardless of lag, then fall
 *    back to the healthy primary. Settlement confirmation is never granted.
 *
 * Eligible replicas prefer the caller's region, then the lowest lag, then the
 * lowest node id, so selection is deterministic.
 */
export function routeRead(input: ReadRoutingInput): ReadRoutingDecision {
  const method = (input.method ?? "GET").toUpperCase();
  const resolved = resolveReadConsistency(input.pathname, method);
  if (!resolved) {
    return {
      ok: false,
      route: null,
      contract: null,
      target: null,
      consistencyClass: null,
      metadata: null,
      headers: {},
      reason: "unknown_endpoint",
    };
  }

  const { route, contract } = resolved;
  const replicas = input.replicas ?? [];
  const preferredRegion = input.preferredRegion ?? null;
  const primary = findHealthyPrimary(replicas);

  let target: ReadReplicaNode | null = null;
  if (contract.class === "strong") {
    target = primary;
  } else if (contract.class === "bounded-stale") {
    target = selectReplica(replicas, {
      maxLagMs: contract.maxReplicaLagMs,
      preferredRegion,
    });
    if (!target && contract.fallbackToPrimary) target = primary;
  } else {
    target = selectReplica(replicas, {
      maxLagMs: null,
      preferredRegion,
    });
    if (!target && contract.fallbackToPrimary) target = primary;
  }

  if (!target) {
    const reason: ReadRoutingFailureReason =
      contract.class === "strong"
        ? "no_healthy_primary"
        : "no_eligible_replica";
    return {
      ok: false,
      route,
      contract,
      target: null,
      consistencyClass: contract.class,
      metadata: null,
      headers: failureHeaders(contract.class),
      reason,
    };
  }

  const servedByReplica = target.role === "replica";
  const authoritative = target.role === "primary";
  const settlementConfirmation: "confirmed" | "unconfirmed" =
    contract.settlementConfirmation === "authoritative-primary-only" &&
    authoritative
      ? "confirmed"
      : "unconfirmed";
  const metadata: ReadConsistencyMetadata = {
    consistencyClass: contract.class,
    servedByReplica,
    region: target.region,
    lagMs: servedByReplica ? target.lagMs : 0,
    authoritative,
    settlementConfirmation,
  };

  return {
    ok: true,
    route,
    contract,
    target: { ...target },
    consistencyClass: contract.class,
    metadata,
    headers: buildReadConsistencyHeaders(metadata),
    reason: null,
  };
}

/**
 * Route a write. Writes are always sent to the healthy authoritative primary
 * and never to a replica. When no healthy primary exists the write fails
 * closed; replicas are never promoted inside the read routing path.
 */
export function routeWrite(
  replicas: readonly ReadReplicaNode[],
): WriteRoutingDecision {
  const primary = findHealthyPrimary(replicas);
  if (!primary) {
    return {
      ok: false,
      target: null,
      authoritative: false,
      reason: "no_healthy_primary",
    };
  }
  return {
    ok: true,
    target: { ...primary },
    authoritative: true,
    reason: null,
  };
}

/** Convert a read routing decision into the settlement guard's decision shape. */
export function toSettlementConsistencyDecision(
  decision: ReadRoutingDecision,
): SettlementConsistencyDecision {
  if (!decision.ok || !decision.metadata || !decision.consistencyClass) {
    return {
      ok: false,
      consistency: decision.consistencyClass ?? "strong",
      reason: decision.reason ?? "read_unavailable",
    };
  }
  const metadata = decision.metadata;
  return {
    ok: true,
    consistency: decision.consistencyClass,
    servedByReplica: metadata.servedByReplica,
    region: metadata.region,
    lagMs: metadata.lagMs,
    authoritative: metadata.authoritative,
    settlementConfirmation: metadata.settlementConfirmation,
  };
}
