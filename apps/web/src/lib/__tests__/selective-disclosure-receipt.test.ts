import { describe, expect, it } from "vitest";
import {
  canonicalizeSelectiveDisclosureClaim,
  checkCrossCampaignCorrelation,
  computeEvidenceCommitment,
  computeSelectiveDisclosureKeyId,
  createSelectiveDisclosureClaim,
  deriveCampaignScope,
  DISCLOSABLE_FIELDS,
  generateSelectiveDisclosureKeyPair,
  isSelectiveDisclosureError,
  MAX_SELECTIVE_DISCLOSURE_TTL_MS,
  SelectiveDisclosureError,
  verifySelectiveDisclosureClaim,
  type CreateSelectiveDisclosureClaimInput,
  type SelectiveDisclosureClaim,
  type VerifySelectiveDisclosureOptions,
} from "../selective-disclosure-receipt";

const keyPair = generateSelectiveDisclosureKeyPair();
const ISSUER = "fundable-donor-receipts";
const AUDIENCE = "https://verify.example.test";
const SCOPE_SECRET = "test-scope-secret-value-123456";
const DONOR_REF = "GDONORREFERENCEPRIVATEKEYMATERIAL1234567890ABCDEFGHIJ";
const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const TRUSTED = [
  {
    issuer: ISSUER,
    keyId: keyPair.keyId,
    publicKeyPem: keyPair.publicKeyPem,
  },
];

function input(
  overrides: Partial<CreateSelectiveDisclosureClaimInput> = {},
): CreateSelectiveDisclosureClaimInput {
  return {
    donorRef: DONOR_REF,
    campaignId: "camp-1",
    evidence: {
      campaignId: "camp-1",
      amount: "100",
      txHash: "private-transaction-hash",
      donorAddress: DONOR_REF,
    },
    issuer: ISSUER,
    audience: AUDIENCE,
    consentId: "consent_per_campaign_abc123",
    disclose: {
      campaignId: "camp-1",
      treeCount: 42,
      contributionAmount: "100",
      contributionCurrency: "xlm",
      plantedAt: "2026-06-15",
    },
    scopeSecret: SCOPE_SECRET,
    issuedAt: "2026-12-22T10:00:00.000Z",
    expiresAt: "2026-12-23T10:00:00.000Z",
    claimId: "clm_abc123456789",
    ...overrides,
  };
}

function makeClaim(
  overrides: Partial<CreateSelectiveDisclosureClaimInput> = {},
): SelectiveDisclosureClaim {
  return createSelectiveDisclosureClaim(input(overrides), {
    privateKeyPem: keyPair.privateKeyPem,
  });
}

function verify(
  claim: unknown,
  overrides: Partial<VerifySelectiveDisclosureOptions> = {},
) {
  return verifySelectiveDisclosureClaim(claim, {
    trustedIssuers: TRUSTED,
    expectedAudience: AUDIENCE,
    now: NOW + 1000,
    ...overrides,
  });
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return isSelectiveDisclosureError(error) ? error.code : "UNKNOWN";
  }
}

function failureCode(result: ReturnType<typeof verify>): string | undefined {
  return result.verified ? undefined : result.code;
}

