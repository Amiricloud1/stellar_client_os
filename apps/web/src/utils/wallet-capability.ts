/**
 * Wallet Capability Model and Adapter Boundary — issue #354
 *
 * Selects wallet flows based on declared signing, network, and transaction
 * capabilities rather than assuming all wallets behave identically.
 *
 * Design
 * ------
 * - WalletCapabilitySet is the typed model for what a wallet can do.
 * - WalletCapabilityRegistry maps known wallet IDs to their declared capabilities.
 * - assertCapability() is the gate: throws WalletCapabilityError when a required
 *   capability is absent, keeping callers' flow selection logic minimal.
 * - negotiate() picks the best available wallet for a required set of capabilities.
 *
 * The registry is intentionally in-memory and replaceable for testing — no live
 * wallet connections are made by any function in this module.
 */

// ---------------------------------------------------------------------------
// Capability model
// ---------------------------------------------------------------------------

export const SIGNING_CAPABILITIES = [
  "transaction",   // can sign a full Stellar transaction envelope
  "auth_entry",    // can sign a Soroban authorization entry
  "message",       // can sign an arbitrary message / challenge
] as const;

export type SigningCapability = (typeof SIGNING_CAPABILITIES)[number];

export const NETWORK_CAPABILITIES = [
  "mainnet",
  "testnet",
  "futurenet",
] as const;

export type NetworkCapability = (typeof NETWORK_CAPABILITIES)[number];

export const TRANSACTION_CAPABILITIES = [
  "classic",       // classic Stellar operations (payments, trust lines, etc.)
  "soroban",       // Soroban smart-contract invocations
  "fee_bump",      // fee-bump envelope wrapping
] as const;

export type TransactionCapability = (typeof TRANSACTION_CAPABILITIES)[number];

/** Full typed capability declaration for a single wallet provider. */
export interface WalletCapabilitySet {
  /** Wallet identifier — matches the WalletId values used by StellarWalletProvider. */
  walletId: string;
  /** Display name for the wallet (shown in error messages and negotiation logs). */
  displayName: string;
  /** Signing operations this wallet supports. */
  signing: readonly SigningCapability[];
  /** Networks this wallet can connect to. */
  networks: readonly NetworkCapability[];
  /** Transaction envelope types this wallet can sign. */
  transactions: readonly TransactionCapability[];
  /**
   * Whether the wallet can dynamically switch its connected network without
   * requiring the user to manually change the wallet's settings.
   */
  supportsNetworkSwitch: boolean;
  /**
   * Whether the wallet emits an account-change event when the user switches
   * addresses inside the extension.
   */
  supportsAccountChangeEvent: boolean;
}

