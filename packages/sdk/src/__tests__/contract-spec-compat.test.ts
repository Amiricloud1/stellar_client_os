import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BASELINE_SCHEMA_VERSION,
  DEFAULT_BASELINE_PATH,
  buildBaseline,
  compareBaselines,
  compareContractSpecs,
  extractContractSpec,
  formatReport,
  loadBaseline,
  writeBaseline,
} from "../../scripts/check-contract-spec-compat.js";

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "spec-compat-"));
}

function writeGeneratedContract(root: string, name: string, source: string) {
  const dir = path.join(root, name, "src");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.ts"), source);
}

const BASE_CONTRACT = `import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type { u32, u64, i128, Option } from "@stellar/stellar-sdk/contract";
export type StreamStatus = {tag: "Active", values: void} | {tag: "Paused", values: void};
export interface Stream {
  id: u64;
  amount: i128;
  status: StreamStatus;
}
export const Errors = {
  1: {message:"AlreadyInitialized"},
  2: {message:"NotInitialized"}
}
export interface Client {
  /**
   * Get stream.
   */
  get_stream: ({stream_id}: {stream_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Stream>>
  /**
   * Initialize.
   */
  initialize: ({admin, fee}: {admin: string, fee: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>
}
export class Client extends ContractClient {
  constructor(public readonly options: ContractClientOptions) {
    super(new ContractSpec([ "AAAAAQ==", "AAAABQ==" ]), options)
  }
}
`;

function makeContractSource(overrides: {
  specEntries?: string[];
  errors?: Record<number, string>;
  types?: string;
  methods?: string;
} = {}) {
  const spec = overrides.specEntries ?? ["AAAAAQ==", "AAAABQ=="];
  const errors = overrides.errors ?? { 1: "AlreadyInitialized", 2: "NotInitialized" };
  const errorsBlock = Object.entries(errors)
    .map(([k, v]) => `  ${k}: {message:"${v}"}`)
    .join(",\n");
  return `import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type { u32, u64, i128, Option } from "@stellar/stellar-sdk/contract";
export type StreamStatus = {tag: "Active", values: void} | {tag: "Paused", values: void};
${overrides.types ?? `export interface Stream {\n  id: u64;\n  amount: i128;\n  status: StreamStatus;\n}`}
export const Errors = {
${errorsBlock}
}
export interface Client {
${overrides.methods ?? `  get_stream: ({stream_id}: {stream_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Stream>>\n  initialize: ({admin, fee}: {admin: string, fee: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>`}
}
export class Client extends ContractClient {
  constructor(public readonly options: ContractClientOptions) {
    super(new ContractSpec([ ${spec.map((s) => `"${s}"`).join(", ")} ]), options)
  }
}
`;
}

describe("contract spec compatibility", () => {
  it("extracts a deterministic contract spec snapshot", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const spec = extractContractSpec("payment-stream", root);

    expect(spec.contract).toBe("payment-stream");
    expect(spec.specEntries).toEqual(["AAAAAQ==", "AAAABQ=="]);
    expect(spec.errors).toEqual({ "1": "AlreadyInitialized", "2": "NotInitialized" });
    expect(spec.methods.map((m) => m.name)).toEqual(["get_stream", "initialize"]);
    expect(spec.methods.find((m) => m.name === "initialize")?.params).toEqual([
      {
        kind: "object",
        optional: false,
        fields: [
          { name: "admin", optional: false, type: "string" },
          { name: "fee", optional: false, type: "u32" },
        ],
      },
    ]);
    expect(spec.types.find((t) => t.name === "Stream")).toMatchObject({ kind: "interface" });
  });

  it("builds and writes a versioned baseline", () => {
    const root = mkTempDir();
    const out = path.join(root, "baseline.json");
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    writeGeneratedContract(root, "distributor", BASE_CONTRACT.replace(/payment-stream/g, "distributor"));

    const { baselinePath, baseline } = writeBaseline(out, root);
    expect(baselinePath).toBe(out);
    expect(baseline.schemaVersion).toBe(BASELINE_SCHEMA_VERSION);
    expect(Object.keys(baseline.contracts).sort()).toEqual(["distributor", "payment-stream"]);

    const loaded = loadBaseline(out);
    expect(loaded.schemaVersion).toBe(1);
    expect(loaded.contracts["payment-stream"].methods.length).toBe(2);
  });

  it("reports no drift for identical specs", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    const current = buildBaseline(["payment-stream"], root);
    const report = compareBaselines(baseline, current);

    expect(report.ok).toBe(true);
    expect(report.breakingCount).toBe(0);
    expect(report.additiveCount).toBe(0);
    expect(formatReport(report, { baselinePath: "baseline.json" })).toContain("PASS");
  });

  it("classifies added methods as additive", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);

    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({
        methods: `  get_stream: ({stream_id}: {stream_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Stream>>\n  get_stream_v2: ({stream_id}: {stream_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Stream>>\n  initialize: ({admin, fee}: {admin: string, fee: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>`,
      }),
    );
    const current = buildBaseline(["payment-stream"], root);
    const report = compareBaselines(baseline, current);

    expect(report.ok).toBe(true);
    expect(report.breakingCount).toBe(0);
    expect(report.additive.some((c) => c.kind === "method_added" && c.message.includes("get_stream_v2"))).toBe(true);
    expect(formatReport(report, { baselinePath: "baseline.json" })).toContain("additive");
    expect(formatReport(report, { baselinePath: "baseline.json" })).toContain("minor version");
  });

  it("classifies new optional arg as additive", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({
        methods: `  get_stream: ({stream_id, include_meta}: {stream_id: u64, include_meta?: boolean}, options?: MethodOptions) => Promise<AssembledTransaction<Stream>>\n  initialize: ({admin, fee}: {admin: string, fee: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>`,
      }),
    );
    const report = compareBaselines(baseline, buildBaseline(["payment-stream"], root));
    expect(report.ok).toBe(true);
    expect(report.additive.some((c) => c.message.includes("optional arg 'include_meta' added"))).toBe(true);
  });
});

