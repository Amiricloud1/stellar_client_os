#!/usr/bin/env node
/**
 * Compares generated Soroban contract bindings against a versioned compatibility
 * baseline and classifies interface drift as additive or breaking.
 *
 * Usage:
 *   node scripts/check-contract-spec-compat.js            # check mode (CI)
 *   node scripts/check-contract-spec-compat.js --write-baseline
 *   node scripts/check-contract-spec-compat.js --baseline <path>
 *   node scripts/check-contract-spec-compat.js --json
 *
 * Exit codes:
 *   0 - compatible (or baseline written)
 *   1 - breaking/unreviewed drift detected, or usage/config error
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sdkRoot = path.resolve(__dirname, "..");
const generatedRoot = path.resolve(sdkRoot, "src/generated");
export const DEFAULT_BASELINE_PATH = path.resolve(
  sdkRoot,
  "contract-spec-baselines/baseline.json"
);
export const BASELINE_SCHEMA_VERSION = 1;

function parseArgs(argv) {
  const args = {
    writeBaseline: false,
    json: false,
    baselinePath: DEFAULT_BASELINE_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--write-baseline") args.writeBaseline = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--baseline") {
      const value = argv[++i];
      if (!value) throw new Error("--baseline requires a path");
      args.baselinePath = path.resolve(value);
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function readText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function listGeneratedContracts(root = generatedRoot) {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(root, name, "src/index.ts")))
    .sort();
}

function normalizeWhitespace(value) {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeType(value) {
  // Stable normalization for semantically equivalent generated formatting.
  return normalizeWhitespace(value)
    .replace(/\s*([{}:,;()<>])\s*/g, "$1")
    .replace(/;\}/g, "}")
    .replace(/\|\s*/g, "| ")
    .replace(/\s*\|\s*/g, " | ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseSpecEntries(source) {
  const match = source.match(/new ContractSpec\(\[([\s\S]*?)\]\)/);
  if (!match) return [];
  const entries = [...match[1].matchAll(/"([A-Za-z0-9+/=]+)"/g)].map((m) => m[1]);
  return entries.sort();
}

function parseErrors(source) {
  const errors = {};
  const match = source.match(/export const Errors\s*=\s*\{([\s\S]*?)\n\};?/);
  if (!match) return errors;
  for (const m of match[1].matchAll(/(\d+)\s*:\s*\{\s*message\s*:\s*"([^"]+)"\s*\}/g)) {
    errors[String(m[1])] = m[2];
  }
  return errors;
}

