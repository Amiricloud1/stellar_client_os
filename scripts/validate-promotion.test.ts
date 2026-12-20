// @vitest-environment node
/**
 * CI promotion-gate tests — issue #380
 *
 * Covers validatePromotionManifest() in scripts/validate-manifest.ts and the
 * --promote mode of run().  All tests are deterministic and file-system-free
 * except for the run() integration test which uses a real temp directory.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validatePromotionManifest, run } from "./validate-manifest.js";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const COMMIT = "abc1234def5678901234567890abcdef12345678";
// Valid Stellar G… public key: G + 55 base-32 chars = 56 total
const DEPLOYER = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNN";

const WASM_A = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const WASM_B = "b2c3d4e5f6a7b2c3d4e5f6a7b2c3d4e5f6a7b2c3d4e5f6a7b2c3d4e5f6a7b2c3";
const WASM_OTHER = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

const CONTRACT_A = "CA3DIUFFHMAWENXSH2NBI7OVOQ7MU6LZMKHRV5ABWGIT24IUG3QKGIJX";
const CONTRACT_B = "CBX5CH2GDKOXXCHTR6OSPYM3HZX3PP2GJI7FYGGHREA232D2F7WV75IH";
const TX_1 = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899";
const TX_2 = "bbccddeeff00112233445566778899aabbccddeeff00112233445566778899aa";

function makeEntry(contractId: string, wasmHash: string, txHash = TX_1, ledger = 1_000_000) {
  return { contractId, wasmHash, specVersion: "0.1.0", deploymentLedger: ledger, txHash };
}

function makeRecord(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    algorithm: "ed25519",
    keyId: "sha256:abc123",
    signer: "deploy-bot",
    signedAt: "2026-01-01T00:00:00Z",
    signature: "base64sighere",
    statement: {
      schemaVersion: 1,
      sourceNetwork: "testnet",
      targetNetwork: "mainnet",
      sourceCommit: COMMIT,
      deployerPublicKey: DEPLOYER,
      promotedAt: "2026-01-01T00:00:00Z",
      sourceContracts: {
        payment_stream: makeEntry(CONTRACT_A, WASM_A),
      },
      targetContracts: {
        payment_stream: makeEntry(CONTRACT_B, WASM_A, TX_2, 2_000_000),
      },
      ...((overrides["statement"] as Record<string, unknown>) ?? {}),
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== "statement")),
  };
}

// ---------------------------------------------------------------------------
// 1. validatePromotionManifest — critical success path
// ---------------------------------------------------------------------------

describe("validatePromotionManifest — critical success", () => {
  it("accepts a fully valid promotion record", () => {
    const result = validatePromotionManifest(makeRecord());
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("accepts a record with multiple contracts that all match", () => {
    const record = makeRecord({
      statement: {
        schemaVersion: 1,
        sourceNetwork: "testnet",
        targetNetwork: "mainnet",
        sourceCommit: COMMIT,
        deployerPublicKey: DEPLOYER,
        promotedAt: "2026-01-01T00:00:00Z",
        sourceContracts: {
          payment_stream: makeEntry(CONTRACT_A, WASM_A),
          distributor: makeEntry(CONTRACT_A, WASM_B, TX_2),
        },
        targetContracts: {
          payment_stream: makeEntry(CONTRACT_B, WASM_A, TX_2, 2_000_001),
          distributor: makeEntry(CONTRACT_B, WASM_B, TX_1, 2_000_002),
        },
      },
    });
    const result = validatePromotionManifest(record);
    expect(result.valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. validatePromotionManifest — failure cases
// ---------------------------------------------------------------------------

describe("validatePromotionManifest — failure cases", () => {
  it("rejects a non-object input", () => {
    expect(validatePromotionManifest(null).valid).toBe(false);
    expect(validatePromotionManifest("string").valid).toBe(false);
    expect(validatePromotionManifest([]).valid).toBe(false);
  });

  it("rejects wrong schemaVersion", () => {
    const result = validatePromotionManifest(makeRecord({ schemaVersion: 2 }));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("schemaVersion"))).toBe(true);
  });

  it("rejects wrong network direction (mainnet→testnet)", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: {
          ...makeRecord().statement,
          sourceNetwork: "mainnet",
          targetNetwork: "testnet",
        },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("sourceNetwork") || e.includes("testnet"))).toBe(true);
  });

  it("rejects missing sourceCommit (stale-build guard)", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: { ...makeRecord().statement, sourceCommit: "" },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("sourceCommit"))).toBe(true);
  });

  it("rejects sourceCommit that is not 40 hex chars", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: { ...makeRecord().statement, sourceCommit: "tooshort" },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("sourceCommit"))).toBe(true);
  });

  it("rejects invalid deployerPublicKey", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: { ...makeRecord().statement, deployerPublicKey: "not-stellar" },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("deployerPublicKey"))).toBe(true);
  });

  it("rejects when a source contract is missing from target", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: {
          ...makeRecord().statement,
          sourceContracts: {
            payment_stream: makeEntry(CONTRACT_A, WASM_A),
            distributor: makeEntry(CONTRACT_A, WASM_B, TX_2),
          },
          targetContracts: {
            payment_stream: makeEntry(CONTRACT_B, WASM_A, TX_2, 2_000_001),
            // distributor missing
          },
        },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("distributor"))).toBe(true);
  });

  it("rejects when wasmHash mismatches between source and target", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: {
          ...makeRecord().statement,
          targetContracts: {
            payment_stream: makeEntry(CONTRACT_B, WASM_OTHER, TX_2, 2_000_000),
          },
        },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("wasmHash mismatch"))).toBe(true);
  });

  it("rejects when target has an extra contract not in source", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: {
          ...makeRecord().statement,
          targetContracts: {
            payment_stream: makeEntry(CONTRACT_B, WASM_A, TX_2, 2_000_000),
            extra_contract: makeEntry(CONTRACT_B, WASM_B, TX_2, 2_000_001),
          },
        },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("extra_contract"))).toBe(true);
  });

  it("reports all errors in one pass, not just the first", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: {
          ...makeRecord().statement,
          sourceCommit: "tooshort",           // error 1
          deployerPublicKey: "BAD",           // error 2
        },
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// 3. Cross-reference against manifests
// ---------------------------------------------------------------------------

describe("validatePromotionManifest — cross-reference with manifests", () => {
  const sourceManifest = {
    network: "testnet" as const,
    networkPassphrase: "Test SDF Network ; September 2015",
    deployedAt: "2026-01-01T00:00:00Z",
    contracts: {
      payment_stream: {
        address: CONTRACT_A,
        wasmHash: WASM_A,
        specVersion: "0.1.0",
        deploymentLedger: 1_000_000,
        txHash: TX_1,
        lifecycleState: "active" as const,
      },
    },
  };

  it("accepts when sourceContracts entries match the source manifest", () => {
    const result = validatePromotionManifest(makeRecord(), { sourceManifest });
    expect(result.valid).toBe(true);
  });

  it("rejects when sourceContracts contractId disagrees with source manifest", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: {
          ...makeRecord().statement,
          sourceContracts: {
            payment_stream: makeEntry(CONTRACT_B, WASM_A), // wrong contractId
          },
        },
      }),
      { sourceManifest }
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("does not match manifest address"))).toBe(true);
  });

  it("rejects when sourceContracts wasmHash disagrees with source manifest", () => {
    const result = validatePromotionManifest(
      makeRecord({
        statement: {
          ...makeRecord().statement,
          sourceContracts: {
            payment_stream: makeEntry(CONTRACT_A, WASM_OTHER), // wrong wasmHash
          },
        },
      }),
      { sourceManifest }
    );
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("does not match manifest wasmHash"))).toBe(true);
  });

  it("warns (not errors) when target contract not yet in mainnet manifest", () => {
    const targetManifest = {
      network: "mainnet" as const,
      networkPassphrase: "Public Global Stellar Network ; September 2015",
      deployedAt: "2026-01-01T00:00:00Z",
      contracts: {}, // no contracts yet
    };
    const result = validatePromotionManifest(makeRecord(), { targetManifest });
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => w.includes("not yet in target manifest"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. run() --promote integration (uses temp directory)
// ---------------------------------------------------------------------------

describe("run() --promote mode", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "promotion-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeRecord(name: string, contents: unknown): string {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, JSON.stringify(contents));
    return p;
  }

  it("exits 0 for a valid promotion record", () => {
    const recordPath = writeRecord("promotion.json", makeRecord());
    const result = run(["--promote", recordPath]);
    expect(result.exitCode).toBe(0);
  });

  it("exits 1 for a promotion record with wasmHash mismatch", () => {
    const record = makeRecord({
      statement: {
        ...makeRecord().statement,
        targetContracts: {
          payment_stream: makeEntry(CONTRACT_B, WASM_OTHER, TX_2, 2_000_000),
        },
      },
    });
    const recordPath = writeRecord("bad-promotion.json", record);
    const result = run(["--promote", recordPath]);
    expect(result.exitCode).toBe(1);
    expect(result.message).toMatch(/invalid/i);
  });

  it("exits 1 when the promotion record file does not exist", () => {
    const result = run(["--promote", path.join(tmpDir, "nonexistent.json")]);
    expect(result.exitCode).toBe(1);
    expect(result.message).toMatch(/not found/i);
  });

  it("exits 1 when the promotion record is not valid JSON", () => {
    const p = path.join(tmpDir, "invalid.json");
    fs.writeFileSync(p, "{ not json }");
    const result = run(["--promote", p]);
    expect(result.exitCode).toBe(1);
    expect(result.message).toMatch(/parse error/i);
  });

  it("exits 1 when --promote flag is given without a file argument", () => {
    const result = run(["--promote"]);
    expect(result.exitCode).toBe(1);
    expect(result.message).toMatch(/usage/i);
  });
});
