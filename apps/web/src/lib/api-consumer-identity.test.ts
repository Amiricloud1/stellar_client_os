import { describe, expect, it } from "vitest";
import { createHash } from "crypto";
import {
  API_CONSUMER_TOKEN_PREFIX,
  ApiConsumerError,
  ApiConsumerRegistry,
  DEFAULT_ROTATION_OVERLAP_MS,
  DEFAULT_TOKEN_TTL_MS,
  formatApiConsumerToken,
  hashApiConsumerToken,
  parseApiConsumerToken,
  toPublicTokenMetadata,
  verifyApiConsumerTokenHash,
  type ApiConsumerScope,
  type IssueTokenInput,
} from "./api-consumer-identity";

const OWNER = "partner@example.org";

function makeRegistry(start = 1_700_000_000_000) {
  let now = start;
  let sequence = 0;
  let tokenSequence = 0;
  const registry = new ApiConsumerRegistry({
    now: () => now,
    generateId: (prefix) => {
      sequence += 1;
      return `${prefix}_${sequence}`;
    },
    generateToken: () => {
      tokenSequence += 1;
      return {
        tokenId: `tok${tokenSequence}`,
        secret: `secret${tokenSequence}-abcdefghijklmnop`,
      };
    },
  });
  return {
    registry,
    clock: {
      now: () => now,
      set: (value: number) => {
        now = value;
      },
      advance: (ms: number) => {
        now += ms;
      },
    },
  };
}

function createIdentity(registry: ApiConsumerRegistry) {
  return registry.createIdentity({
    owner: OWNER,
    name: "Partner integration",
    actor: "admin-1",
  });
}

function issue(
  registry: ApiConsumerRegistry,
  consumerId: string,
  overrides: Partial<IssueTokenInput> = {},
) {
  return registry.issueToken({
    consumerId,
    actor: "admin-1",
    scopes: ["campaigns:read", "donations:read"],
    networks: ["testnet"],
    rateClass: "pro",
    ...overrides,
  });
}

