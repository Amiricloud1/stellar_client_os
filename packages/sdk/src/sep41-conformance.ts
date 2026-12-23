/**
 * SEP-41 Token Integration Conformance Suite (Issue #329)
 *
 * Makes token assumptions explicit for every contract integration and prevents
 * unsupported SEP-41 behavior (e.g., fee-on-transfer, mutable decimals,
 * missing authorization enforcement, or negative-amount acceptance) from
 * silently entering financial flows.
 */

export const SEP41_CONFORMANCE_SCHEMA_VERSION = "1.0.0" as const;

export type SupportedTokenClass =
  | "SAC_NATIVE"
  | "SAC_ISSUED"
  | "CUSTOM_SEP41";

export type ConformanceCategory =
  | "decimals"
  | "authorization"
  | "transfer_semantics"
  | "failure_behavior";

export interface Sep41CallContext {
  /** Addresses that have authorized the current invocation. */
  authorizedSigners: ReadonlySet<string>;
  /** Current ledger sequence for allowance expiration checks. */
  ledgerSequence: number;
}

/**
 * Minimal SEP-41 token interface under test.
 */
export interface Sep41TokenAdapter {
  readonly contractId: string;
  decimals(): Promise<number> | number;
  name(): Promise<string> | string;
  symbol(): Promise<string> | string;
  balance(id: string): Promise<bigint> | bigint;
  allowance(from: string, spender: string): Promise<bigint> | bigint;
  approve(
    from: string,
    spender: string,
    amount: bigint,
    expirationLedger: number,
    ctx: Sep41CallContext
  ): Promise<void> | void;
  transfer(
    from: string,
    to: string,
    amount: bigint,
    ctx: Sep41CallContext
  ): Promise<void> | void;
  transferFrom(
    spender: string,
    from: string,
    to: string,
    amount: bigint,
    ctx: Sep41CallContext
  ): Promise<void> | void;
  burn?(
    from: string,
    amount: bigint,
    ctx: Sep41CallContext
  ): Promise<void> | void;
}

export interface TokenClassPolicy {
  tokenClass: SupportedTokenClass;
  minDecimals: number;
  maxDecimals: number;
  allowFeeOnTransfer: boolean;
  allowRebasing: boolean;
  allowZeroAmountTransfer: boolean;
  requireStrictAuth: boolean;
  requiredExceptions: string[];
}

export const APPROVED_TOKEN_POLICIES: Readonly<Record<SupportedTokenClass, TokenClassPolicy>> = {
  SAC_NATIVE: {
    tokenClass: "SAC_NATIVE",
    minDecimals: 7,
    maxDecimals: 7,
    allowFeeOnTransfer: false,
    allowRebasing: false,
    allowZeroAmountTransfer: true,
    requireStrictAuth: true,
    requiredExceptions: [
      "Native XLM SAC always uses 7 decimals; burn is not supported on native XLM.",
    ],
  },
  SAC_ISSUED: {
    tokenClass: "SAC_ISSUED",
    minDecimals: 7,
    maxDecimals: 7,
    allowFeeOnTransfer: false,
    allowRebasing: false,
    allowZeroAmountTransfer: true,
    requireStrictAuth: true,
    requiredExceptions: [
      "Classic Stellar issued assets wrapped via SAC use 7 decimals; clawback/freeze flags must be audited before onboarding.",
    ],
  },
  CUSTOM_SEP41: {
    tokenClass: "CUSTOM_SEP41",
    minDecimals: 0,
    maxDecimals: 18,
    allowFeeOnTransfer: false,
    allowRebasing: false,
    allowZeroAmountTransfer: true,
    requireStrictAuth: true,
    requiredExceptions: [
      "Custom SEP-41 contracts must pass full conformance suite and have immutable decimals, exact balance conservation, and no hidden transfer fees.",
    ],
  },
};