describe("contract spec compatibility - breaking changes", () => {
  it("fails when a method is removed", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({
        methods: `  initialize: ({admin, fee}: {admin: string, fee: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>`,
      }),
    );
    const report = compareBaselines(baseline, buildBaseline(["payment-stream"], root));
    expect(report.ok).toBe(false);
    expect(report.breaking.some((c) => c.kind === "method_removed" && c.method === "get_stream")).toBe(true);
    const text = formatReport(report, { baselinePath: "packages/sdk/contract-spec-baselines/baseline.json" });
    expect(text).toContain("FAIL");
    expect(text).toContain("major version");
  });

  it("fails when a required arg is added", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({
        methods: `  get_stream: ({stream_id, ledger}: {stream_id: u64, ledger: u32}, options?: MethodOptions) => Promise<AssembledTransaction<Stream>>\n  initialize: ({admin, fee}: {admin: string, fee: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>`,
      }),
    );
    const report = compareBaselines(baseline, buildBaseline(["payment-stream"], root));
    expect(report.ok).toBe(false);
    expect(report.breaking.some((c) => c.message.includes("required arg 'ledger' added"))).toBe(true);
  });

  it("fails when an arg type changes", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({
        methods: `  get_stream: ({stream_id}: {stream_id: string}, options?: MethodOptions) => Promise<AssembledTransaction<Stream>>\n  initialize: ({admin, fee}: {admin: string, fee: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>`,
      }),
    );
    const report = compareBaselines(baseline, buildBaseline(["payment-stream"], root));
    expect(report.ok).toBe(false);
    expect(report.breaking.some((c) => c.message.includes("arg 'stream_id' type changed"))).toBe(true);
  });

  it("fails when return type changes", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({
        methods: `  get_stream: ({stream_id}: {stream_id: u64}, options?: MethodOptions) => Promise<AssembledTransaction<Option<Stream>>>\n  initialize: ({admin, fee}: {admin: string, fee: u32}, options?: MethodOptions) => Promise<AssembledTransaction<null>>`,
      }),
    );
    const report = compareBaselines(baseline, buildBaseline(["payment-stream"], root));
    expect(report.ok).toBe(false);
    expect(report.breaking.some((c) => c.kind === "return_type_changed")).toBe(true);
  });

  it("fails when an error code is removed or repurposed", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({ errors: { 1: "AlreadyInitialized", 2: "DifferentMeaning" } }),
    );
    const report = compareBaselines(baseline, buildBaseline(["payment-stream"], root));
    expect(report.ok).toBe(false);
    expect(report.breaking.some((c) => c.kind === "error_changed" && c.code === "2")).toBe(true);
  });

  it("fails when an exported type field is removed or changed", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({
        types: `export interface Stream {\n  id: u64;\n  amount: u64;\n  status: StreamStatus;\n}`,
      }),
    );
    const report = compareBaselines(baseline, buildBaseline(["payment-stream"], root));
    expect(report.ok).toBe(false);
    expect(report.breaking.some((c) => c.kind === "field_type_changed" && c.message.includes("amount"))).toBe(true);
  });

  it("fails when a contract disappears from generated bindings", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    writeGeneratedContract(root, "distributor", BASE_CONTRACT);
    const baseline = buildBaseline(["distributor", "payment-stream"], root);

    fs.rmSync(path.join(root, "distributor"), { recursive: true, force: true });
    const current = buildBaseline(["payment-stream"], root);
    const report = compareBaselines(baseline, current);
    expect(report.ok).toBe(false);
    expect(report.breaking.some((c) => c.kind === "contract_removed")).toBe(true);
  });

  it("treats new error codes and spec entries as additive", () => {
    const root = mkTempDir();
    writeGeneratedContract(root, "payment-stream", BASE_CONTRACT);
    const baseline = buildBaseline(["payment-stream"], root);
    writeGeneratedContract(
      root,
      "payment-stream",
      makeContractSource({
        errors: { 1: "AlreadyInitialized", 2: "NotInitialized", 3: "Paused" },
        specEntries: ["AAAAAQ==", "AAAABQ==", "AAAACA=="],
      }),
    );
    const report = compareBaselines(baseline, buildBaseline(["payment-stream"], root));
    expect(report.ok).toBe(true);
    expect(report.additive.some((c) => c.kind === "error_added")).toBe(true);
    expect(report.additive.some((c) => c.kind === "spec_entry_added")).toBe(true);
  });

  it("checks the real repo baseline against current generated bindings", () => {
    // Boundary/smoke: committed baseline must match committed generated bindings.
    const baseline = loadBaseline(DEFAULT_BASELINE_PATH);
    const sdkRoot = path.resolve(path.dirname(DEFAULT_BASELINE_PATH), "..");
    const current = buildBaseline(undefined, path.resolve(sdkRoot, "src/generated"));
    const report = compareBaselines(baseline, current);
    expect(report.breakingCount).toBe(0);
  });
});