describe("api consumer token helpers", () => {
  it("formats, parses, hashes, and verifies tokens deterministically", () => {
    const token = formatApiConsumerToken(
      "tok1",
      "secret1-abcdefghijklmnop",
    );
    expect(token.startsWith(`${API_CONSUMER_TOKEN_PREFIX}_tok1_`)).toBe(true);
    expect(parseApiConsumerToken(token)).toEqual({
      tokenId: "tok1",
      secret: "secret1-abcdefghijklmnop",
    });
    expect(parseApiConsumerToken("not-a-token")).toBeNull();
    expect(parseApiConsumerToken("fca_")).toBeNull();
    expect(parseApiConsumerToken("fca_tok1_short")).toBeNull();
    expect(parseApiConsumerToken("fca_bad id_abcdefghijklmnop")).toBeNull();

    const hash = hashApiConsumerToken(token);
    expect(hash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(hash).toHaveLength(64);
    expect(verifyApiConsumerTokenHash(token, hash)).toBe(true);
    expect(verifyApiConsumerTokenHash("fca_other_token", hash)).toBe(false);
    expect(verifyApiConsumerTokenHash(token, "not-hex")).toBe(false);
  });
});

describe("api consumer identities", () => {
  it("issues scoped tokens and stores only verifier-safe material", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id, {
      expiresAt: clock.now() + 10_000,
      label: "production",
    });

    expect(issued.token.startsWith(`${API_CONSUMER_TOKEN_PREFIX}_`)).toBe(true);
    expect(issued.record.owner).toBe(OWNER);
    expect(issued.record.scopes).toEqual(["campaigns:read", "donations:read"]);
    expect(issued.record.networks).toEqual(["testnet"]);
    expect(issued.record.rateClass).toBe("pro");
    expect(issued.record.expiresAt).toBe(clock.now() + 10_000);
    expect(issued.record.rotationOf).toBeNull();
    expect(issued.record.revokedAt).toBeNull();

    // Only the SHA-256 verifier hash and display prefix are stored.
    expect(issued.record.verifierHash).toBe(hashApiConsumerToken(issued.token));
    expect(issued.record.verifierHash).not.toContain(issued.token);
    expect(issued.record.tokenPrefix).toBe(issued.token.slice(0, 12));
    expect(issued.metadata).not.toHaveProperty("verifierHash");

    const snapshot = registry.toVerifierSafeSnapshot();
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(issued.token);
    expect(serialized).not.toContain("secret1-abcdefghijklmnop");
    expect(snapshot.identities[0].rotationHistory).toHaveLength(1);
    expect(snapshot.identities[0].rotationHistory[0]).toMatchObject({
      tokenId: issued.record.id,
      action: "issued",
      actor: "admin-1",
    });
    expect(
      toPublicTokenMetadata(issued.record),
    ).not.toHaveProperty("verifierHash");
  });

  it("uses the default TTL when no expiry is supplied", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id);
    expect(issued.record.expiresAt).toBe(clock.now() + DEFAULT_TOKEN_TTL_MS);
  });

  it("rejects invalid identity and token inputs", () => {
    const { registry, clock } = makeRegistry();
    expect(() =>
      registry.createIdentity({ owner: "", name: "x", actor: "admin" }),
    ).toThrowError(ApiConsumerError);
    expect(() =>
      registry.createIdentity({ owner: "o", name: " ", actor: "admin" }),
    ).toThrowError(ApiConsumerError);
    expect(() =>
      registry.createIdentity({ owner: "o", name: "n", actor: " " }),
    ).toThrowError(ApiConsumerError);

    const identity = createIdentity(registry);
    expect(() =>
      issue(registry, "missing", {}),
    ).toThrowError(/not found/);
    expect(() =>
      issue(registry, identity.id, { scopes: ["unknown:scope" as ApiConsumerScope] }),
    ).toThrowError(/Unsupported scope/);
    expect(() =>
      issue(registry, identity.id, { scopes: [] }),
    ).toThrowError(/At least one/);
    expect(() =>
      registry.issueToken({
        consumerId: identity.id,
        actor: "admin",
        scopes: ["campaigns:read"],
        networks: [],
        rateClass: "pro",
      }),
    ).toThrowError(/At least one network/);
    expect(() =>
      issue(registry, identity.id, { rateClass: "free" as never }),
    ).toThrowError(/Unsupported rate class/);
    expect(() =>
      issue(registry, identity.id, { expiresAt: clock.now() }),
    ).toThrowError(/future/);
    expect(() =>
      issue(registry, identity.id, { expiresAt: clock.now() - 1 }),
    ).toThrowError(/future/);
    expect(() =>
      issue(registry, identity.id, { expiresAt: -1 }),
    ).toThrowError(/positive integer/);
    expect(() =>
      issue(registry, identity.id, { ttlMs: 0 }),
    ).toThrowError(/positive integer/);
  });

  it("disables identities and rejects further issuance and authentication", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id, {
      expiresAt: clock.now() + 10_000,
    });
    const disabled = registry.disableIdentity({
      consumerId: identity.id,
      actor: "admin-1",
      reason: "contract ended",
    });
    expect(disabled.status).toBe("disabled");
    expect(() => issue(registry, identity.id, {})).toThrowError(/disabled/);

    const result = registry.authenticate({ token: issued.token });
    expect(result).toMatchObject({ ok: false, reason: "identity_disabled" });
  });
});