/** Required capabilities passed to assertCapability / negotiate. */
export interface WalletCapabilityRequirement {
  signing?: SigningCapability[];
  networks?: NetworkCapability[];
  transactions?: TransactionCapability[];
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export type WalletCapabilityErrorCode =
  | "WALLET_NOT_REGISTERED"
  | "MISSING_SIGNING_CAPABILITY"
  | "UNSUPPORTED_NETWORK"
  | "MISSING_TRANSACTION_CAPABILITY"
  | "NO_CAPABLE_WALLET"
  | "WALLET_DISCONNECTED"
  | "ACCOUNT_SWITCHED";

export class WalletCapabilityError extends Error {
  constructor(
    message: string,
    public readonly code: WalletCapabilityErrorCode,
    public readonly walletId?: string,
  ) {
    super(message);
    this.name = "WalletCapabilityError";
  }
}

// ---------------------------------------------------------------------------
// Built-in capability declarations for supported wallets
// ---------------------------------------------------------------------------

/** Freighter: full Soroban support, all signing types, Testnet + Mainnet. */
const FREIGHTER: WalletCapabilitySet = {
  walletId: "freighter",
  displayName: "Freighter",
  signing: ["transaction", "auth_entry", "message"],
  networks: ["mainnet", "testnet"],
  transactions: ["classic", "soroban", "fee_bump"],
  supportsNetworkSwitch: false,
  supportsAccountChangeEvent: true,
};

/** Albedo: web-based signer; no auth_entry, no futurenet. */
const ALBEDO: WalletCapabilitySet = {
  walletId: "albedo",
  displayName: "Albedo",
  signing: ["transaction", "message"],
  networks: ["mainnet", "testnet"],
  transactions: ["classic", "soroban"],
  supportsNetworkSwitch: false,
  supportsAccountChangeEvent: false,
};

/** xBull: extension wallet; full classic support, limited Soroban. */
const XBULL: WalletCapabilitySet = {
  walletId: "xbull",
  displayName: "xBull",
  signing: ["transaction", "message"],
  networks: ["mainnet", "testnet"],
  transactions: ["classic", "soroban"],
  supportsNetworkSwitch: false,
  supportsAccountChangeEvent: true,
};

/** Rabet: browser extension; classic transactions, testnet and mainnet. */
const RABET: WalletCapabilitySet = {
  walletId: "rabet",
  displayName: "Rabet",
  signing: ["transaction"],
  networks: ["mainnet", "testnet"],
  transactions: ["classic"],
  supportsNetworkSwitch: false,
  supportsAccountChangeEvent: false,
};

/** Lobstr: mobile-first; classic + limited Soroban, no auth_entry. */
const LOBSTR: WalletCapabilitySet = {
  walletId: "lobstr",
  displayName: "Lobstr",
  signing: ["transaction"],
  networks: ["mainnet", "testnet"],
  transactions: ["classic", "soroban"],
  supportsNetworkSwitch: false,
  supportsAccountChangeEvent: false,
};

/** Rango: DEX aggregator bridge; classic only, no Soroban contract invocations. */
const RANGO: WalletCapabilitySet = {
  walletId: "rango",
  displayName: "Rango",
  signing: ["transaction"],
  networks: ["mainnet"],
  transactions: ["classic"],
  supportsNetworkSwitch: false,
  supportsAccountChangeEvent: false,
};

export const DEFAULT_WALLET_CAPABILITIES: WalletCapabilitySet[] = [
  FREIGHTER,
  ALBEDO,
  XBULL,
  RABET,
  LOBSTR,
  RANGO,
];

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * Registry mapping wallet IDs to their capability declarations.
 * Consumers may inject a custom registry in tests via the constructor
 * parameter of {@link WalletCapabilityService}.
 */
export class WalletCapabilityRegistry {
  private readonly map = new Map<string, WalletCapabilitySet>();

  constructor(capabilities: WalletCapabilitySet[] = DEFAULT_WALLET_CAPABILITIES) {
    for (const cap of capabilities) {
      this.map.set(cap.walletId, cap);
    }
  }

  get(walletId: string): WalletCapabilitySet | undefined {
    return this.map.get(walletId);
  }

  all(): WalletCapabilitySet[] {
    return [...this.map.values()];
  }

  register(capability: WalletCapabilitySet): void {
    this.map.set(capability.walletId, capability);
  }

  unregister(walletId: string): void {
    this.map.delete(walletId);
  }
}

// ---------------------------------------------------------------------------
// Capability service
// ---------------------------------------------------------------------------

/**
 * Checks whether a wallet meets a set of capability requirements and selects
 * the best available wallet when multiple are connected.
 *
 * All methods are synchronous and pure — no live wallet connections occur.
 */
export class WalletCapabilityService {
  constructor(
    private readonly registry: WalletCapabilityRegistry = new WalletCapabilityRegistry(),
  ) {}

  /**
   * Returns true when `walletId` satisfies every requirement in `required`.
   * Returns false (never throws) so callers can gate UI rendering without
   * try/catch.
   */
  hasCapabilities(walletId: string, required: WalletCapabilityRequirement): boolean {
    const cap = this.registry.get(walletId);
    if (!cap) return false;
    return this.meetsRequirement(cap, required);
  }