describe("claim creation and minimal disclosure", () => {
  it("creates a signed minimal claim that verifies from public data only", () => {
    const claim = makeClaim();

    expect(claim.schemaVersion).toBe(1);
    expect(claim.algorithm).toBe("ed25519");
    expect(claim.issuer).toBe(ISSUER);
    expect(claim.keyId).toBe(keyPair.keyId);
    expect(claim.keyId).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(claim.audience).toBe(AUDIENCE);
    expect(claim.campaignScope).toMatch(/^scope_[0-9a-f]{32}$/);
    expect(claim.evidenceCommitment).toMatch(/^[0-9a-f]{64}$/);
    expect(claim.disclosedFields).toEqual([
      "campaignId",
      "contributionAmount",
      "contributionCurrency",
      "plantedAt",
      "treeCount",
    ]);
    expect(claim.disclosed).toEqual({
      campaignId: "camp-1",
      treeCount: 42,
      contributionAmount: "100",
      contributionCurrency: "XLM",
      plantedAt: "2026-06-15",
    });
    expect(typeof claim.signature).toBe("string");
    expect(claim.signature.length).toBeGreaterThan(0);

    // Private inputs must never appear in the public claim.
    const serialized = JSON.stringify(claim);
    expect(serialized).not.toContain(DONOR_REF);
    expect(serialized).not.toContain(SCOPE_SECRET);
    expect(serialized).not.toContain("private-transaction-hash");
    expect(serialized).not.toContain("donorAddress");
    expect(serialized).not.toContain('"evidence":');

    const result = verify(claim);
    expect(result.verified).toBe(true);
    if (result.verified) {
      expect(result.claimId).toBe("clm_abc123456789");
      expect(result.disclosed).toEqual(claim.disclosed);
      expect(result.evidenceCommitment).toBe(claim.evidenceCommitment);
      expect(result.campaignScope).toBe(claim.campaignScope);
    }
  });

  it("is deterministic for identical inputs and canonical across key order", () => {
    const first = makeClaim();
    const second = makeClaim();
    expect(first).toEqual(second);
    expect(first.signature).toBe(second.signature);

    const reordered = {
      signature: first.signature,
      disclosed: Object.fromEntries(Object.entries(first.disclosed).reverse()),
      fields: undefined,
      ...Object.fromEntries(
        Object.entries(first)
          .filter(([key]) => !["signature", "disclosed"].includes(key))
          .reverse(),
      ),
    };
    expect(canonicalizeSelectiveDisclosureClaim(reordered)).toBe(
      canonicalizeSelectiveDisclosureClaim(first),
    );
  });

  it("supports additive display fields and numeric contribution amount normalization", () => {
    const claim = makeClaim({
      disclose: {
        campaignTitle: "  Green Ridge  ",
        region: "Nyeri",
        donorDisplayName: "A. Donor",
        co2Tonnes: 1.5,
        contributionAmount: 25,
        contributionCurrency: "usdc",
      },
    });
    expect(claim.disclosed).toEqual({
      campaignTitle: "Green Ridge",
      region: "Nyeri",
      donorDisplayName: "A. Donor",
      co2Tonnes: 1.5,
      contributionAmount: "25",
      contributionCurrency: "USDC",
    });
    expect(verify(claim).verified).toBe(true);
  });

  it("commits to evidence without publishing it", () => {
    const evidence = { campaignId: "camp-1", receiptHash: "private", rows: [1, 2] };
    const commitment = computeEvidenceCommitment(evidence);
    expect(commitment).toMatch(/^[0-9a-f]{64}$/);
    expect(commitment).toBe(
      computeEvidenceCommitment({ rows: [1, 2], receiptHash: "private", campaignId: "camp-1" }),
    );
    expect(commitment).not.toContain("private");
    expect(codeOf(() => computeEvidenceCommitment({}))).toBe("INVALID_EVIDENCE");
    expect(codeOf(() => computeEvidenceCommitment(null as never))).toBe("INVALID_EVIDENCE");
  });

  it("rejects private, unknown and empty disclosed fields", () => {
    for (const field of [
      "donorAddress",
      "walletAddress",
      "email",
      "phone",
      "transactionHash",
      "txHash",
      "receiptHash",
      "receiptId",
      "accountId",
    ]) {
      expect(
        codeOf(() =>
          makeClaim({
            disclose: { [field]: "value" } as never,
          }),
        ),
      ).toBe("FORBIDDEN_DISCLOSED_FIELD");
    }

    expect(
      codeOf(() => makeClaim({ disclose: { favoriteColor: "blue" } as never })),
    ).toBe("DISCLOSED_FIELD_NOT_ALLOWED");
    expect(codeOf(() => makeClaim({ disclose: {} }))).toBe("NO_DISCLOSED_FIELDS");
  });

  it("rejects invalid disclosed values", () => {
    const badValues: Array<[string, unknown]> = [
      ["treeCount", -1],
      ["treeCount", 1.5],
      ["co2Tonnes", -0.1],
      ["plantedAt", "2026-02-30"],
      ["plantedAt", "15/06/2026"],
      ["contributionAmount", "-5"],
      ["contributionAmount", "1e3"],
      ["contributionCurrency", "x"],
      ["campaignTitle", "   "],
      ["campaignTitle", "x".repeat(121)],
    ];
    for (const [field, value] of badValues) {
      const code = codeOf(() => makeClaim({ disclose: { [field]: value } as never }));
      expect(["INVALID_DISCLOSED_VALUE", "NO_DISCLOSED_FIELDS"]).toContain(code);
    }
  });

  it("validates issuer, audience, consent, scope secret, donor ref and time window", () => {
    expect(codeOf(() => makeClaim({ issuer: "" }))).toBe("INVALID_ISSUER");
    expect(codeOf(() => makeClaim({ audience: "  " }))).toBe("INVALID_AUDIENCE");
    expect(codeOf(() => makeClaim({ consentId: "" }))).toBe("INVALID_CONSENT");
    expect(codeOf(() => makeClaim({ donorRef: "  " }))).toBe("INVALID_DONOR_REF");
    expect(codeOf(() => makeClaim({ campaignId: "" }))).toBe("INVALID_INPUT");
    expect(codeOf(() => makeClaim({ scopeSecret: "short" }))).toBe("INVALID_SCOPE_SECRET");
    expect(
      codeOf(() =>
        makeClaim({
          issuedAt: "2026-12-22T10:00:00.000Z",
          expiresAt: "2026-12-22T10:00:00.000Z",
        }),
      ),
    ).toBe("INVALID_TIME_WINDOW");
    expect(
      codeOf(() =>
        makeClaim({
          issuedAt: "2026-12-22T10:00:00.000Z",
          expiresAt: new Date(NOW + MAX_SELECTIVE_DISCLOSURE_TTL_MS + 1).toISOString(),
        }),
      ),
    ).toBe("INVALID_TIME_WINDOW");
    expect(codeOf(() => makeClaim({ expiresAt: "not-a-date" }))).toBe(
      "INVALID_TIME_WINDOW",
    );
    expect(codeOf(() => makeClaim({ claimId: "bad id" }))).toBe("INVALID_INPUT");
    expect(codeOf(() => makeClaim({ expiresAt: undefined, ttlMs: 0 }))).toBe(
      "INVALID_TIME_WINDOW",
    );
    expect(
      codeOf(() =>
        createSelectiveDisclosureClaim(input(), { privateKeyPem: "not-a-key" }),
      ),
    ).toBe("INVALID_KEYS");
  });

  it("uses the default TTL when expiresAt is omitted", () => {
    const claim = createSelectiveDisclosureClaim(
      input({ expiresAt: undefined, ttlMs: 60_000 }),
      { privateKeyPem: keyPair.privateKeyPem },
    );
    expect(claim.expiresAt).toBe("2026-12-22T10:01:00.000Z");
  });
});

