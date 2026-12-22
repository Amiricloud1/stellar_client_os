import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  generateSelectiveDisclosureKeyPair,
  type SelectiveDisclosureClaim,
} from "@/lib/selective-disclosure-receipt";

import { POST, PUT } from "./route";

const keyPair = generateSelectiveDisclosureKeyPair();
const ISSUER = "fundable-donor-receipts";
const AUDIENCE = "https://verify.example.test";
const SCOPE_SECRET = "route-test-scope-secret-123456";
const DONOR_REF = "GDONORPRIVATEWALLETREFERENCE1234567890ABCDEFGHIJKLMN";
const CAMPAIGN = "camp-1";

const params = (id = CAMPAIGN) => ({ params: Promise.resolve({ id }) });

function request(method: string, url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function issueBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    donorRef: DONOR_REF,
    evidence: {
      campaignId: CAMPAIGN,
      amount: "100",
      txHash: "private-transaction-hash",
    },
    audience: AUDIENCE,
    consentId: "consent_per_campaign_route_1",
    disclose: {
      campaignId: CAMPAIGN,
      treeCount: 42,
      contributionAmount: "100",
      contributionCurrency: "xlm",
      plantedAt: "2026-06-15",
    },
    claimId: "clm_routeclaim0001",
    ...overrides,
  };
}

async function issue(overrides: Record<string, unknown> = {}, id = CAMPAIGN) {
  const response = await POST(
    request("POST", `http://test/api/campaigns/${id}/selective-disclosure-receipt`, issueBody(overrides)),
    params(id) as never,
  );
  return { response, body: await response.json() };
}

async function verifyRequest(claim: unknown, audience = AUDIENCE, id = CAMPAIGN) {
  const response = await PUT(
    request("PUT", `http://test/api/campaigns/${id}/selective-disclosure-receipt`, {
      claim,
      audience,
    }),
    params(id) as never,
  );
  return { response, body: await response.json() };
}

beforeEach(() => {
  process.env.SELECTIVE_DISCLOSURE_ISSUER_PRIVATE_KEY = keyPair.privateKeyPem;
  process.env.SELECTIVE_DISCLOSURE_ISSUER_PUBLIC_KEY = keyPair.publicKeyPem;
  process.env.SELECTIVE_DISCLOSURE_SCOPE_SECRET = SCOPE_SECRET;
  process.env.SELECTIVE_DISCLOSURE_ISSUER = ISSUER;
  delete process.env.SELECTIVE_DISCLOSURE_REVOKED_CONSENTS;
  delete process.env.SELECTIVE_DISCLOSURE_REVOKED_CLAIMS;
});

afterEach(() => {
  delete process.env.SELECTIVE_DISCLOSURE_ISSUER_PRIVATE_KEY;
  delete process.env.SELECTIVE_DISCLOSURE_ISSUER_PUBLIC_KEY;
  delete process.env.SELECTIVE_DISCLOSURE_SCOPE_SECRET;
  delete process.env.SELECTIVE_DISCLOSURE_ISSUER;
  delete process.env.SELECTIVE_DISCLOSURE_REVOKED_CONSENTS;
  delete process.env.SELECTIVE_DISCLOSURE_REVOKED_CLAIMS;
});