export interface Sep41ConformanceCheckResult {
  id: string;
  category: ConformanceCategory;
  description: string;
  passed: boolean;
  error?: string;
}

export interface Sep41ConformanceReport {
  schemaVersion: typeof SEP41_CONFORMANCE_SCHEMA_VERSION;
  contractId: string;
  tokenClass: SupportedTokenClass;
  decimals: number | null;
  name: string | null;
  symbol: string | null;
  passed: boolean;
  approvedForFinancialFlows: boolean;
  checks: Sep41ConformanceCheckResult[];
  violations: string[];
}

export interface Sep41ConformanceOptions {
  tokenClass: SupportedTokenClass;
  alice: string;
  bob: string;
  spender: string;
  initialLedger?: number;
  transferAmount?: bigint;
}

function makeCtx(signers: string[], ledgerSequence: number): Sep41CallContext {
  return {
    authorizedSigners: new Set(signers),
    ledgerSequence,
  };
}

async function expectReject(fn: () => Promise<void> | void): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

/**
 * Runs the reusable SEP-41 conformance suite against a token adapter.
 */
export async function runSep41ConformanceSuite(
  token: Sep41TokenAdapter,
  options: Sep41ConformanceOptions
): Promise<Sep41ConformanceReport> {
  const policy = APPROVED_TOKEN_POLICIES[options.tokenClass];
  const ledger = options.initialLedger ?? 1000;
  const amount = options.transferAmount ?? 1000n;
  const checks: Sep41ConformanceCheckResult[] = [];
  const violations: string[] = [];

  const record = (
    id: string,
    category: ConformanceCategory,
    description: string,
    passed: boolean,
    error?: string
  ) => {
    checks.push({ id, category, description, passed, ...(error ? { error } : {}) });
    if (!passed) {
      violations.push(`[${id}] ${error ?? description}`);
    }
  };

  let decimals: number | null = null;
  let name: string | null = null;
  let symbol: string | null = null;

  // 1. Decimals & Metadata checks
  try {
    const d1 = await token.decimals();
    const d2 = await token.decimals();
    decimals = d1;
    const isInt = Number.isInteger(d1);
    const inBounds = d1 >= policy.minDecimals && d1 <= policy.maxDecimals;
    record(
      "decimals.bounds",
      "decimals",
      `Decimals within [${policy.minDecimals}, ${policy.maxDecimals}] for ${options.tokenClass}`,
      isInt && inBounds,
      !isInt || !inBounds
        ? `Got decimals=${d1}, expected integer in [${policy.minDecimals}, ${policy.maxDecimals}]`
        : undefined
    );
    record(
      "decimals.immutable",
      "decimals",
      "Decimals must be deterministic and immutable across calls",
      d1 === d2,
      d1 !== d2 ? `Decimals changed between calls: ${d1} -> ${d2}` : undefined
    );
  } catch (err) {
    record("decimals.bounds", "decimals", "Decimals readable", false, String(err));
  }

  try {
    name = await token.name();
    symbol = await token.symbol();
    const validMeta =
      typeof name === "string" &&
      name.trim().length > 0 &&
      typeof symbol === "string" &&
      symbol.trim().length > 0;
    record(
      "decimals.metadata",
      "decimals",
      "Token name and symbol must be non-empty strings",
      validMeta,
      validMeta ? undefined : `Invalid metadata: name="${name}", symbol="${symbol}"`
    );
  } catch (err) {
    record("decimals.metadata", "decimals", "Token metadata readable", false, String(err));
  }

  // 2. Authorization checks
  const unauthTransferRejected = await expectReject(() =>
    token.transfer(options.alice, options.bob, amount, makeCtx([], ledger))
  );
  record(
    "auth.transfer_requires_from",
    "authorization",
    "transfer() must reject when 'from' has not authorized the call",
    unauthTransferRejected,
    unauthTransferRejected ? undefined : "Unauthorized transfer() succeeded"
  );

  const unauthApproveRejected = await expectReject(() =>
    token.approve(options.alice, options.spender, amount, ledger + 100, makeCtx([], ledger))
  );
  record(
    "auth.approve_requires_from",
    "authorization",
    "approve() must reject when 'from' has not authorized the call",
    unauthApproveRejected,
    unauthApproveRejected ? undefined : "Unauthorized approve() succeeded"
  );

  // Set valid allowance for transferFrom auth test
  try {
    await token.approve(
      options.alice,
      options.spender,
      amount * 2n,
      ledger + 100,
      makeCtx([options.alice], ledger)
    );
    const unauthTransferFromRejected = await expectReject(() =>
      token.transferFrom(
        options.spender,
        options.alice,
        options.bob,
        amount,
        makeCtx([], ledger)
      )
    );
    record(
      "auth.transfer_from_requires_spender",
      "authorization",
      "transferFrom() must reject when 'spender' has not authorized the call",
      unauthTransferFromRejected,
      unauthTransferFromRejected ? undefined : "Unauthorized transferFrom() succeeded"
    );
  } catch (err) {
    record(
      "auth.transfer_from_requires_spender",
      "authorization",
      "approve/transferFrom auth setup",
      false,
      String(err)
    );
  }

  // 3. Transfer semantics checks
  try {
    const aliceBefore = await token.balance(options.alice);
    const bobBefore = await token.balance(options.bob);
    await token.transfer(options.alice, options.bob, amount, makeCtx([options.alice], ledger));
    const aliceAfter = await token.balance(options.alice);
    const bobAfter = await token.balance(options.bob);

    const exactDebit = aliceBefore - aliceAfter === amount;
    const exactCredit = bobAfter - bobBefore === amount;
    record(
      "transfer.exact_conservation",
      "transfer_semantics",
      "transfer() must conserve exact balance (no fee-on-transfer or rebasing)",
      exactDebit && exactCredit,
      exactDebit && exactCredit
        ? undefined
        : `Balance delta mismatch: aliceDelta=${aliceBefore - aliceAfter}, bobDelta=${bobAfter - bobBefore}, expected=${amount}`
    );
  } catch (err) {
    record(
      "transfer.exact_conservation",
      "transfer_semantics",
      "transfer() exact balance conservation",
      false,
      String(err)
    );
  }

  try {
    const aliceBefore = await token.balance(options.alice);
    await token.transfer(options.alice, options.alice, amount, makeCtx([options.alice], ledger));
    const aliceAfter = await token.balance(options.alice);
    record(
      "transfer.self_transfer_conservation",
      "transfer_semantics",
      "Self-transfer must leave balance unchanged",
      aliceBefore === aliceAfter,
      aliceBefore === aliceAfter
        ? undefined
        : `Self-transfer mutated balance: ${aliceBefore} -> ${aliceAfter}`
    );
  } catch (err) {
    record(
      "transfer.self_transfer_conservation",
      "transfer_semantics",
      "Self-transfer conservation",
      false,
      String(err)
    );
  }

  try {
    const aliceBefore = await token.balance(options.alice);
    const bobBefore = await token.balance(options.bob);
    const allowanceBefore = await token.allowance(options.alice, options.spender);
    await token.transferFrom(
      options.spender,
      options.alice,
      options.bob,
      amount,
      makeCtx([options.spender], ledger)
    );
    const aliceAfter = await token.balance(options.alice);
    const bobAfter = await token.balance(options.bob);
    const allowanceAfter = await token.allowance(options.alice, options.spender);

    const ok =
      aliceBefore - aliceAfter === amount &&
      bobAfter - bobBefore === amount &&
      allowanceBefore - allowanceAfter === amount;
    record(
      "transfer.transfer_from_semantics",
      "transfer_semantics",
      "transferFrom() must transfer exact amount and decrement allowance",
      ok,
      ok
        ? undefined
        : `transferFrom mismatch: allowanceDelta=${allowanceBefore - allowanceAfter}, expected=${amount}`
    );
  } catch (err) {
    record(
      "transfer.transfer_from_semantics",
      "transfer_semantics",
      "transferFrom() semantics",
      false,
      String(err)
    );
  }

  // 4. Failure behavior checks
  const negTransferRejected = await expectReject(() =>
    token.transfer(options.alice, options.bob, -1n, makeCtx([options.alice], ledger))
  );
  record(
    "failure.negative_transfer_rejected",
    "failure_behavior",
    "transfer() must reject negative amounts",
    negTransferRejected,
    negTransferRejected ? undefined : "Negative transfer amount was accepted"
  );

  const negApproveRejected = await expectReject(() =>
    token.approve(options.alice, options.spender, -1n, ledger + 100, makeCtx([options.alice], ledger))
  );
  record(
    "failure.negative_approve_rejected",
    "failure_behavior",
    "approve() must reject negative amounts",
    negApproveRejected,
    negApproveRejected ? undefined : "Negative approve amount was accepted"
  );

  const aliceBal = await token.balance(options.alice);
  const bobBalBeforeOverdraft = await token.balance(options.bob);
  const overdraftRejected = await expectReject(() =>
    token.transfer(
      options.alice,
      options.bob,
      aliceBal + 1n,
      makeCtx([options.alice], ledger)
    )
  );
  const aliceBalAfterOverdraft = await token.balance(options.alice);
  const bobBalAfterOverdraft = await token.balance(options.bob);
  const noPartialMutation =
    aliceBal === aliceBalAfterOverdraft && bobBalBeforeOverdraft === bobBalAfterOverdraft;
  record(
    "failure.insufficient_balance_atomic",
    "failure_behavior",
    "Insufficient balance transfer must fail atomically without mutating balances",
    overdraftRejected && noPartialMutation,
    overdraftRejected && noPartialMutation
      ? undefined
      : `Overdraft rejected=${overdraftRejected}, atomic=${noPartialMutation}`
  );

  // Expired allowance must be rejected
  try {
    await token.approve(
      options.alice,
      options.spender,
      amount,
      ledger + 5,
      makeCtx([options.alice], ledger)
    );
    const expiredRejected = await expectReject(() =>
      token.transferFrom(
        options.spender,
        options.alice,
        options.bob,
        amount,
        makeCtx([options.spender], ledger + 10)
      )
    );
    record(
      "failure.expired_allowance_rejected",
      "failure_behavior",
      "transferFrom() must reject when allowance has expired",
      expiredRejected,
      expiredRejected ? undefined : "Expired allowance was accepted"
    );
  } catch (err) {
    record(
      "failure.expired_allowance_rejected",
      "failure_behavior",
      "Expired allowance check",
      false,
      String(err)
    );
  }

  const passed = violations.length === 0;
  return {
    schemaVersion: SEP41_CONFORMANCE_SCHEMA_VERSION,
    contractId: token.contractId,
    tokenClass: options.tokenClass,
    decimals,
    name,
    symbol,
    passed,
    approvedForFinancialFlows: passed,
    checks,
    violations,
  };
}

