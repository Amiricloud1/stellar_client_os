import { describe, expect, it } from "vitest";
import {
  DEFAULT_BOUNDED_STALE_MAX_LAG_MS,
  READ_CONSISTENCY_CLASSES,
  READ_CONSISTENCY_CONTRACTS,
  READ_CONSISTENCY_HEADERS,
  buildReadConsistencyHeaders,
  getReadConsistencyContract,
  isReadConsistencyClass,
  listReadConsistencyContracts,
  listReadEndpointRoutes,
  normalizeReadEndpointPath,
  presentSettlementStatus,
  resolveReadConsistency,
  routeRead,
  routeWrite,
  stricterReadConsistency,
  toSettlementConsistencyDecision,
  type ReadReplicaNode,
} from "./read-consistency";
import type { SettlementStatusRecord } from "./read-consistency";

const primary: ReadReplicaNode = {
  id: "primary-1",
  region: "us-east",
  role: "primary",
  healthy: true,
  lagMs: 0,
};
const euReplica: ReadReplicaNode = {
  id: "replica-eu",
  region: "eu-west",
  role: "replica",
  healthy: true,
  lagMs: 120,
};
const apReplica: ReadReplicaNode = {
  id: "replica-ap",
  region: "ap-south",
  role: "replica",
  healthy: true,
  lagMs: 800,
};

const confirmedSettlement: SettlementStatusRecord = {
  settlementId: "settle-1",
  status: "confirmed",
  confirmedAt: "2026-12-20T00:00:00.000Z",
};

describe("read consistency contracts", () => {
  it("defines exactly strong, bounded-stale, and eventual classes", () => {
    expect(READ_CONSISTENCY_CLASSES).toEqual([
      "strong",
      "bounded-stale",
      "eventual",
    ]);
    expect(Object.keys(READ_CONSISTENCY_CONTRACTS).sort()).toEqual([
      "bounded-stale",
      "eventual",
      "strong",
    ]);
  });

  it("declares the expected guarantees for each class", () => {
    const strong = getReadConsistencyContract("strong");
    expect(strong.replicaReadsAllowed).toBe(false);
    expect(strong.maxReplicaLagMs).toBe(0);
    expect(strong.requiresAuthoritativePrimary).toBe(true);
    expect(strong.fallbackToPrimary).toBe(false);
    expect(strong.settlementConfirmation).toBe("authoritative-primary-only");

    const bounded = getReadConsistencyContract("bounded-stale");
    expect(bounded.replicaReadsAllowed).toBe(true);
    expect(bounded.maxReplicaLagMs).toBe(DEFAULT_BOUNDED_STALE_MAX_LAG_MS);
    expect(bounded.maxReplicaLagMs).toBe(5000);
    expect(bounded.fallbackToPrimary).toBe(true);
    expect(bounded.settlementConfirmation).toBe("authoritative-primary-only");

    const eventual = getReadConsistencyContract("eventual");
    expect(eventual.replicaReadsAllowed).toBe(true);
    expect(eventual.maxReplicaLagMs).toBeNull();
    expect(eventual.fallbackToPrimary).toBe(true);
    expect(eventual.settlementConfirmation).toBe("never");
  });

  it("returns defensive copies and rejects unknown classes", () => {
    const copy = getReadConsistencyContract("strong");
    copy.replicaReadsAllowed = true;
    expect(getReadConsistencyContract("strong").replicaReadsAllowed).toBe(false);
    expect(listReadConsistencyContracts()).toHaveLength(3);
    expect(() =>
      getReadConsistencyContract("linearized" as never),
    ).toThrow(/Unknown read consistency class/);
  });

  it("recognizes valid class strings only", () => {
    expect(isReadConsistencyClass("strong")).toBe(true);
    expect(isReadConsistencyClass("bounded-stale")).toBe(true);
    expect(isReadConsistencyClass("eventual")).toBe(true);
    expect(isReadConsistencyClass("eventually")).toBe(false);
    expect(isReadConsistencyClass(null)).toBe(false);
  });

  it("picks the stricter consistency class", () => {
    expect(stricterReadConsistency("eventual", "strong")).toBe("strong");
    expect(stricterReadConsistency("bounded-stale", "eventual")).toBe(
      "bounded-stale",
    );
    expect(stricterReadConsistency("strong", "strong")).toBe("strong");
  });
});