describe("verification failures and boundaries", () => {
  it("accepts a proof just before expiry and rejects at the exact expiry boundary", () => {
    const claim = makeClaim();
    const expiresAtMs = Date.parse(claim.expiresAt);

    expect(verify(claim, { now: expiresAtMs - 1 }).verified).toBe(true);
    expect(failureCode(verify(claim, { now: expiresAtMs }))).toBe("EXPIRED");
    expect(failureCode(verify(claim, { now: expiresAtMs + 1 }))).toBe("EXPIRED");
  });

  it("rejects proofs before issuedAt unless within clock skew", () => {
    const claim = makeClaim();
    const issuedAtMs = Date.parse(claim.issuedAt);

    expect(failureCode(verify(claim, { now: issuedAtMs - 1 }))).toBe("NOT_YET_VALID");
    expect(
      verify(claim, { now: issuedAtMs - 1000, clockSkewMs: 2000 }).verified,
    ).toBe(true);
    expect(
      verify(claim, { now: issuedAtMs, clockSkewMs: 0 }).verified,
    ).toBe(true);
  });

  it("detects altered claims", () => {
    const claim = makeClaim();
    const mutations: Array<[string, (copy: SelectiveDisclosureClaim) => void]> = [
      ["disclosed treeCount", (copy) => { copy.disclosed.treeCount = 43; }],
      [
        "disclosed amount",
        (copy) => { copy.disclosed.contributionAmount = "1000"; },
      ],
      ["audience", (copy) => { copy.audience = "https://other.example.test"; }],
      ["expiresAt", (copy) => { copy.expiresAt = "2026-12-24T10:00:00.000Z"; }],
      ["consentId", (copy) => { copy.consentId = "consent_other"; }],
      ["campaignScope", (copy) => { copy.campaignScope = `scope_${"a".repeat(32)}`; }],
      ["evidenceCommitment", (copy) => { copy.evidenceCommitment = "b".repeat(64); }],
      ["issuer", (copy) => { copy.issuer = "other-issuer"; }],
      ["claimId", (copy) => { copy.claimId = "clm_zzzzzzzzzzzz"; }],
      ["signature", (copy) => { copy.signature = Buffer.from("tampered").toString("base64"); }],
    ];

    for (const [_label, mutate] of mutations) {
      const copy = JSON.parse(JSON.stringify(claim)) as SelectiveDisclosureClaim;
      mutate(copy);
      const result = verify(copy);
      expect(result.verified).toBe(false);
    }

    // A tampered disclosed value keeps the signature invalid, not accepted.
    const valueCopy = JSON.parse(JSON.stringify(claim)) as SelectiveDisclosureClaim;
    valueCopy.disclosed.treeCount = 999;
    expect(failureCode(verify(valueCopy))).toBe("INVALID_SIGNATURE");
  });

  it("rejects forbidden leaks and mismatched disclosed field lists", () => {
    const claim = makeClaim();

    const withWallet = JSON.parse(JSON.stringify(claim)) as Record<string, unknown>;
    (withWallet.disclosed as Record<string, unknown>).walletAddress = DONOR_REF;
    expect(failureCode(verify(withWallet))).toBe("FORBIDDEN_FIELD_LEAK");

    const topLevelLeak = JSON.parse(JSON.stringify(claim)) as Record<string, unknown>;
    topLevelLeak.donorAddress = DONOR_REF;
    expect(failureCode(verify(topLevelLeak))).toBe("FORBIDDEN_FIELD_LEAK");

    const unknownDisclosed = JSON.parse(JSON.stringify(claim)) as Record<string, unknown>;
    (unknownDisclosed.disclosed as Record<string, unknown>).favoriteColor = "blue";
    expect(failureCode(verify(unknownDisclosed))).toBe("DISCLOSED_FIELD_NOT_ALLOWED");

    const mismatched = JSON.parse(JSON.stringify(claim)) as SelectiveDisclosureClaim;
    mismatched.disclosedFields = mismatched.disclosedFields.slice(0, -1);
    expect(failureCode(verify(mismatched))).toBe("DISCLOSED_FIELD_MISMATCH");

    const nonCanonical = JSON.parse(JSON.stringify(claim)) as SelectiveDisclosureClaim;
    nonCanonical.disclosed.contributionCurrency = "xlm";
    expect(failureCode(verify(nonCanonical))).toBe("INVALID_DISCLOSED_VALUE");
  });

  it("rejects claims for another audience or campaign scope", () => {
    const claim = makeClaim();
    expect(
      failureCode(verify(claim, { expectedAudience: "https://other.example.test" })),
    ).toBe("AUDIENCE_MISMATCH");
    expect(
      failureCode(verify(claim, { expectedCampaignScope: `scope_${"c".repeat(32)}` })),
    ).toBe("CAMPAIGN_SCOPE_MISMATCH");
    expect(
      verify(claim, { expectedCampaignScope: claim.campaignScope }).verified,
    ).toBe(true);
  });

  it("rejects revoked consent and revoked claims, but not unrelated revocations", () => {
    const claim = makeClaim();

    expect(failureCode(verify(claim, { revokedConsentIds: [claim.consentId] }))).toBe(
      "REVOKED_CONSENT",
    );
    expect(failureCode(verify(claim, { revokedClaimIds: [claim.claimId] }))).toBe(
      "REVOKED_CONSENT",
    );
    expect(
      verify(claim, {
        revokedConsentIds: ["consent_other"],
        revokedClaimIds: ["clm_other"],
      }).verified,
    ).toBe(true);
  });

  it("rejects untrusted or revoked issuer keys", () => {
    const claim = makeClaim();
    const otherKey = generateSelectiveDisclosureKeyPair();

    expect(
      failureCode(verify(claim, { trustedIssuers: [] })),
    ).toBe("UNTRUSTED_ISSUER");
    expect(
      failureCode(
        verify(claim, {
          trustedIssuers: [
            { issuer: ISSUER, keyId: otherKey.keyId, publicKeyPem: otherKey.publicKeyPem },
          ],
        }),
      ),
    ).toBe("UNTRUSTED_ISSUER");
    expect(
      failureCode(
        verify(claim, {
          trustedIssuers: [{ ...TRUSTED[0], revoked: true }],
        }),
      ),
    ).toBe("ISSUER_REVOKED");
    expect(
      failureCode(
        verify(claim, {
          trustedIssuers: [{ issuer: ISSUER, publicKeyPem: "not-a-key" }],
        }),
      ),
    ).toBe("UNTRUSTED_ISSUER");

    // Trusted issuer resolved by public key without explicit keyId.
    expect(
      verify(claim, {
        trustedIssuers: [{ issuer: ISSUER, publicKeyPem: keyPair.publicKeyPem }],
      }).verified,
    ).toBe(true);
  });

  it("rejects malformed claim shapes", () => {
    const claim = makeClaim();
    const malformed: Array<Record<string, unknown>> = [
      { ...claim, schemaVersion: 2 },
      { ...claim, algorithm: "rsa" },
      { ...claim, keyId: "bad" },
      { ...claim, campaignScope: "scope_short" },
      { ...claim, evidenceCommitment: "A".repeat(64) },
      { ...claim, issuedAt: "not-a-date" },
      { ...claim, expiresAt: claim.issuedAt },
      { ...claim, disclosedFields: [] },
      { ...claim, disclosedFields: [...claim.disclosedFields, claim.disclosedFields[0]] },
      { ...claim, internalNote: "should-not-be-here" },
    ];
    for (const candidate of malformed) {
      const result = verify(candidate);
      expect(result.verified).toBe(false);
      if (!result.verified) {
        expect(["INVALID_CLAIM", "INVALID_DISCLOSED_VALUE", "DISCLOSED_FIELD_MISMATCH"]).toContain(
          result.code,
        );
      }
    }
    expect(failureCode(verify(null))).toBe("INVALID_CLAIM");
    expect(failureCode(verify("not-a-claim"))).toBe("INVALID_CLAIM");
    expect(failureCode(verify([]))).toBe("INVALID_CLAIM");
  });

  it("requires valid verification options", () => {
    const claim = makeClaim();
    expect(
      codeOf(() =>
        verifySelectiveDisclosureClaim(claim, {
          trustedIssuers: [],
          expectedAudience: "",
        }),
      ),
    ).toBe("INVALID_OPTIONS");
    expect(
      codeOf(() => verify(claim, { now: "not-a-time" })),
    ).toBe("INVALID_OPTIONS");
  });

  it("exposes the public field allowlist", () => {
    expect(DISCLOSABLE_FIELDS).toContain("treeCount");
    expect(DISCLOSABLE_FIELDS).toContain("co2Tonnes");
    expect(DISCLOSABLE_FIELDS).not.toContain("donorAddress");
    expect(computeSelectiveDisclosureKeyId(keyPair.publicKeyPem)).toBe(keyPair.keyId);
    expect(
      codeOf(() => computeSelectiveDisclosureKeyId("bad-key")),
    ).toBe("INVALID_KEYS");
    expect(new SelectiveDisclosureError("INVALID_INPUT", "x")).toBeInstanceOf(Error);
  });
});