export interface InMemorySep41MockConfig {
  contractId: string;
  name: string;
  symbol: string;
  decimals: number;
  initialBalances?: Record<string, bigint>;
  /** Fault injection flags for conformance testing */
  faults?: {
    feeOnTransferBps?: number;
    mutableDecimals?: boolean;
    skipAuthCheck?: boolean;
    allowNegativeAmount?: boolean;
    ignoreAllowanceExpiry?: boolean;
  };
}

/**
 * Deterministic in-memory SEP-41 token implementation with optional fault
 * injection for testing conformance gates.
 */
export class InMemorySep41MockToken implements Sep41TokenAdapter {
  public readonly contractId: string;
  private readonly tokenName: string;
  private readonly tokenSymbol: string;
  private tokenDecimals: number;
  private readonly balances = new Map<string, bigint>();
  private readonly allowances = new Map<string, { amount: bigint; expirationLedger: number }>();
  private readonly faults: NonNullable<InMemorySep41MockConfig["faults"]>;
  private decimalsCalls = 0;

  constructor(config: InMemorySep41MockConfig) {
    this.contractId = config.contractId;
    this.tokenName = config.name;
    this.tokenSymbol = config.symbol;
    this.tokenDecimals = config.decimals;
    this.faults = config.faults ?? {};

    if (config.initialBalances) {
      for (const [addr, bal] of Object.entries(config.initialBalances)) {
        this.balances.set(addr, bal);
      }
    }
  }