describe("endpoint routing table", () => {
  it("normalizes query strings, fragments, and trailing slashes", () => {
    expect(normalizeReadEndpointPath("/api/campaigns/?limit=10#top")).toBe(
      "/api/campaigns",
    );
    expect(normalizeReadEndpointPath("api/campaigns")).toBe("/api/campaigns");
    expect(normalizeReadEndpointPath("")).toBe("/");
  });

  it("routes balances and settlement status as strong", () => {
    expect(resolveReadConsistency("/api/carbon-credits/balances")?.contract.class).toBe(
      "strong",
    );
    expect(
      resolveReadConsistency("/api/carbon-credits/balances/GABC")?.route.pattern,
    ).toBe("/api/carbon-credits/balances/:address");
    expect(
      resolveReadConsistency("/api/settlements/settle-1/status")?.contract.class,
    ).toBe("strong");
    expect(
      resolveReadConsistency("/api/settlements/settle-1/status", "HEAD")
        ?.contract.class,
    ).toBe("strong");
  });

  it("routes campaign views as bounded-stale", () => {
    expect(resolveReadConsistency("/api/campaigns")?.contract.class).toBe(
      "bounded-stale",
    );
    expect(resolveReadConsistency("/api/campaigns/42")?.contract.class).toBe(
      "bounded-stale",
    );
    expect(
      resolveReadConsistency("/api/campaigns/42/progress")?.contract.class,
    ).toBe("bounded-stale");
    expect(
      resolveReadConsistency("/api/campaigns/42/analytics")?.contract.class,
    ).toBe("bounded-stale");
  });

  it("routes leaderboards and trending as eventual", () => {
    const leaderboard = resolveReadConsistency("/api/campaigns/leaderboard");
    expect(leaderboard?.contract.class).toBe("eventual");
    expect(leaderboard?.route.pattern).toBe("/api/campaigns/leaderboard");
    expect(
      resolveReadConsistency("/api/campaigns/impact-leaderboard")?.route
        .pattern,
    ).toBe("/api/campaigns/impact-leaderboard");
    expect(resolveReadConsistency("/api/campaigns/trending")?.contract.class).toBe(
      "eventual",
    );
  });

  it("does not resolve unknown routes or non-read methods", () => {
    expect(resolveReadConsistency("/api/campaigns", "POST")).toBeNull();
    expect(resolveReadConsistency("/api/unknown")).toBeNull();
    expect(listReadEndpointRoutes().length).toBeGreaterThan(0);
  });
});