describe("cross-campaign correlation limits", () => {
  it("derives unlinkable scopes per campaign and keeps claim sets isolated", () => {
    const claimA = makeClaim({
      campaignId: "camp-1",
      consentId: "consent_camp1_abc",
      claimId: "clm_campaign1aaaa",
      disclose: { campaignId: "camp-1", treeCount: 10 },
    });
    const claimB = makeClaim({
      campaignId: "camp-2",
      consentId: "consent_camp2_xyz",
      claimId: "clm_campaign2bbbb",
      disclose: { campaignId: "camp-2", treeCount: 20 },
    });

    expect(claimA.campaignScope).not.toBe(claimB.campaignScope);
    expect(claimA.campaignScope).toBe(
      deriveCampaignScope({
        donorRef: DONOR_REF,
        campaignId: "camp-1",
        secret: SCOPE_SECRET,
      }),
    );
    // Same donor + same campaign is stable; different donor is not.
    expect(
      deriveCampaignScope({ donorRef: DONOR_REF, campaignId: "camp-1", secret: SCOPE_SECRET }),
    ).toBe(claimA.campaignScope);
    expect(
      deriveCampaignScope({
        donorRef: "different-private-donor-ref",
        campaignId: "camp-1",
        secret: SCOPE_SECRET,
      }),
    ).not.toBe(claimA.campaignScope);

    // Only the opaque scope/consent/claim ids appear; no donor reference leaks.
    for (const claim of [claimA, claimB]) {
      expect(JSON.stringify(claim)).not.toContain(DONOR_REF);
    }

    const isolation = checkCrossCampaignCorrelation([claimA, claimB]);
    expect(isolation).toEqual({ isolated: true, violations: [] });
  });

  it("flags claims that reuse a scope, consent id or claim id across campaigns", () => {
    const base = makeClaim({
      disclose: { campaignId: "camp-1", treeCount: 5 },
      consentId: "consent_shared",
      claimId: "clm_sharedcheck1",
    });

    const sameScopeOtherCampaign: SelectiveDisclosureClaim = {
      ...base,
      claimId: "clm_othercampaign1",
      consentId: "consent_other_campaign",
      disclosed: { campaignId: "camp-2", treeCount: 5 },
    };
    const scopeViolation = checkCrossCampaignCorrelation([base, sameScopeOtherCampaign]);
    expect(scopeViolation.isolated).toBe(false);
    expect(scopeViolation.violations).toContainEqual({
      handle: "campaignScope",
      value: base.campaignScope,
      campaigns: ["camp-1", "camp-2"],
    });

    const otherScope = `scope_${"d".repeat(32)}`;
    const sameConsentOtherCampaign: SelectiveDisclosureClaim = {
      ...base,
      claimId: "clm_othercampaign2",
      campaignScope: otherScope,
      disclosed: { campaignId: "camp-2", treeCount: 5 },
    };
    const consentViolation = checkCrossCampaignCorrelation([
      base,
      sameConsentOtherCampaign,
    ]);
    expect(consentViolation.isolated).toBe(false);
    expect(consentViolation.violations).toContainEqual({
      handle: "consentId",
      value: "consent_shared",
      campaigns: ["camp-1", "camp-2"],
    });

    const duplicateClaim: SelectiveDisclosureClaim = {
      ...base,
      campaignScope: otherScope,
      consentId: "consent_other_campaign",
    };
    const claimIdViolation = checkCrossCampaignCorrelation([base, duplicateClaim]);
    expect(claimIdViolation.isolated).toBe(false);
    expect(claimIdViolation.violations).toContainEqual({
      handle: "claimId",
      value: "clm_sharedcheck1",
      campaigns: [],
    });
  });

  it("treats unlabelled claims as separate campaigns by scope", () => {
    const claimA = makeClaim({
      campaignId: "camp-1",
      claimId: "clm_unlabelled1",
      consentId: "consent_unlabelled_1",
      disclose: { treeCount: 1 },
    });
    const claimB = makeClaim({
      campaignId: "camp-2",
      claimId: "clm_unlabelled2",
      consentId: "consent_unlabelled_2",
      disclose: { treeCount: 2 },
    });

    expect(checkCrossCampaignCorrelation([claimA, claimB]).isolated).toBe(true);
  });
});