  public decimals(): number {
    this.decimalsCalls += 1;
    if (this.faults.mutableDecimals && this.decimalsCalls > 1) {
      return this.tokenDecimals + 1;
    }
    return this.tokenDecimals;
  }

  public name(): string {
    return this.tokenName;
  }

  public symbol(): string {
    return this.tokenSymbol;
  }

  public balance(id: string): bigint {
    return this.balances.get(id) ?? 0n;
  }

  public allowance(from: string, spender: string): bigint {
    return this.allowances.get(`${from}:${spender}`)?.amount ?? 0n;
  }

  public approve(
    from: string,
    spender: string,
    amount: bigint,
    expirationLedger: number,
    ctx: Sep41CallContext
  ): void {
    if (!this.faults.skipAuthCheck && !ctx.authorizedSigners.has(from)) {
      throw new Error("Unauthorized approve");
    }
    if (!this.faults.allowNegativeAmount && amount < 0n) {
      throw new Error("Negative amount not allowed");
    }
    this.allowances.set(`${from}:${spender}`, { amount, expirationLedger });
  }

  public transfer(from: string, to: string, amount: bigint, ctx: Sep41CallContext): void {
    if (!this.faults.skipAuthCheck && !ctx.authorizedSigners.has(from)) {
      throw new Error("Unauthorized transfer");
    }
    if (!this.faults.allowNegativeAmount && amount < 0n) {
      throw new Error("Negative amount not allowed");
    }
    const fromBal = this.balance(from);
    if (fromBal < amount) {
      throw new Error("Insufficient balance");
    }
    const fee =
      this.faults.feeOnTransferBps && from !== to
        ? (amount * BigInt(this.faults.feeOnTransferBps)) / 10000n
        : 0n;
    const received = amount - fee;

    this.balances.set(from, fromBal - amount);
    this.balances.set(to, this.balance(to) + received);
  }

