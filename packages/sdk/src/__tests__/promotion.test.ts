/**
 * Promotion pipeline tests — issue #380
 *
 * Covers the full promotion lifecycle:
 *   validatePromotionStatement  – structural checks
 *   validatePromotionRecord     – CI business-rule checks (no crypto)
 *   signPromotionRecord         – Ed25519 signing
 *   verifyPromotionRecord       – signature + business-rule verification
 *
 * Every test is deterministic and self-contained (no network, no fs).
 */
import { generateKeyPairSync } from "node:crypto";
import { describe, it, expect } from "vitest";
import {
  PromotionError,
  isPromotionError,
  validatePromotionStatement,
  validatePromotionRecord,
  signPromotionRecord,
  verifyPromotionRecord,
  type PromotionStatement,
  type PromotionContractEntry,
  type PromotionVerificationPolicy,
} from "../promotion.js";

// ---------------------------------------------------------------------------
// Key-pair helpers
// ---------------------------------------------------------------------------

function makeEd25519Keypair(): {
  privateKeyPem: string;
  publicKeyPem: string;
} {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const COMMIT = "abc1234def5678901234567890abcdef12345678";
// Valid Stellar G… public key: G + 55 base-32 chars (uppercase A-Z, digits 2-7) = 56 total
const DEPLOYER_KEY = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNN";

const WASM_A = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const WASM_B = "b2c3d4e5f6a7b2c3d4e5f6a7b2c3d4e5f6a7b2c3d4e5f6a7b2c3d4e5f6a7b2c3";
const WASM_OTHER = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

const CONTRACT_SRC_A = "CA3DIUFFHMAWENXSH2NBI7OVOQ7MU6LZMKHRV5ABWGIT24IUG3QKGIJX";
const CONTRACT_TGT_A = "CBX5CH2GDKOXXCHTR6OSPYM3HZX3PP2GJI7FYGGHREA232D2F7WV75IH";
const TX_HASH = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899";
const TX_HASH_2 = "bbccddeeff00112233445566778899aabbccddeeff00112233445566778899aa";

function makeEntry(
  contractId: string,
  wasmHash: string,
  overrides: Partial<PromotionContractEntry> = {}
): PromotionContractEntry {
  return {
    contractId,
    wasmHash,
    specVersion: "0.1.0",
    deploymentLedger: 1_000_000,
    txHash: TX_HASH,
    ...overrides,
  };
}

function makeStatement(
  overrides: Partial<PromotionStatement> = {}
): PromotionStatement {
  return {
    schemaVersion: 1,
    sourceNetwork: "testnet",
    targetNetwork: "mainnet",
    sourceCommit: COMMIT,
    deployerPublicKey: DEPLOYER_KEY,
    promotedAt: "2026-01-01T00:00:00Z",
    sourceContracts: {
      payment_stream: makeEntry(CONTRACT_SRC_A, WASM_A),
    },
    targetContracts: {
      payment_stream: makeEntry(CONTRACT_TGT_A, WASM_A, { txHash: TX_HASH_2, deploymentLedger: 2_000_000 }),
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. validatePromotionStatement — structural checks
// ---------------------------------------------------------------------------

describe("validatePromotionStatement", () => {
  it("accepts a valid promotion statement", () => {
    const stmt = makeStatement();
    expect(() => validatePromotionStatement(stmt)).not.toThrow();
  });

  it("rejects non-object input", () => {
    expect(() => validatePromotionStatement(null)).toThrow(PromotionError);
    expect(() => validatePromotionStatement("string")).toThrow(PromotionError);
    expect(() => validatePromotionStatement([])).toThrow(PromotionError);
  });

  it("rejects wrong schemaVersion", () => {
    expect(() =>
      validatePromotionStatement({ ...makeStatement(), schemaVersion: 2 } as unknown as PromotionStatement)
    ).toThrow(PromotionError);
  });

  it("rejects sourceNetwork other than testnet", () => {
    const err = (() => {
      try {
        validatePromotionStatement({ ...makeStatement(), sourceNetwork: "mainnet" } as unknown as PromotionStatement);
      } catch (e) { return e; }
    })() as PromotionError;
    expect(err).toBeInstanceOf(PromotionError);
    expect(err.code).toBe("WRONG_NETWORK_DIRECTION");
  });

  it("rejects targetNetwork other than mainnet", () => {
    const err = (() => {
      try {
        validatePromotionStatement({ ...makeStatement(), targetNetwork: "testnet" } as unknown as PromotionStatement);
      } catch (e) { return e; }
    })() as PromotionError;
    expect(err).toBeInstanceOf(PromotionError);
    expect(err.code).toBe("WRONG_NETWORK_DIRECTION");
  });

  it("rejects missing sourceCommit", () => {
    const stmt = makeStatement({ sourceCommit: "" });
    const err = (() => { try { validatePromotionStatement(stmt); } catch (e) { return e; } })() as PromotionError;
    expect(err.code).toBe("STALE_BUILD");
  });

  it("rejects sourceCommit that is not 40 hex chars", () => {
    const stmt = makeStatement({ sourceCommit: "abc123" });
    const err = (() => { try { validatePromotionStatement(stmt); } catch (e) { return e; } })() as PromotionError;
    expect(err.code).toBe("STALE_BUILD");
  });

  it("rejects invalid deployerPublicKey", () => {
    const stmt = makeStatement({ deployerPublicKey: "not-a-stellar-key" });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });

  it("rejects invalid promotedAt", () => {
    const stmt = makeStatement({ promotedAt: "not-a-date" });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });

  it("rejects empty sourceContracts", () => {
    const stmt = makeStatement({ sourceContracts: {} });
    const err = (() => { try { validatePromotionStatement(stmt); } catch (e) { return e; } })() as PromotionError;
    expect(err.code).toBe("INCOMPLETE_CONTRACT_SET");
  });

  it("rejects empty targetContracts", () => {
    const stmt = makeStatement({ targetContracts: {} });
    const err = (() => { try { validatePromotionStatement(stmt); } catch (e) { return e; } })() as PromotionError;
    expect(err.code).toBe("INCOMPLETE_CONTRACT_SET");
  });

  it("rejects contract entry with invalid contractId", () => {
    const stmt = makeStatement({
      sourceContracts: { x: makeEntry("INVALID", WASM_A) },
    });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });

  it("rejects contract entry with non-hex wasmHash", () => {
    const stmt = makeStatement({
      sourceContracts: { x: makeEntry(CONTRACT_SRC_A, "not-hex") },
    });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });

  it("rejects contract entry with deploymentLedger < 1", () => {
    const stmt = makeStatement({
      sourceContracts: { x: makeEntry(CONTRACT_SRC_A, WASM_A, { deploymentLedger: 0 }) },
    });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });

  it("rejects contract entry with invalid txHash", () => {
    const stmt = makeStatement({
      sourceContracts: { x: makeEntry(CONTRACT_SRC_A, WASM_A, { txHash: "tooshort" }) },
    });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });
});

// ---------------------------------------------------------------------------
// 2. validatePromotionRecord — CI business-rule checks (no crypto)
// ---------------------------------------------------------------------------

describe("validatePromotionRecord", () => {
  it("passes a fully valid promotion record", () => {
    const result = validatePromotionRecord(makeStatement());
    expect(result.valid).toBe(true);
  });

  it("rejects when a source contract is missing from target", () => {
    const stmt = makeStatement({
      targetContracts: {}, // missing payment_stream
    } as Partial<PromotionStatement>);
    // bypass structural check — targetContracts is populated but payment_stream absent
    const stmt2 = makeStatement({
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_SRC_A, WASM_A),
        distributor: makeEntry(CONTRACT_SRC_A, WASM_B, { txHash: TX_HASH_2 }),
      },
      targetContracts: {
        payment_stream: makeEntry(CONTRACT_TGT_A, WASM_A, { txHash: TX_HASH_2 }),
        // distributor is missing
      },
    });
    const result = validatePromotionRecord(stmt2);
    expect(result.valid).toBe(false);
    expect((result as { valid: false; errors: string[] }).errors.some(e => e.includes("distributor"))).toBe(true);
  });

  it("rejects when wasmHash differs between source and target", () => {
    const stmt = makeStatement({
      targetContracts: {
        payment_stream: makeEntry(CONTRACT_TGT_A, WASM_OTHER, { txHash: TX_HASH_2 }),
      },
    });
    const result = validatePromotionRecord(stmt);
    expect(result.valid).toBe(false);
    expect((result as { valid: false; errors: string[] }).errors.some(e => e.includes("wasmHash mismatch"))).toBe(true);
  });

  it("rejects when target has an extra contract not in source", () => {
    const stmt = makeStatement({
      targetContracts: {
        payment_stream: makeEntry(CONTRACT_TGT_A, WASM_A, { txHash: TX_HASH_2 }),
        extra_contract: makeEntry(CONTRACT_TGT_A, WASM_B, { txHash: TX_HASH_2 }),
      },
    });
    const result = validatePromotionRecord(stmt);
    expect(result.valid).toBe(false);
    expect((result as { valid: false; errors: string[] }).errors.some(e => e.includes("extra_contract"))).toBe(true);
  });

  it("rejects wrong network direction via business rules", () => {
    const stmt = {
      ...makeStatement(),
      sourceNetwork: "mainnet" as const,
      targetNetwork: "testnet" as const,
    } as unknown as PromotionStatement;
    const result = validatePromotionRecord(stmt);
    expect(result.valid).toBe(false);
    expect((result as { valid: false; errors: string[] }).errors.some(e => e.includes("testnet→mainnet"))).toBe(true);
  });

  it("rejects when sourceCommit is missing (requireSourceCommit: true)", () => {
    const stmt = makeStatement({ sourceCommit: "" });
    const result = validatePromotionRecord(stmt, { requireSourceCommit: true });
    expect(result.valid).toBe(false);
    expect((result as { valid: false; errors: string[] }).errors.some(e => e.includes("sourceCommit"))).toBe(true);
  });

  it("passes with empty sourceCommit when requireSourceCommit is false", () => {
    const stmt = { ...makeStatement(), sourceCommit: "" } as unknown as PromotionStatement;
    const result = validatePromotionRecord(stmt, { requireSourceCommit: false });
    // Other checks still run, so we only verify sourceCommit is not an error
    if (!result.valid) {
      const errors = (result as { valid: false; errors: string[] }).errors;
      expect(errors.some(e => e.includes("sourceCommit"))).toBe(false);
    }
  });

  it("reports all errors in one pass (not just the first)", () => {
    const stmt = makeStatement({
      sourceContracts: {
        contract_a: makeEntry(CONTRACT_SRC_A, WASM_A),
        contract_b: makeEntry(CONTRACT_SRC_A, WASM_B, { txHash: TX_HASH_2 }),
      },
      targetContracts: {
        // contract_a: wasmHash mismatch
        contract_a: makeEntry(CONTRACT_TGT_A, WASM_OTHER, { txHash: TX_HASH_2 }),
        // contract_b: missing entirely
      },
    });
    const result = validatePromotionRecord(stmt);
    expect(result.valid).toBe(false);
    const errors = (result as { valid: false; errors: string[] }).errors;
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// 3. signPromotionRecord + verifyPromotionRecord
// ---------------------------------------------------------------------------

describe("signPromotionRecord and verifyPromotionRecord", () => {
  function makePolicy(publicKeyPem: string, keyId: string): PromotionVerificationPolicy {
    return {
      trustedSigners: [{ keyId, publicKeyPem }],
      requireCompleteContractSet: true,
      requireSourceCommit: true,
    };
  }

  it("sign → verify round-trip succeeds for a valid statement", () => {
    const kp = makeEd25519Keypair();
    const stmt = makeStatement();
    const record = signPromotionRecord(stmt, {
      privateKeyPem: kp.privateKeyPem,
      signer: "ci-operator",
      signedAt: "2026-01-01T00:00:00Z",
    });

    expect(record.algorithm).toBe("ed25519");
    expect(record.signer).toBe("ci-operator");
    expect(record.statement).toEqual(stmt);

    const policy = makePolicy(kp.publicKeyPem, record.keyId);
    const result = verifyPromotionRecord(record, policy);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.signer).toBe("ci-operator");
      expect(result.promotedContracts).toContain("payment_stream");
    }
  });

  it("verification fails when the signature is tampered", () => {
    const kp = makeEd25519Keypair();
    const stmt = makeStatement();
    const record = signPromotionRecord(stmt, {
      privateKeyPem: kp.privateKeyPem,
      signer: "ci-operator",
    });

    // Flip one character in the middle of the signature (avoid padding area).
    const mid = Math.floor(record.signature.length / 2);
    const flipped = record.signature[mid] === 'A' ? 'B' : 'A';
    const tampered = {
      ...record,
      signature: record.signature.slice(0, mid) + flipped + record.signature.slice(mid + 1),
    };
    const policy = makePolicy(kp.publicKeyPem, record.keyId);
    const result = verifyPromotionRecord(tampered, policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("SIGNATURE_INVALID");
    }
  });

  it("verification fails when the statement is altered after signing", () => {
    const kp = makeEd25519Keypair();
    const stmt = makeStatement();
    const record = signPromotionRecord(stmt, {
      privateKeyPem: kp.privateKeyPem,
      signer: "ci-operator",
    });

    // Alter a field in the embedded statement.
    const tampered = {
      ...record,
      statement: {
        ...record.statement,
        sourceCommit: "0000000000000000000000000000000000000000",
      },
    };
    const policy = makePolicy(kp.publicKeyPem, record.keyId);
    const result = verifyPromotionRecord(tampered, policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("SIGNATURE_INVALID");
    }
  });

  it("verification fails when the signer key is not trusted", () => {
    const kp = makeEd25519Keypair();
    const otherKp = makeEd25519Keypair();
    const stmt = makeStatement();
    const record = signPromotionRecord(stmt, {
      privateKeyPem: kp.privateKeyPem,
      signer: "ci-operator",
    });

    // Policy contains only the other key — kp's keyId is untrusted.
    const policy: PromotionVerificationPolicy = {
      trustedSigners: [{ keyId: "sha256:0000000000000000", publicKeyPem: otherKp.publicKeyPem }],
    };
    const result = verifyPromotionRecord(record, policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("UNTRUSTED_SIGNER");
    }
  });

  it("verification fails when wasmHash mismatches after signing", () => {
    // Build a statement with mismatched wasmHash and sign it —
    // verifyPromotionRecord should catch the business-rule violation.
    const kp = makeEd25519Keypair();
    const stmt = makeStatement({
      targetContracts: {
        payment_stream: makeEntry(CONTRACT_TGT_A, WASM_OTHER, { txHash: TX_HASH_2 }),
      },
    });
    // Bypass validatePromotionStatement (which only checks structural validity)
    // by manually constructing the record via signPromotionRecord.
    // signPromotionRecord calls validatePromotionStatement which will pass
    // because structural fields are all valid — only wasmHash mismatch fails
    // in validatePromotionRecord (business-rules level).
    const record = signPromotionRecord(stmt, {
      privateKeyPem: kp.privateKeyPem,
      signer: "ci-operator",
    });
    const policy = makePolicy(kp.publicKeyPem, record.keyId);
    const result = verifyPromotionRecord(record, policy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("WASM_HASH_MISMATCH");
    }
  });

  it("verification fails when a source contract is missing from target", () => {
    const kp = makeEd25519Keypair();
    const stmt = makeStatement({
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_SRC_A, WASM_A),
        distributor: makeEntry(CONTRACT_SRC_A, WASM_B, { txHash: TX_HASH_2 }),
      },
      targetContracts: {
        payment_stream: makeEntry(CONTRACT_TGT_A, WASM_A, { txHash: TX_HASH_2 }),
        distributor: makeEntry(CONTRACT_TGT_A, WASM_B, { txHash: TX_HASH_2 }),
      },
    });
    // Now remove distributor from target after signing to simulate incomplete set.
    const record = signPromotionRecord(stmt, {
      privateKeyPem: kp.privateKeyPem,
      signer: "ci-operator",
    });
    // Tamper to remove one contract — this also invalidates the signature,
    // which is detected first. What matters is the pipeline catches it.
    const tampered = {
      ...record,
      statement: {
        ...record.statement,
        targetContracts: {
          payment_stream: record.statement.targetContracts["payment_stream"],
        },
      },
    };
    const policy = makePolicy(kp.publicKeyPem, record.keyId);
    const result = verifyPromotionRecord(tampered, policy);
    expect(result.ok).toBe(false);
    // Either SIGNATURE_INVALID (digest mismatch catches it first) or MISSING_CONTRACT.
    if (!result.ok) {
      expect(["SIGNATURE_INVALID", "MISSING_CONTRACT"]).toContain(result.code);
    }
  });

  it("signing rejects an invalid Ed25519 key", () => {
    const stmt = makeStatement();
    expect(() =>
      signPromotionRecord(stmt, { privateKeyPem: "not-a-key", signer: "x" })
    ).toThrow(PromotionError);
  });

  it("signing rejects an empty signer identity", () => {
    const kp = makeEd25519Keypair();
    expect(() =>
      signPromotionRecord(makeStatement(), { privateKeyPem: kp.privateKeyPem, signer: "  " })
    ).toThrow(PromotionError);
  });

  it("isPromotionError distinguishes PromotionError from generic Error", () => {
    const pe = new PromotionError("INVALID_STATEMENT", "msg", "hint");
    const ge = new Error("plain");
    expect(isPromotionError(pe)).toBe(true);
    expect(isPromotionError(ge)).toBe(false);
    expect(isPromotionError(null)).toBe(false);
  });

  it("multi-contract promotion succeeds end-to-end", () => {
    const kp = makeEd25519Keypair();
    const stmt = makeStatement({
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_SRC_A, WASM_A),
        distributor: makeEntry(CONTRACT_SRC_A, WASM_B, { txHash: TX_HASH_2 }),
      },
      targetContracts: {
        payment_stream: makeEntry(CONTRACT_TGT_A, WASM_A, { deploymentLedger: 2_000_001, txHash: TX_HASH_2 }),
        distributor: makeEntry(CONTRACT_TGT_A, WASM_B, { deploymentLedger: 2_000_002, txHash: TX_HASH }),
      },
    });
    const record = signPromotionRecord(stmt, {
      privateKeyPem: kp.privateKeyPem,
      signer: "deploy-bot",
    });
    const result = verifyPromotionRecord(record, makePolicy(kp.publicKeyPem, record.keyId));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.promotedContracts.sort()).toEqual(["distributor", "payment_stream"]);
    }
  });

  it("two different signers produce different keyIds", () => {
    const kp1 = makeEd25519Keypair();
    const kp2 = makeEd25519Keypair();
    const stmt = makeStatement();
    const rec1 = signPromotionRecord(stmt, { privateKeyPem: kp1.privateKeyPem, signer: "s1" });
    const rec2 = signPromotionRecord(stmt, { privateKeyPem: kp2.privateKeyPem, signer: "s2" });
    expect(rec1.keyId).not.toBe(rec2.keyId);
  });

  it("keyId override is preserved in the signed record", () => {
    const kp = makeEd25519Keypair();
    const record = signPromotionRecord(makeStatement(), {
      privateKeyPem: kp.privateKeyPem,
      signer: "ci",
      keyId: "custom-key-id",
    });
    expect(record.keyId).toBe("custom-key-id");
  });

  it("verification still passes when statement has an optional note field", () => {
    const kp = makeEd25519Keypair();
    const stmt = makeStatement({ note: "quarterly production release" });
    const record = signPromotionRecord(stmt, {
      privateKeyPem: kp.privateKeyPem,
      signer: "ci",
    });
    const result = verifyPromotionRecord(record, makePolicy(kp.publicKeyPem, record.keyId));
    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Boundary cases
// ---------------------------------------------------------------------------

describe("promotion boundary cases", () => {
  it("wasmHash with uppercase hex is rejected in contractEntry validation", () => {
    const stmt = makeStatement({
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_SRC_A, WASM_A.toUpperCase()),
      },
    });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });

  it("wasmHash of exactly 64 chars is accepted", () => {
    const stmt = makeStatement({
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_SRC_A, "a".repeat(64)),
      },
      targetContracts: {
        payment_stream: makeEntry(CONTRACT_TGT_A, "a".repeat(64), { txHash: TX_HASH_2 }),
      },
    });
    expect(() => validatePromotionStatement(stmt)).not.toThrow();
  });

  it("wasmHash of 63 chars is rejected", () => {
    const stmt = makeStatement({
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_SRC_A, "a".repeat(63)),
      },
    });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });

  it("sourceCommit of exactly 40 hex chars is accepted", () => {
    const stmt = makeStatement({ sourceCommit: "f".repeat(40) });
    expect(() => validatePromotionStatement(stmt)).not.toThrow();
  });

  it("sourceCommit of 39 chars is rejected", () => {
    const stmt = makeStatement({ sourceCommit: "f".repeat(39) });
    const err = (() => { try { validatePromotionStatement(stmt); } catch (e) { return e; } })() as PromotionError;
    expect(err.code).toBe("STALE_BUILD");
  });

  it("deploymentLedger of exactly 1 is accepted", () => {
    const stmt = makeStatement({
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_SRC_A, WASM_A, { deploymentLedger: 1 }),
      },
    });
    expect(() => validatePromotionStatement(stmt)).not.toThrow();
  });

  it("non-integer deploymentLedger is rejected", () => {
    const stmt = makeStatement({
      sourceContracts: {
        payment_stream: { ...makeEntry(CONTRACT_SRC_A, WASM_A), deploymentLedger: 1.5 },
      },
    });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });

  it("non-semver specVersion is rejected", () => {
    const stmt = makeStatement({
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_SRC_A, WASM_A, { specVersion: "v1" }),
      },
    });
    expect(() => validatePromotionStatement(stmt)).toThrow(PromotionError);
  });
});