describe("api consumer scope enforcement", () => {
  it("allows only granted scopes and reports every missing scope", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id, {
      scopes: ["campaigns:read"],
      expiresAt: clock.now() + 10_000,
    });

    const allowed = registry.authenticate({
      token: issued.token,
      scope: "campaigns:read",
    });
    expect(allowed.ok).toBe(true);

    const denied = registry.authenticate({
      token: issued.token,
      requiredScopes: ["campaigns:read", "campaigns:write"],
    });
    expect(denied).toMatchObject({
      ok: false,
      reason: "scope_not_allowed",
      missingScopes: ["campaigns:write"],
    });

    // No required scope means token-level authentication only.
    expect(registry.authenticate({ token: issued.token }).ok).toBe(true);
  });

  it("enforces network restrictions", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id, {
      networks: ["testnet"],
      expiresAt: clock.now() + 10_000,
    });

    expect(
      registry.authenticate({ token: issued.token, network: "testnet" }).ok,
    ).toBe(true);
    expect(
      registry.authenticate({ token: issued.token, network: "mainnet" }),
    ).toMatchObject({
      ok: false,
      reason: "network_not_allowed",
      allowedNetworks: ["testnet"],
    });
  });

  it("rejects missing, malformed, unknown, and tampered tokens", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id, {
      expiresAt: clock.now() + 10_000,
    });

    expect(registry.authenticate({ token: null })).toMatchObject({
      ok: false,
      reason: "missing_token",
    });
    expect(registry.authenticate({ token: "garbage" })).toMatchObject({
      ok: false,
      reason: "malformed_token",
    });
    expect(
      registry.authenticate({
        token: formatApiConsumerToken("unknown", "abcdefghijklmnopqrstuvwx"),
      }),
    ).toMatchObject({ ok: false, reason: "invalid_token" });
    expect(
      registry.authenticate({
        token: `${issued.token}tampered`,
      }),
    ).toMatchObject({ ok: false, reason: "invalid_token" });
  });
});

describe("api consumer expiry and revocation", () => {
  it("rejects tokens at the exact expiry boundary and one ms later", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id, {
      expiresAt: clock.now() + 1_000,
    });

    clock.advance(999);
    expect(registry.authenticate({ token: issued.token }).ok).toBe(true);

    clock.advance(1); // now == expiresAt
    expect(registry.authenticate({ token: issued.token })).toMatchObject({
      ok: false,
      reason: "token_expired",
    });
  });

  it("revokes immediately with zero latency", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id, {
      expiresAt: clock.now() + 10_000,
    });
    expect(registry.authenticate({ token: issued.token }).ok).toBe(true);

    const revoked = registry.revokeToken({
      tokenId: issued.record.id,
      actor: "admin-2",
      reason: "incident",
    });
    expect(revoked.revokedAt).toBe(clock.now());

    // Same clock instant as revocation: must already be rejected.
    expect(registry.authenticate({ token: issued.token })).toMatchObject({
      ok: false,
      reason: "token_revoked",
    });

    // Revocation is idempotent and does not duplicate history.
    const again = registry.revokeToken({
      tokenId: issued.record.id,
      actor: "admin-2",
    });
    expect(again.revokedAt).toBe(revoked.revokedAt);
    expect(
      registry
        .getRotationHistory(identity.id)
        .filter((entry) => entry.action === "revoked"),
    ).toHaveLength(1);

    expect(() =>
      registry.revokeToken({ tokenId: "missing", actor: "admin" }),
    ).toThrowError(/not found/);
  });
});