  /**
   * Asserts that `walletId` is registered and satisfies `required`. Throws a
   * {@link WalletCapabilityError} with an appropriate code on the first
   * unsatisfied requirement. Callers should catch and map to their own error
   * surfaces.
   *
   * Call this gate immediately before dispatching a wallet flow so the
   * capability check is recorded in the call stack.
   */
  assertCapability(walletId: string, required: WalletCapabilityRequirement): void {
    const cap = this.registry.get(walletId);
    if (!cap) {
      throw new WalletCapabilityError(
        `Wallet "${walletId}" is not registered in the capability registry`,
        "WALLET_NOT_REGISTERED",
        walletId,
      );
    }

    if (required.signing) {
      for (const s of required.signing) {
        if (!cap.signing.includes(s)) {
          throw new WalletCapabilityError(
            `Wallet "${cap.displayName}" does not support the "${s}" signing capability`,
            "MISSING_SIGNING_CAPABILITY",
            walletId,
          );
        }
      }
    }

    if (required.networks) {
      for (const n of required.networks) {
        if (!cap.networks.includes(n)) {
          throw new WalletCapabilityError(
            `Wallet "${cap.displayName}" does not support the "${n}" network`,
            "UNSUPPORTED_NETWORK",
            walletId,
          );
        }
      }
    }

    if (required.transactions) {
      for (const t of required.transactions) {
        if (!cap.transactions.includes(t)) {
          throw new WalletCapabilityError(
            `Wallet "${cap.displayName}" does not support "${t}" transactions`,
            "MISSING_TRANSACTION_CAPABILITY",
            walletId,
          );
        }
      }
    }
  }

  /**
   * From a list of connected `walletIds`, returns the first that satisfies
   * all `required` capabilities. Throws {@link WalletCapabilityError} with
   * code `NO_CAPABLE_WALLET` when none qualify.
   *
   * Preference order follows the order of `walletIds` — callers should pass
   * wallets in their own priority order.
   */
  negotiate(walletIds: string[], required: WalletCapabilityRequirement): WalletCapabilitySet {
    for (const id of walletIds) {
      const cap = this.registry.get(id);
      if (cap && this.meetsRequirement(cap, required)) return cap;
    }
    const missing = walletIds.filter((id) => !this.registry.get(id));
    if (missing.length === walletIds.length) {
      throw new WalletCapabilityError(
        "None of the provided wallet IDs are registered",
        "WALLET_NOT_REGISTERED",
      );
    }
    const required_summary = [
      ...(required.signing ?? []),
      ...(required.networks ?? []),
      ...(required.transactions ?? []),
    ].join(", ");
    throw new WalletCapabilityError(
      `No connected wallet supports the required capabilities: ${required_summary || "(none specified)"}`,
      "NO_CAPABLE_WALLET",
    );
  }

  /**
   * Returns every registered wallet that satisfies `required`, sorted by
   * total number of capabilities (most capable first).
   */
  listCapable(required: WalletCapabilityRequirement): WalletCapabilitySet[] {
    return this.registry
      .all()
      .filter((cap) => this.meetsRequirement(cap, required))
      .sort(
        (a, b) =>
          b.signing.length +
          b.networks.length +
          b.transactions.length -
          (a.signing.length + a.networks.length + a.transactions.length),
      );
  }

  /** Returns the full capability declaration for a wallet, or undefined. */
  getCapabilities(walletId: string): WalletCapabilitySet | undefined {
    return this.registry.get(walletId);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle event helpers
  // ---------------------------------------------------------------------------

  /**
   * Throws `WALLET_DISCONNECTED` to signal that a wallet session ended
   * unexpectedly. Use this to normalize disconnection errors across adapters.
   */
  static signalDisconnection(walletId: string): never {
    throw new WalletCapabilityError(
      `Wallet "${walletId}" disconnected unexpectedly`,
      "WALLET_DISCONNECTED",
      walletId,
    );
  }

  /**
   * Throws `ACCOUNT_SWITCHED` to signal that the connected account changed
   * mid-flow. Use this to normalize account-switch events across adapters.
   */
  static signalAccountSwitch(walletId: string, previousAddress: string, newAddress: string): never {
    throw new WalletCapabilityError(
      `Wallet "${walletId}" account switched from ${previousAddress} to ${newAddress} during an active flow`,
      "ACCOUNT_SWITCHED",
      walletId,
    );
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private meetsRequirement(
    cap: WalletCapabilitySet,
    required: WalletCapabilityRequirement,
  ): boolean {
    if (required.signing?.some((s) => !cap.signing.includes(s))) return false;
    if (required.networks?.some((n) => !cap.networks.includes(n))) return false;
    if (required.transactions?.some((t) => !cap.transactions.includes(t))) return false;
    return true;
  }
}

// ---------------------------------------------------------------------------
// Module-level singleton
// ---------------------------------------------------------------------------

let _instance: WalletCapabilityService | null = null;

export function getWalletCapabilityService(): WalletCapabilityService {
  _instance ??= new WalletCapabilityService();
  return _instance;
}