describe("POST /api/campaigns/:id/selective-disclosure-receipt", () => {
  it("issues a minimal signed claim without private account data", async () => {
    const { response, body } = await issue();
    const claim = body.claim as SelectiveDisclosureClaim;

    expect(response.status).toBe(201);
    expect(body.success).toBe(true);
    expect(claim.issuer).toBe(ISSUER);
    expect(claim.audience).toBe(AUDIENCE);
    expect(claim.campaignScope).toMatch(/^scope_[0-9a-f]{32}$/);
    expect(claim.disclosed).toEqual({
      campaignId: CAMPAIGN,
      treeCount: 42,
      contributionAmount: "100",
      contributionCurrency: "XLM",
      plantedAt: "2026-06-15",
    });
    expect(typeof claim.signature).toBe("string");

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(DONOR_REF);
    expect(serialized).not.toContain(SCOPE_SECRET);
    expect(serialized).not.toContain("private-transaction-hash");
    expect(serialized).not.toContain("donorRef");
  });

  it("rejects private disclosed fields and mismatched evidence campaigns", async () => {
    const forbidden = await issue({ disclose: { donorAddress: DONOR_REF } });
    expect(forbidden.response.status).toBe(400);
    expect(forbidden.body.code).toBe("FORBIDDEN_DISCLOSED_FIELD");

    const mismatch = await issue({ evidence: { campaignId: "other-campaign" } });
    expect(mismatch.response.status).toBe(400);
    expect(mismatch.body.code).toBe("INVALID_EVIDENCE");
  });

  it("fails closed when issuance configuration is missing", async () => {
    delete process.env.SELECTIVE_DISCLOSURE_ISSUER_PRIVATE_KEY;
    const { response, body } = await issue();
    expect(response.status).toBe(503);
    expect(body.code).toBe("policy_unavailable");
  });
});

describe("PUT /api/campaigns/:id/selective-disclosure-receipt", () => {
  it("verifies a valid claim from public data", async () => {
    const { body } = await issue();
    const verified = await verifyRequest(body.claim);

    expect(verified.response.status).toBe(200);
    expect(verified.body).toMatchObject({
      success: true,
      verified: true,
      audience: AUDIENCE,
      disclosed: {
        campaignId: CAMPAIGN,
        treeCount: 42,
        contributionAmount: "100",
        contributionCurrency: "XLM",
      },
    });
  });

  it("rejects altered claims", async () => {
    const { body } = await issue();
    const tampered = JSON.parse(JSON.stringify(body.claim)) as SelectiveDisclosureClaim;
    tampered.disclosed.treeCount = 9999;

    const result = await verifyRequest(tampered);
    expect(result.response.status).toBe(200);
    expect(result.body).toMatchObject({
      verified: false,
      code: "INVALID_SIGNATURE",
    });
  });

  it("rejects expired proofs", async () => {
    const issuedAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const expiresAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { body } = await issue({ issuedAt, expiresAt });

    const result = await verifyRequest(body.claim);
    expect(result.body).toMatchObject({ verified: false, code: "EXPIRED" });
  });

  it("rejects revoked consent", async () => {
    const { body } = await issue({ consentId: "consent_revoked_route" });
    process.env.SELECTIVE_DISCLOSURE_REVOKED_CONSENTS = "consent_other,consent_revoked_route";

    const result = await verifyRequest(body.claim);
    expect(result.body).toMatchObject({ verified: false, code: "REVOKED_CONSENT" });
  });

  it("rejects a wrong audience and a claim from another campaign", async () => {
    const { body } = await issue();

    const wrongAudience = await verifyRequest(body.claim, "https://other.example.test");
    expect(wrongAudience.body).toMatchObject({
      verified: false,
      code: "AUDIENCE_MISMATCH",
    });

    const wrongCampaign = await verifyRequest(body.claim, AUDIENCE, "camp-other");
    expect(wrongCampaign.body).toMatchObject({
      verified: false,
      code: "CAMPAIGN_SCOPE_MISMATCH",
    });
  });

  it("requires audience and verification configuration", async () => {
    const { body } = await issue();

    const missingAudience = await PUT(
      request("PUT", "http://test/api/campaigns/camp-1/selective-disclosure-receipt", {
        claim: body.claim,
      }),
      params() as never,
    );
    expect(missingAudience.status).toBe(400);

    delete process.env.SELECTIVE_DISCLOSURE_ISSUER_PUBLIC_KEY;
    const unconfigured = await verifyRequest(body.claim);
    expect(unconfigured.response.status).toBe(503);
  });
});
