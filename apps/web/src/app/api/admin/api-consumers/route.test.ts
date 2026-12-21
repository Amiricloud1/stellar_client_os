import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { ApiConsumerRegistry, setApiConsumerRegistry } from "@/lib/api-consumer-identity";
import { GET, POST } from "./route";

const KEY = "test-admin-key";
const AUTH = { authorization: `Bearer ${KEY}` };

let now = 1_700_000_000_000;
let sequence = 0;
let tokenSequence = 0;

function makeRegistry() {
  return new ApiConsumerRegistry({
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
}

function post(body: unknown, headers: Record<string, string> = AUTH) {
  return POST(
    new NextRequest("http://test/api/admin/api-consumers", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

function get(headers: Record<string, string> = AUTH) {
  return GET(
    new NextRequest("http://test/api/admin/api-consumers", { headers }),
  );
}

beforeEach(() => {
  now = 1_700_000_000_000;
  sequence = 0;
  tokenSequence = 0;
  vi.stubEnv("ADMIN_API_KEY", KEY);
  setApiConsumerRegistry(makeRegistry());
});

afterEach(() => {
  vi.unstubAllEnvs();
  setApiConsumerRegistry(null);
});

describe("GET /api/admin/api-consumers", () => {
  it("requires the admin key and fails closed when unset", async () => {
    expect((await get({})).status).toBe(401);
    expect((await get({ authorization: "Bearer wrong" })).status).toBe(401);
    vi.stubEnv("ADMIN_API_KEY", "");
    expect((await get()).status).toBe(503);
  });

  it("lists identities and verifier-safe token metadata only", async () => {
    const created = await post({
      action: "create_identity",
      owner: "partner@example.org",
      name: "Partner",
      actor: "admin-1",
    });
    const identity = (await created.json()).data.identity;
    const issued = await post({
      action: "issue_token",
      consumerId: identity.id,
      actor: "admin-1",
      scopes: ["campaigns:read"],
      networks: ["testnet"],
      rateClass: "basic",
      ttlMs: 60_000,
    });
    const token = (await issued.json()).data.token;

    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0",
    );
    const body = await response.json();
    const returned = body.data.identities[0];
    expect(returned).toMatchObject({
      owner: "partner@example.org",
      name: "Partner",
      status: "active",
    });
    expect(returned.tokens).toHaveLength(1);
    expect(returned.tokens[0]).toMatchObject({
      scopes: ["campaigns:read"],
      networks: ["testnet"],
      rateClass: "basic",
      owner: "partner@example.org",
      expiresAt: now + 60_000,
    });
    expect(returned.tokens[0]).not.toHaveProperty("verifierHash");
    expect(JSON.stringify(body)).not.toContain(token);
  });
});

describe("POST /api/admin/api-consumers", () => {
  it("rejects unauthenticated and malformed requests", async () => {
    expect((await post({}, {})).status).toBe(401);
    expect((await post("{not json")).status).toBe(400);
    expect((await post({ action: "unknown" })).status).toBe(400);
    expect(
      (
        await post({
          action: "create_identity",
          owner: "partner",
          name: "Partner",
          actor: "admin",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await post({
          action: "issue_token",
          consumerId: "missing",
          actor: "admin",
          scopes: ["campaigns:read"],
          networks: ["testnet"],
          rateClass: "basic",
        })
      ).status,
    ).toBe(404);
  });

  it("issues, rotates, and revokes scoped tokens with one-time plaintext", async () => {
    const createResponse = await post({
      action: "create_identity",
      owner: "partner@example.org",
      name: "Partner",
      actor: "admin-1",
    });
    const identity = (await createResponse.json()).data.identity;

    const issueResponse = await post({
      action: "issue_token",
      consumerId: identity.id,
      actor: "admin-1",
      scopes: ["campaigns:read", "donations:read"],
      networks: ["testnet"],
      rateClass: "pro",
      ttlMs: 100_000,
      label: "primary",
    });
    expect(issueResponse.status).toBe(201);
    expect(issueResponse.headers.get("cache-control")).toBe(
      "private, no-store, max-age=0",
    );
    const issued = (await issueResponse.json()).data;
    expect(issued.token).toMatch(/^fca_tok\d+_/);
    expect(issued.tokenMetadata).not.toHaveProperty("verifierHash");
    expect(issued.tokenMetadata).toMatchObject({
      owner: "partner@example.org",
      scopes: ["campaigns:read", "donations:read"],
      networks: ["testnet"],
      rateClass: "pro",
    });

    now += 1_000;
    const rotateResponse = await post({
      action: "rotate_token",
      tokenId: issued.tokenMetadata.id,
      actor: "admin-2",
      overlapMs: 5_000,
      scopes: ["campaigns:read"],
      reason: "rotation",
    });
    expect(rotateResponse.status).toBe(201);
    const rotated = (await rotateResponse.json()).data;
    expect(rotated.token).not.toBe(issued.token);
    expect(rotated.tokenMetadata.rotationOf).toBe(issued.tokenMetadata.id);
    expect(rotated.tokenMetadata.scopes).toEqual(["campaigns:read"]);

    const revokeResponse = await post({
      action: "revoke_token",
      tokenId: rotated.tokenMetadata.id,
      actor: "admin-3",
      reason: "offboarded",
    });
    expect(revokeResponse.status).toBe(200);
    const revoked = (await revokeResponse.json()).data;
    expect(revoked.tokenMetadata.revokedAt).toBe(now);
    expect(revoked.tokenMetadata.revocationReason).toBe("offboarded");
    expect(revoked.identity.rotationHistory.map((entry: { action: string }) => entry.action)).toEqual([
      "issued",
      "rotated",
      "revoked",
    ]);

    const disableResponse = await post({
      action: "disable_identity",
      consumerId: identity.id,
      actor: "admin-3",
      reason: "contract ended",
    });
    expect(disableResponse.status).toBe(200);
    expect((await disableResponse.json()).data.identity.status).toBe("disabled");
  });

  it("maps validation and conflict errors to explicit statuses", async () => {
    const identity = (
      await (
        await post({
          action: "create_identity",
          owner: "partner",
          name: "Partner",
          actor: "admin",
        })
      ).json()
    ).data.identity;

    expect(
      (
        await post({
          action: "issue_token",
          consumerId: identity.id,
          actor: "admin",
          scopes: [],
          networks: ["testnet"],
          rateClass: "basic",
        })
      ).status,
    ).toBe(400);

    const issued = (
      await (
        await post({
          action: "issue_token",
          consumerId: identity.id,
          actor: "admin",
          scopes: ["campaigns:read"],
          networks: ["testnet"],
          rateClass: "basic",
          ttlMs: 10_000,
        })
      ).json()
    ).data;
    const rotated = (
      await (
        await post({
          action: "rotate_token",
          tokenId: issued.tokenMetadata.id,
          actor: "admin",
        })
      ).json()
    ).data;
    expect(
      (
        await post({
          action: "rotate_token",
          tokenId: issued.tokenMetadata.id,
          actor: "admin",
        })
      ).status,
    ).toBe(409);

    expect(
      (
        await post({
          action: "revoke_token",
          tokenId: "missing",
          actor: "admin",
        })
      ).status,
    ).toBe(404);
    expect(rotated.token).toBeTruthy();
  });
});