describe("api consumer token rotation overlap", () => {
  it("keeps the old token valid during overlap and rejects it at the boundary", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const oldToken = issue(registry, identity.id, {
      scopes: ["campaigns:read"],
      expiresAt: clock.now() + 100_000,
    });

    clock.set(clock.now() + 1_000);
    const rotated = registry.rotateToken({
      tokenId: oldToken.record.id,
      actor: "admin-1",
      overlapMs: 5_000,
      reason: "routine rotation",
    });

    // New token works immediately and carries the rotation link.
    expect(rotated.record.rotationOf).toBe(oldToken.record.id);
    expect(rotated.token).not.toBe(oldToken.token);
    expect(registry.authenticate({ token: rotated.token }).ok).toBe(true);

    // Old token remains valid during the overlap window.
    clock.advance(4_999); // 1 ms before overlap end (t + 5000)
    expect(registry.authenticate({ token: oldToken.token }).ok).toBe(true);

    // At the exact overlap boundary the old token is rejected.
    clock.advance(1);
    expect(registry.authenticate({ token: oldToken.token })).toMatchObject({
      ok: false,
      reason: "rotation_overlap_expired",
    });
    expect(registry.authenticate({ token: rotated.token }).ok).toBe(true);

    const oldRecord = registry.getToken(oldToken.record.id);
    expect(oldRecord?.replacedBy).toBe(rotated.record.id);
    expect(oldRecord?.overlapValidUntil).toBe(oldToken.record.issuedAt + 6_000);

    const history = registry.getRotationHistory(identity.id);
    expect(history.some((entry) => entry.action === "rotated")).toBe(true);
    expect(history.find((entry) => entry.action === "rotated")).toMatchObject({
      tokenId: oldToken.record.id,
      previousTokenId: oldToken.record.id,
      replacementTokenId: rotated.record.id,
      actor: "admin-1",
      reason: "routine rotation",
    });
  });

  it("uses default overlap and caps overlap at the old token's expiry", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const oldToken = issue(registry, identity.id, {
      expiresAt: clock.now() + 2_000,
    });

    clock.advance(1_000);
    const rotated = registry.rotateToken({
      tokenId: oldToken.record.id,
      actor: "admin-1",
    });
    const oldRecord = registry.getToken(oldToken.record.id);
    expect(oldRecord?.overlapValidUntil).toBe(clock.now() - 1_000 + 2_000);
    expect(rotated.record.expiresAt).toBe(
      clock.now() + (oldToken.record.expiresAt - oldToken.record.issuedAt),
    );
    expect(DEFAULT_ROTATION_OVERLAP_MS).toBeGreaterThan(0);

    // Old token expires before the overlap would otherwise end.
    clock.advance(1_000); // now == old expiresAt
    expect(registry.authenticate({ token: oldToken.token })).toMatchObject({
      ok: false,
      reason: "token_expired",
    });
  });

  it("allows narrowing scopes on rotation and rejects double rotation", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const oldToken = issue(registry, identity.id, {
      scopes: ["campaigns:read", "campaigns:write"],
      expiresAt: clock.now() + 100_000,
    });
    const rotated = registry.rotateToken({
      tokenId: oldToken.record.id,
      actor: "admin-1",
      scopes: ["campaigns:read"],
      overlapMs: 0,
    });
    expect(rotated.record.scopes).toEqual(["campaigns:read"]);
    expect(
      registry.authenticate({
        token: rotated.token,
        scope: "campaigns:write",
      }),
    ).toMatchObject({ ok: false, reason: "scope_not_allowed" });

    // overlapMs: 0 invalidates the old token at the same instant.
    expect(registry.authenticate({ token: oldToken.token })).toMatchObject({
      ok: false,
      reason: "rotation_overlap_expired",
    });
    expect(() =>
      registry.rotateToken({
        tokenId: oldToken.record.id,
        actor: "admin-1",
      }),
    ).toThrowError(/already been rotated/);
    expect(() =>
      registry.rotateToken({
        tokenId: oldToken.record.id,
        actor: "admin-1",
        overlapMs: -1,
      }),
    ).toThrowError(/already been rotated/);
    expect(() =>
      registry.rotateToken({
        tokenId: "missing",
        actor: "admin-1",
      }),
    ).toThrowError(/not found/);
  });

  it("validates overlap bounds and rejects rotating a revoked token", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const tokenA = issue(registry, identity.id, {
      expiresAt: clock.now() + 100_000,
    });
    const tokenB = issue(registry, identity.id, {
      expiresAt: clock.now() + 100_000,
    });
    expect(() =>
      registry.rotateToken({
        tokenId: tokenA.record.id,
        actor: "admin",
        overlapMs: -1,
      }),
    ).toThrowError(/Rotation overlap/);
    expect(() =>
      registry.rotateToken({
        tokenId: tokenA.record.id,
        actor: "admin",
        overlapMs: 31 * 24 * 60 * 60 * 1000,
      }),
    ).toThrowError(/Rotation overlap/);

    registry.revokeToken({ tokenId: tokenB.record.id, actor: "admin" });
    expect(() =>
      registry.rotateToken({
        tokenId: tokenB.record.id,
        actor: "admin",
      }),
    ).toThrowError(/revoked token/);
  });
});