describe("read routing and failover", () => {
  it("serves strong reads only from the healthy primary", () => {
    const decision = routeRead({
      pathname: "/api/carbon-credits/balances",
      replicas: [primary, euReplica],
      preferredRegion: "eu-west",
    });
    expect(decision.ok).toBe(true);
    expect(decision.target?.id).toBe("primary-1");
    expect(decision.metadata).toMatchObject({
      consistencyClass: "strong",
      servedByReplica: false,
      authoritative: true,
      settlementConfirmation: "confirmed",
      lagMs: 0,
    });
  });

  it("fails strong reads closed when the primary is unhealthy even with healthy replicas", () => {
    const decision = routeRead({
      pathname: "/api/settlements/settle-1/status",
      replicas: [{ ...primary, healthy: false }, euReplica],
    });
    expect(decision.ok).toBe(false);
    expect(decision.target).toBeNull();
    expect(decision.reason).toBe("no_healthy_primary");
    expect(decision.headers[READ_CONSISTENCY_HEADERS.authoritative]).toBe(
      "false",
    );
    expect(
      decision.headers[READ_CONSISTENCY_HEADERS.settlementConfirmation],
    ).toBe("unconfirmed");
  });

  it("serves bounded-stale reads from a replica within the lag bound", () => {
    const decision = routeRead({
      pathname: "/api/campaigns/42",
      replicas: [primary, euReplica],
    });
    expect(decision.ok).toBe(true);
    expect(decision.target?.id).toBe("replica-eu");
    expect(decision.metadata).toMatchObject({
      servedByReplica: true,
      authoritative: false,
      settlementConfirmation: "unconfirmed",
      lagMs: 120,
    });
  });

  it("accepts a replica exactly at the bounded-stale lag boundary", () => {
    const boundaryReplica: ReadReplicaNode = {
      ...euReplica,
      lagMs: DEFAULT_BOUNDED_STALE_MAX_LAG_MS,
    };
    const decision = routeRead({
      pathname: "/api/campaigns",
      replicas: [primary, boundaryReplica],
    });
    expect(decision.ok).toBe(true);
    expect(decision.target?.id).toBe("replica-eu");
  });

  it("falls back to the primary when every replica exceeds the lag bound", () => {
    const staleReplica: ReadReplicaNode = {
      ...euReplica,
      lagMs: DEFAULT_BOUNDED_STALE_MAX_LAG_MS + 1,
    };
    const decision = routeRead({
      pathname: "/api/campaigns",
      replicas: [primary, staleReplica],
    });
    expect(decision.ok).toBe(true);
    expect(decision.target?.id).toBe("primary-1");
    expect(decision.metadata?.authoritative).toBe(true);
    expect(decision.metadata?.servedByReplica).toBe(false);
  });

  it("prefers the caller's region, then the lowest lag, then the node id", () => {
    const localSlow: ReadReplicaNode = {
      ...euReplica,
      id: "replica-eu",
      region: "eu-west",
      lagMs: 400,
    };
    const localFast: ReadReplicaNode = {
      ...apReplica,
      id: "replica-eu-2",
      region: "eu-west",
      lagMs: 50,
    };
    const preferred = routeRead({
      pathname: "/api/campaigns",
      replicas: [primary, localSlow, apReplica, localFast],
      preferredRegion: "eu-west",
    });
    expect(preferred.target?.id).toBe("replica-eu-2");

    const tieA: ReadReplicaNode = { ...euReplica, id: "replica-a", lagMs: 100 };
    const tieB: ReadReplicaNode = { ...euReplica, id: "replica-b", lagMs: 100 };
    const deterministic = routeRead({
      pathname: "/api/campaigns",
      replicas: [primary, tieB, tieA],
    });
    expect(deterministic.target?.id).toBe("replica-a");
  });

  it("fails non-strong reads when no replica is eligible and the primary is down", () => {
    const decision = routeRead({
      pathname: "/api/campaigns",
      replicas: [
        { ...primary, healthy: false },
        { ...euReplica, lagMs: 60_000 },
      ],
    });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toBe("no_eligible_replica");
  });

  it("serves eventual reads from any healthy replica regardless of lag", () => {
    const veryStale: ReadReplicaNode = { ...apReplica, lagMs: 3_600_000 };
    const decision = routeRead({
      pathname: "/api/campaigns/leaderboard",
      replicas: [primary, veryStale],
    });
    expect(decision.ok).toBe(true);
    expect(decision.target?.id).toBe("replica-ap");
    expect(decision.metadata).toMatchObject({
      consistencyClass: "eventual",
      servedByReplica: true,
      authoritative: false,
      settlementConfirmation: "unconfirmed",
    });
  });

  it("never grants settlement confirmation for eventual reads, even from primary", () => {
    const decision = routeRead({
      pathname: "/api/campaigns/leaderboard",
      replicas: [primary],
    });
    expect(decision.ok).toBe(true);
    expect(decision.target?.id).toBe("primary-1");
    expect(decision.metadata?.authoritative).toBe(true);
    expect(decision.metadata?.settlementConfirmation).toBe("unconfirmed");
  });

  it("skips unhealthy replicas and fails closed on unknown endpoints", () => {
    const unhealthy = routeRead({
      pathname: "/api/campaigns/leaderboard",
      replicas: [primary, { ...euReplica, healthy: false }],
    });
    expect(unhealthy.target?.id).toBe("primary-1");

    const unknown = routeRead({
      pathname: "/api/not-declared",
      replicas: [primary],
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.reason).toBe("unknown_endpoint");
    expect(unknown.headers).toEqual({});
  });

  it("always routes writes to the healthy primary and never to a replica", () => {
    const write = routeWrite([primary, euReplica]);
    expect(write.ok).toBe(true);
    expect(write.target?.id).toBe("primary-1");
    expect(write.authoritative).toBe(true);

    const failover = routeWrite([{ ...primary, healthy: false }, euReplica]);
    expect(failover.ok).toBe(false);
    expect(failover.target).toBeNull();
    expect(failover.authoritative).toBe(false);
    expect(failover.reason).toBe("no_healthy_primary");
  });
});

describe("settlement presentation under stale replicas", () => {
  it("confirms settlement only on an authoritative strong primary read", () => {
    const decision = routeRead({
      pathname: "/api/settlements/settle-1/status",
      replicas: [primary, euReplica],
    });
    const presentation = presentSettlementStatus(
      confirmedSettlement,
      toSettlementConsistencyDecision(decision),
    );
    expect(presentation).toMatchObject({
      status: "confirmed",
      confirmedAt: "2026-12-20T00:00:00.000Z",
      confirmation: "confirmed",
      authoritative: true,
      downgraded: false,
      servedByReplica: false,
      reason: null,
    });
  });

  it("never represents a stale replica read as confirmed settlement", () => {
    const decision = routeRead({
      pathname: "/api/campaigns",
      replicas: [primary, euReplica],
    });
    expect(decision.target?.role).toBe("replica");
    const presentation = presentSettlementStatus(
      confirmedSettlement,
      toSettlementConsistencyDecision(decision),
    );
    expect(presentation).toMatchObject({
      status: "pending",
      confirmedAt: null,
      confirmation: "unconfirmed",
      authoritative: false,
      downgraded: true,
      servedByReplica: true,
      reason: "stale_replica",
    });
  });

  it("never represents an eventual read as confirmed settlement", () => {
    const decision = routeRead({
      pathname: "/api/campaigns/leaderboard",
      replicas: [primary],
    });
    const presentation = presentSettlementStatus(
      confirmedSettlement,
      toSettlementConsistencyDecision(decision),
    );
    expect(presentation).toMatchObject({
      status: "pending",
      confirmedAt: null,
      confirmation: "unconfirmed",
      authoritative: false,
      downgraded: true,
      reason: "eventual_read",
    });
  });

  it("reports settlement as unavailable when routing fails closed", () => {
    const decision = routeRead({
      pathname: "/api/settlements/settle-1/status",
      replicas: [{ ...primary, healthy: false }, euReplica],
    });
    const presentation = presentSettlementStatus(
      confirmedSettlement,
      toSettlementConsistencyDecision(decision),
    );
    expect(presentation).toMatchObject({
      available: false,
      status: "unavailable",
      confirmedAt: null,
      confirmation: "unconfirmed",
      authoritative: false,
      reason: "no_healthy_primary",
    });
  });

  it("does not downgrade non-confirmed settlement records", () => {
    const decision = routeRead({
      pathname: "/api/settlements/settle-1/status",
      replicas: [primary],
    });
    const presentation = presentSettlementStatus(
      { settlementId: "settle-2", status: "failed", confirmedAt: null },
      toSettlementConsistencyDecision(decision),
    );
    expect(presentation.status).toBe("failed");
    expect(presentation.downgraded).toBe(false);
    expect(presentation.confirmation).toBe("confirmed");
  });
});

describe("read consistency headers", () => {
  it("emits class, authority, and settlement headers with optional region and lag", () => {
    const headers = buildReadConsistencyHeaders({
      consistencyClass: "bounded-stale",
      servedByReplica: true,
      region: "eu-west",
      lagMs: 120,
      authoritative: false,
      settlementConfirmation: "unconfirmed",
    });
    expect(headers).toEqual({
      [READ_CONSISTENCY_HEADERS.consistencyClass]: "bounded-stale",
      [READ_CONSISTENCY_HEADERS.servedByReplica]: "true",
      [READ_CONSISTENCY_HEADERS.region]: "eu-west",
      [READ_CONSISTENCY_HEADERS.lagMs]: "120",
      [READ_CONSISTENCY_HEADERS.authoritative]: "false",
      [READ_CONSISTENCY_HEADERS.settlementConfirmation]: "unconfirmed",
    });
  });

  it("omits region and lag headers when absent", () => {
    const headers = buildReadConsistencyHeaders({
      consistencyClass: "strong",
      servedByReplica: false,
      region: null,
      lagMs: null,
      authoritative: true,
      settlementConfirmation: "confirmed",
    });
    expect(headers).not.toHaveProperty(READ_CONSISTENCY_HEADERS.region);
    expect(headers).not.toHaveProperty(READ_CONSISTENCY_HEADERS.lagMs);
  });
});