function splitTopLevel(input, delimiter = ",") {
  const parts = [];
  let current = "";
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let depthAngle = 0;
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const prev = input[i - 1];
    if (quote) {
      current += ch;
      if (ch === quote && prev !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket--;
    else if (ch === "<") depthAngle++;
    else if (ch === ">" && depthAngle > 0) depthAngle--;
    if (
      ch === delimiter &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0 &&
      depthAngle === 0
    ) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseClientMethods(source) {
  const match = source.match(/export interface Client\s*\{([\s\S]*?)\n\}\n/);
  if (!match) return [];
  const body = match[1];
  // Strip doc comments for easier parsing.
  const withoutDocs = body.replace(/\/\*\*[\s\S]*?\*\//g, "");
  const methods = [];
  // Match "name: (<args>) => Promise<AssembledTransaction<RET>>"
  const re =
    /^\s*([A-Za-z0-9_]+)\s*:\s*\(([\s\S]*?)\)\s*=>\s*Promise<AssembledTransaction<([\s\S]*?)>>\s*$/gm;
  let m;
  while ((m = re.exec(withoutDocs)) !== null) {
    const name = m[1];
    const rawParams = normalizeWhitespace(m[2]);
    const returns = normalizeType(m[3]);
    const params = parseParams(rawParams);
    methods.push({ name, params, returns });
  }
  // Fallback: also capture method-style signatures.
  const reMethod =
    /^\s*([A-Za-z0-9_]+)\s*\(([\s\S]*?)\)\s*:\s*Promise<AssembledTransaction<([\s\S]*?)>>\s*;?\s*$/gm;
  while ((m = reMethod.exec(withoutDocs)) !== null) {
    const name = m[1];
    if (methods.some((x) => x.name === name)) continue;
    methods.push({
      name,
      params: parseParams(normalizeWhitespace(m[2])),
      returns: normalizeType(m[3]),
    });
  }
  methods.sort((a, b) => a.name.localeCompare(b.name));
  return methods;
}

function parseParams(rawParams) {
  if (!rawParams) return [];
  const top = splitTopLevel(rawParams);
  // Generated bindings usually have one object arg + optional options arg.
  const params = [];
  for (const part of top) {
    if (!part) continue;
    const optional = /^[A-Za-z0-9_]+\?\s*:/.test(part) || part.includes("?:");
    // object param: {a, b}: {a: T, b: U}
    const objMatch = part.match(/^\{([\s\S]*)\}\s*:\s*\{([\s\S]*)\}$/);
    if (objMatch) {
      const names = splitTopLevel(objMatch[1]).map((s) => s.replace(/\?$/, "").trim());
      const typeFields = splitTopLevel(objMatch[2]).map((field) => {
        const idx = field.indexOf(":");
        if (idx === -1) return { name: field.trim(), type: "unknown", optional: false };
        const left = field.slice(0, idx).trim();
        const type = normalizeType(field.slice(idx + 1).trim());
        const fieldOptional = left.endsWith("?");
        return {
          name: left.replace(/\?$/, "").trim(),
          type,
          optional: fieldOptional,
        };
      });
      // Preserve declared order by names where possible.
      const ordered = names.length === typeFields.length && names.every((n, i) => n === typeFields[i].name)
        ? typeFields
        : typeFields.sort((a, b) => a.name.localeCompare(b.name));
      params.push({ kind: "object", optional, fields: ordered });
      continue;
    }
    // named param: foo: Type
    const named = part.match(/^([A-Za-z0-9_]+)\??\s*:\s*([\s\S]+)$/);
    if (named) {
      params.push({
        kind: "named",
        name: named[1],
        optional,
        type: normalizeType(named[2]),
      });
      continue;
    }
    params.push({ kind: "unknown", optional, type: normalizeType(part) });
  }
  return params;
}

function parseExportedTypes(source) {
  const types = [];
  // Interfaces
  const ifaceRe = /^export interface ([A-Za-z0-9_]+)\s*\{([\s\S]*?)^\}/gm;
  let m;
  while ((m = ifaceRe.exec(source)) !== null) {
    const name = m[1];
    if (name === "Client") continue;
    const fields = splitTopLevel(m[2].replace(/\/\*\*[\s\S]*?\*\//g, ""), "\n")
      .flatMap((line) => splitTopLevel(line, ";"))
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const idx = line.indexOf(":");
        if (idx === -1) return null;
        const left = line.slice(0, idx).trim();
        const type = normalizeType(line.slice(idx + 1).trim());
        return {
          name: left.replace(/\?$/, ""),
          optional: left.endsWith("?"),
          type,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
    types.push({ name, kind: "interface", fields });
  }

  // Type aliases (single-line or multi-line up to semicolon)
  const typeRe = /^export type ([A-Za-z0-9_]+)\s*=\s*([\s\S]*?);/gm;
  while ((m = typeRe.exec(source)) !== null) {
    const name = m[1];
    if (name === "Client") continue;
    types.push({ name, kind: "type", value: normalizeType(m[2]) });
  }

  types.sort((a, b) => a.name.localeCompare(b.name));
  return types;
}

export function extractContractSpec(contractName, root = generatedRoot) {
  const indexPath = path.join(root, contractName, "src/index.ts");
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Generated binding not found for contract '${contractName}': ${indexPath}`);
  }
  const source = readText(indexPath);
  return {
    contract: contractName,
    specEntries: parseSpecEntries(source),
    methods: parseClientMethods(source),
    errors: parseErrors(source),
    types: parseExportedTypes(source),
  };
}

export function buildBaseline(contracts, root = generatedRoot) {
  const names = contracts?.length ? [...contracts].sort() : listGeneratedContracts(root);
  if (names.length === 0) {
    throw new Error(`No generated contract bindings found under ${root}`);
  }
  const contractMap = {};
  for (const name of names) {
    contractMap[name] = extractContractSpec(name, root);
  }
  return {
    schemaVersion: BASELINE_SCHEMA_VERSION,
    kind: "fundable-sdk-contract-spec-baseline",
    generatedAt: "deterministic",
    source: "packages/sdk/src/generated/*/src/index.ts",
    contracts: contractMap,
  };
}

function stableStringify(value) {
  return JSON.stringify(value, null, 2) + "\n";
}

export function writeBaseline(baselinePath = DEFAULT_BASELINE_PATH, root = generatedRoot) {
  const baseline = buildBaseline(undefined, root);
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, stableStringify(baseline));
  return { baselinePath, baseline };
}

export function loadBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  if (!fs.existsSync(baselinePath)) {
    throw new Error(
      `Compatibility baseline not found: ${baselinePath}. ` +
        "Run `pnpm --filter @fundable/sdk check:spec-compat:write-baseline` to create one."
    );
  }
  const parsed = JSON.parse(readText(baselinePath));
  if (parsed.schemaVersion !== BASELINE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported baseline schemaVersion ${parsed.schemaVersion}; expected ${BASELINE_SCHEMA_VERSION}`
    );
  }
  if (!parsed.contracts || typeof parsed.contracts !== "object") {
    throw new Error("Invalid baseline: missing contracts map");
  }
  return parsed;
}

function indexByName(items, key = "name") {
  const map = new Map();
  for (const item of items || []) map.set(item[key], item);
  return map;
}

function diffObjectParams(baseParams, currentParams) {
  // For generated client methods we expect a single object param (args) plus optional options.
  const changes = { breaking: [], additive: [] };
  const baseObj = baseParams.find((p) => p.kind === "object");
  const curObj = currentParams.find((p) => p.kind === "object");
  if (!baseObj && !curObj) return changes;
  if (baseObj && !curObj) {
    changes.breaking.push("method args object removed/changed shape");
    return changes;
  }
  if (!baseObj && curObj) {
    // Adding an args object where none existed is breaking for call shape.
    changes.breaking.push("method args object added where none existed");
    return changes;
  }
  const baseFields = indexByName(baseObj.fields);
  const curFields = indexByName(curObj.fields);
  for (const [name, bf] of baseFields) {
    const cf = curFields.get(name);
    if (!cf) {
      changes.breaking.push(`arg '${name}' removed`);
      continue;
    }
    if (bf.type !== cf.type) {
      changes.breaking.push(`arg '${name}' type changed: ${bf.type} -> ${cf.type}`);
    }
    if (!bf.optional && cf.optional) {
      changes.breaking.push(`arg '${name}' became optional`);
    }
    if (bf.optional && !cf.optional) {
      changes.breaking.push(`arg '${name}' became required`);
    }
  }
  for (const [name, cf] of curFields) {
    if (!baseFields.has(name)) {
      if (cf.optional) {
        changes.additive.push(`optional arg '${name}' added (${cf.type})`);
      } else {
        changes.breaking.push(`required arg '${name}' added (${cf.type})`);
      }
    }
  }
  // Also detect non-object param drift (rare) conservatively.
  const baseOther = baseParams.filter((p) => p.kind !== "object");
  const curOther = currentParams.filter((p) => p.kind !== "object");
  if (JSON.stringify(baseOther) !== JSON.stringify(curOther)) {
    // If only difference is adding trailing optional params, treat as additive.
    let additiveOnly = true;
    for (let i = 0; i < baseOther.length; i++) {
      if (JSON.stringify(baseOther[i]) !== JSON.stringify(curOther[i])) {
        additiveOnly = false;
        break;
      }
    }
    if (additiveOnly && curOther.length > baseOther.length) {
      const added = curOther.slice(baseOther.length);
      if (added.every((p) => p.optional)) {
        changes.additive.push(`optional trailing param(s) added: ${added.map((p)=>p.name||p.kind).join(", ")}`);
      } else {
        changes.breaking.push("required trailing param(s) added");
      }
    } else if (JSON.stringify(baseOther) !== JSON.stringify(curOther)) {
      changes.breaking.push("method parameter shape changed");
    }
  }
  return changes;
}

function diffMethods(baseMethods, currentMethods) {
  const breaking = [];
  const additive = [];
  const base = indexByName(baseMethods);
  const cur = indexByName(currentMethods);
  for (const [name, bm] of base) {
    const cm = cur.get(name);
    if (!cm) {
      breaking.push({ kind: "method_removed", method: name, message: `Method '${name}' was removed` });
      continue;
    }
    if (bm.returns !== cm.returns) {
      breaking.push({
        kind: "return_type_changed",
        method: name,
        message: `Method '${name}' return type changed: ${bm.returns} -> ${cm.returns}`,
      });
    }
    const pd = diffObjectParams(bm.params, cm.params);
    for (const msg of pd.breaking) {
      breaking.push({ kind: "method_signature_changed", method: name, message: `Method '${name}': ${msg}` });
    }
    for (const msg of pd.additive) {
      additive.push({ kind: "method_signature_additive", method: name, message: `Method '${name}': ${msg}` });
    }
  }
  for (const [name] of cur) {
    if (!base.has(name)) {
      additive.push({ kind: "method_added", method: name, message: `Method '${name}' was added` });
    }
  }
  return { breaking, additive };
}

function diffErrors(baseErrors = {}, currentErrors = {}) {
  const breaking = [];
  const additive = [];
  for (const [code, msg] of Object.entries(baseErrors)) {
    if (!(code in currentErrors)) {
      breaking.push({ kind: "error_removed", code, message: `Error code ${code} ('${msg}') was removed` });
      continue;
    }
    if (currentErrors[code] !== msg) {
      breaking.push({
        kind: "error_changed",
        code,
        message: `Error code ${code} message changed: '${msg}' -> '${currentErrors[code]}'`,
      });
    }
  }
  for (const [code, msg] of Object.entries(currentErrors)) {
    if (!(code in baseErrors)) {
      additive.push({ kind: "error_added", code, message: `Error code ${code} ('${msg}') was added` });
    }
  }
  return { breaking, additive };
}

function diffTypes(baseTypes = [], currentTypes = []) {
  const breaking = [];
  const additive = [];
  const base = indexByName(baseTypes);
  const cur = indexByName(currentTypes);
  for (const [name, bt] of base) {
    const ct = cur.get(name);
    if (!ct) {
      breaking.push({ kind: "type_removed", type: name, message: `Exported type '${name}' was removed` });
      continue;
    }
    if (bt.kind !== ct.kind) {
      breaking.push({ kind: "type_kind_changed", type: name, message: `Type '${name}' changed kind: ${bt.kind} -> ${ct.kind}` });
      continue;
    }
    if (bt.kind === "type") {
      if (bt.value !== ct.value) {
        breaking.push({ kind: "type_changed", type: name, message: `Type alias '${name}' changed: ${bt.value} -> ${ct.value}` });
      }
      continue;
    }
    // interface
    const bf = indexByName(bt.fields || []);
    const cf = indexByName(ct.fields || []);
    for (const [fname, fbase] of bf) {
      const fcur = cf.get(fname);
      if (!fcur) {
        breaking.push({ kind: "field_removed", type: name, message: `Type '${name}' field '${fname}' was removed` });
        continue;
      }
      if (fbase.type !== fcur.type) {
        breaking.push({
          kind: "field_type_changed",
          type: name,
          message: `Type '${name}' field '${fname}' type changed: ${fbase.type} -> ${fcur.type}`,
        });
      }
      if (!fbase.optional && fcur.optional) {
        // making response/object field optional weakens consumer guarantee; treat as breaking.
        breaking.push({
          kind: "field_became_optional",
          type: name,
          message: `Type '${name}' field '${fname}' became optional`,
        });
      }
      if (fbase.optional && !fcur.optional) {
        // tightening optional -> required is also breaking for producers/compat surfaces.
        breaking.push({
          kind: "field_became_required",
          type: name,
          message: `Type '${name}' field '${fname}' became required`,
        });
      }
    }
    for (const [fname, fcur] of cf) {
      if (!bf.has(fname)) {
        additive.push({
          kind: "field_added",
          type: name,
          message: `Type '${name}' field '${fname}' was added (${fcur.optional ? "optional" : "required"} ${fcur.type})`,
        });
      }
    }
  }
  for (const [name] of cur) {
    if (!base.has(name)) {
      additive.push({ kind: "type_added", type: name, message: `Exported type '${name}' was added` });
    }
  }
  return { breaking, additive };
}

function diffSpecEntries(baseEntries = [], currentEntries = []) {
  // XDR spec entries are opaque here; exact set change is reported. Removal/change is breaking,
  // pure additions are additive. We compare as sorted multiset strings.
  const breaking = [];
  const additive = [];
  const baseCounts = new Map();
  const curCounts = new Map();
  for (const e of baseEntries) baseCounts.set(e, (baseCounts.get(e) || 0) + 1);
  for (const e of currentEntries) curCounts.set(e, (curCounts.get(e) || 0) + 1);
  for (const [e, count] of baseCounts) {
    const cur = curCounts.get(e) || 0;
    if (cur < count) {
      breaking.push({
        kind: "spec_entry_removed",
        message: `Contract spec XDR entry removed/changed (${count - cur} occurrence(s))`,
      });
    }
  }
  for (const [e, count] of curCounts) {
    const base = baseCounts.get(e) || 0;
    if (base < count) {
      additive.push({
        kind: "spec_entry_added",
        message: `Contract spec XDR entry added (${count - base} occurrence(s))`,
      });
    }
  }
  return { breaking, additive };
}

export function compareContractSpecs(baselineContract, currentContract) {
  const result = {
    contract: currentContract.contract,
    breaking: [],
    additive: [],
  };
  if (!baselineContract) {
    result.additive.push({
      kind: "contract_added",
      message: `Contract '${currentContract.contract}' is new relative to baseline`,
    });
    return result;
  }

  const m = diffMethods(baselineContract.methods || [], currentContract.methods || []);
  const e = diffErrors(baselineContract.errors || {}, currentContract.errors || {});
  const t = diffTypes(baselineContract.types || [], currentContract.types || []);
  const s = diffSpecEntries(baselineContract.specEntries || [], currentContract.specEntries || []);
  result.breaking.push(...m.breaking, ...e.breaking, ...t.breaking, ...s.breaking);
  result.additive.push(...m.additive, ...e.additive, ...t.additive, ...s.additive);
  return result;
}

export function compareBaselines(baseline, current) {
  const contracts = [];
  const baseContracts = baseline.contracts || {};
  const curContracts = current.contracts || {};
  const names = [...new Set([...Object.keys(baseContracts), ...Object.keys(curContracts)])].sort();
  for (const name of names) {
    if (!curContracts[name]) {
      contracts.push({
        contract: name,
        breaking: [{ kind: "contract_removed", message: `Contract '${name}' was removed from generated bindings` }],
        additive: [],
      });
      continue;
    }
    contracts.push(compareContractSpecs(baseContracts[name], curContracts[name]));
  }
  const breaking = contracts.flatMap((c) => c.breaking.map((b) => ({ contract: c.contract, ...b })));
  const additive = contracts.flatMap((c) => c.additive.map((a) => ({ contract: c.contract, ...a })));
  return {
    ok: breaking.length === 0,
    breakingCount: breaking.length,
    additiveCount: additive.length,
    contracts,
    breaking,
    additive,
  };
}

function readSdkVersion() {
  try {
    const pkg = JSON.parse(readText(path.resolve(sdkRoot, "package.json")));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function bumpMajor(version) {
  const m = version.match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!m) return "<next-major>";
  return `${Number(m[1]) + 1}.0.0`;
}
function bumpMinor(version) {
  const m = version.match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!m) return "<next-minor>";
  return `${m[1]}.${Number(m[2]) + 1}.0`;
}

export function formatReport(report, { baselinePath = DEFAULT_BASELINE_PATH } = {}) {
  const version = readSdkVersion();
  const lines = [];
  lines.push("Contract spec compatibility check");
  lines.push(`Baseline: ${path.relative(path.resolve(sdkRoot, ".."), baselinePath)}`);
  lines.push(`Generated: packages/sdk/src/generated/*/src/index.ts`);
  lines.push("");

  if (report.breakingCount === 0 && report.additiveCount === 0) {
    lines.push("PASS: No contract interface drift detected.");
    return lines.join("\n");
  }

  if (report.breakingCount > 0) {
    lines.push(`FAIL: ${report.breakingCount} breaking change(s) detected.`);
  } else {
    lines.push(`PASS: ${report.additiveCount} additive change(s) detected (no breaking changes).`);
  }

  for (const contract of report.contracts) {
    if (contract.breaking.length === 0 && contract.additive.length === 0) continue;
    lines.push("");
    lines.push(`[${contract.contract}]`);
    for (const b of contract.breaking) lines.push(`  BREAKING: ${b.message}`);
    for (const a of contract.additive) lines.push(`  ADDITIVE: ${a.message}`);
  }

  lines.push("");
  if (report.breakingCount > 0) {
    lines.push("Release guidance:");
    lines.push(`- Bump @fundable/sdk major version (current ${version} -> ${bumpMajor(version)}).`);
    lines.push("- Update the compatibility baseline only after the breaking change is reviewed and approved.");
    lines.push("- Regenerate bindings and run: pnpm --filter @fundable/sdk check:spec-compat");
    lines.push("- If intentional, refresh baseline: pnpm --filter @fundable/sdk check:spec-compat:write-baseline");
  } else {
    lines.push("Release guidance:");
    lines.push(`- Additive-only drift: bump @fundable/sdk minor version (current ${version} -> ${bumpMinor(version)}) or patch per release policy.`);
    lines.push("- Refresh baseline to acknowledge reviewed additive changes: pnpm --filter @fundable/sdk check:spec-compat:write-baseline");
  }
  return lines.join("\n");
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(
      "Usage: node scripts/check-contract-spec-compat.js [--write-baseline] [--baseline <path>] [--json]"
    );
    return 0;
  }

  if (args.writeBaseline) {
    const { baselinePath } = writeBaseline(args.baselinePath, generatedRoot);
    const msg = `Wrote contract spec compatibility baseline: ${path.relative(process.cwd(), baselinePath)}`;
    if (args.json) console.log(JSON.stringify({ ok: true, wroteBaseline: baselinePath }));
    else console.log(msg);
    return 0;
  }

  const baseline = loadBaseline(args.baselinePath);
  const current = buildBaseline(undefined, generatedRoot);
  const report = compareBaselines(baseline, current);
  const text = formatReport(report, { baselinePath: args.baselinePath });

  if (args.json) console.log(JSON.stringify(report, null, 2));
  else console.log(text);

  return report.breakingCount > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(`[check-contract-spec-compat] ${err.message}`);
    process.exit(1);
  }
}