describe("api consumer audit attribution", () => {
  it("attributes issuance, rotation, revocation, and authorized requests", () => {
    const { registry, clock } = makeRegistry();
    const identity = createIdentity(registry);
    const issued = issue(registry, identity.id, {
      expiresAt: clock.now() + 10_000,
    });
    clock.advance(500);
    const rotated = registry.rotateToken({
      tokenId: issued.record.id,
      actor: "admin-2",
      overlapMs: 1_000,
    });
    registry.authenticate({
      token: rotated.token,
      scope: "campaigns:read",
      requestId: "req-1",
    });
    registry.revokeToken({
      tokenId: rotated.record.id,
      actor: "admin-3",
      reason: "offboarded",
    });
    registry.authenticate({
      token: rotated.token,
      scope: "campaigns:read",
      requestId: "req-2",
      actor: "partner-service",
    });

    const audit = registry.getAuditEntries();
    const actions = audit.map((entry) => entry.action);
    expect(actions).toEqual([
      "identity_created",
      "token_issued",
      "token_rotated",
      "request_authorized",
      "token_revoked",
      "request_denied",
    ]);

    const authorized = audit.find(
      (entry) => entry.action === "request_authorized",
    );
    expect(authorized).toMatchObject({
      actor: OWNER,
      consumerId: identity.id,
      owner: OWNER,
      tokenId: rotated.record.id,
      requestId: "req-1",
      metadata: { requestedScope: "campaigns:read", rateClass: "pro" },
    });

    const denied = audit.find((entry) => entry.action === "request_denied");
    expect(denied).toMatchObject({
      actor: "partner-service",
      consumerId: identity.id,
      owner: OWNER,
      tokenId: rotated.record.id,
      reason: "token_revoked",
      requestId: "req-2",
    });

    const rotatedEntry = audit.find((entry) => entry.action === "token_rotated");
    expect(rotatedEntry).toMatchObject({
      actor: "admin-2",
      consumerId: identity.id,
      owner: OWNER,
      tokenId: issued.record.id,
      metadata: {
        previousTokenId: issued.record.id,
        replacementTokenId: rotated.record.id,
        overlapMs: 1_000,
      },
    });

    const revokedEntry = audit.find((entry) => entry.action === "token_revoked");
    expect(revokedEntry).toMatchObject({
      actor: "admin-3",
      reason: "offboarded",
    });

    // No audit entry may contain plaintext token material.
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain(issued.token);
    expect(serialized).not.toContain(rotated.token);
    expect(serialized).not.toContain("abcdefghijklmnop");
  });

  it("attributes denied requests even when no token matches", () => {
    const { registry } = makeRegistry();
    const result = registry.authenticate({
      token: "fca_unknown_abcdefghijklmnopqrstuvwx",
      requestId: "req-unknown",
      actor: "gateway",
    });
    expect(result).toMatchObject({ ok: false, reason: "invalid_token" });
    const entry = registry.getAuditEntries().at(-1);
    expect(entry).toMatchObject({
      action: "request_denied",
      actor: "gateway",
      consumerId: null,
      owner: null,
      tokenId: "unknown",
      reason: "invalid_token",
      requestId: "req-unknown",
    });
  });
});