  public transferFrom(
    spender: string,
    from: string,
    to: string,
    amount: bigint,
    ctx: Sep41CallContext
  ): void {
    if (!this.faults.skipAuthCheck && !ctx.authorizedSigners.has(spender)) {
      throw new Error("Unauthorized transferFrom");
    }
    if (!this.faults.allowNegativeAmount && amount < 0n) {
      throw new Error("Negative amount not allowed");
    }
    const key = `${from}:${spender}`;
    const entry = this.allowances.get(key);
    if (!entry) {
      throw new Error("Insufficient allowance");
    }
    if (!this.faults.ignoreAllowanceExpiry && ctx.ledgerSequence > entry.expirationLedger) {
      throw new Error("Allowance expired");
    }
    if (entry.amount < amount) {
      throw new Error("Insufficient allowance");
    }
    const fromBal = this.balance(from);
    if (fromBal < amount) {
      throw new Error("Insufficient balance");
    }

    const fee =
      this.faults.feeOnTransferBps && from !== to
        ? (amount * BigInt(this.faults.feeOnTransferBps)) / 10000n
        : 0n;

    this.allowances.set(key, {
      amount: entry.amount - amount,
      expirationLedger: entry.expirationLedger,
    });
    this.balances.set(from, fromBal - amount);
    this.balances.set(to, this.balance(to) + (amount - fee));
  }
}
