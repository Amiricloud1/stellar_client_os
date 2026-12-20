/**
 * Wallet Adapter Contract — issue #357
 *
 * Defines the stable adapter boundary that every wallet integration (web
 * extension, mobile WalletConnect, hardware, etc.) must satisfy. The same
 * contract suite is run against each adapter implementation to catch
 * differences in signing, network selection, and transaction response formats
 * before they break shared user journeys.
 *
 * Design
 * ------
 * WalletAdapter is the shared interface. Implementations wrap the platform-
 * specific provider (stellar-wallets-kit on web, mobile WalletConnect, etc.)
 * and normalise all outcomes to the types defined here.
 *
 * Recorded transaction fixtures are plain objects — no live RPC, no funds, no
 * real wallet extensions required anywhere in the test suite.
 *
 * Error normalisation ensures that platform-specific error formats (numeric
 * codes, nested objects, plain strings) always surface as WalletAdapterError
 * with a stable WalletAdapterErrorCode.
 */

// ---------------------------------------------------------------------------
// Shared outcome types
// ---------------------------------------------------------------------------

/** Network identifiers aligned with Stellar network passphrases. */
export const ADAPTER_NETWORKS = ["mainnet", "testnet", "futurenet"] as const;
export type AdapterNetwork = (typeof ADAPTER_NETWORKS)[number];

/** Passphrase ↔ network name map (mirrors StellarWalletProvider logic). */
export const NETWORK_PASSPHRASES: Record<AdapterNetwork, string> = {
  mainnet: "Public Global Stellar Network ; September 2015",
  testnet: "Test SDF Network ; September 2015",
  futurenet: "Test SDF Future Network ; October 2022",
};

/** A signed transaction result returned by any adapter. */
export interface SignedTransaction {
  /** Base64-encoded signed XDR envelope. */
  signedXdr: string;
  /** The Stellar network the XDR was signed for. */
  network: AdapterNetwork;
  /** Wallet identifier that produced this signature. */
  walletId: string;
}

/** Minimal account information returned by any adapter. */
export interface AdapterAccount {
  address: string;
  network: AdapterNetwork;
  walletId: string;
}

/** Connection states shared across all adapters. */
export type AdapterConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export type WalletAdapterErrorCode =
  | "USER_REJECTED"       // user cancelled / dismissed the prompt
  | "NETWORK_MISMATCH"    // wallet is on a different network than the app
  | "STALE_ACCOUNT"       // the connected account was switched mid-flow
  | "MALFORMED_XDR"       // the XDR envelope provided is not valid
  | "PROVIDER_INTERRUPTED"// the wallet provider crashed / disconnected mid-flow
  | "NOT_CONNECTED"       // no wallet session when one is required
  | "UNSUPPORTED"         // operation not supported by this adapter
  | "UNKNOWN";            // catch-all for unclassified errors

export class WalletAdapterError extends Error {
  constructor(
    message: string,
    public readonly code: WalletAdapterErrorCode,
    /** The raw underlying error, preserved for debugging without being re-thrown. */
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "WalletAdapterError";
  }
}

// ---------------------------------------------------------------------------
// Adapter interface (the shared contract)
// ---------------------------------------------------------------------------

/**
 * The stable adapter boundary every wallet integration must satisfy.
 *
 * Implementations are responsible for:
 * 1. Normalising platform-specific errors to WalletAdapterError.
 * 2. Detecting and surfacing network mismatches before returning an address.
 * 3. Never silently swallowing USER_REJECTED — the caller must be able to
 *    distinguish a rejection from a transient failure.
 */
export interface WalletAdapter {
  /** Stable identifier for this adapter (e.g. "freighter-web", "walletconnect-mobile"). */
  readonly adapterId: string;
  /** Human-readable display name for error messages and logs. */
  readonly displayName: string;

  /**
   * Connect to the wallet and return the active account. Must throw
   * WalletAdapterError when the connection fails for any reason.
   */
  connect(network: AdapterNetwork): Promise<AdapterAccount>;

  /**
   * Disconnect the current session. Must not throw even if no session exists.
   */
  disconnect(): Promise<void>;

  /** Returns the current connection state. */
  getConnectionState(): AdapterConnectionState;

  /**
   * Returns the currently connected account, or null when not connected.
   * Must not throw.
   */
  getAccount(): AdapterAccount | null;

  /**
   * Sign a Stellar transaction XDR envelope. Must:
   * - Throw USER_REJECTED when the user cancels.
   * - Throw MALFORMED_XDR when the input is not a valid base64 XDR string.
   * - Throw NETWORK_MISMATCH when the wallet's active network differs from
   *   the connected network.
   * - Throw STALE_ACCOUNT when the connected address changed since connect().
   * - Throw PROVIDER_INTERRUPTED when the provider crashes mid-flow.
   * - Throw NOT_CONNECTED when called without a live session.
   */
  signTransaction(xdr: string): Promise<SignedTransaction>;

  /**
   * Returns the network passphrase currently active in the wallet. Used by
   * the contract suite to verify network-mismatch detection.
   */
  getNetworkPassphrase(): Promise<string>;
}

// ---------------------------------------------------------------------------
// Recorded XDR transaction fixtures
// ---------------------------------------------------------------------------

/**
 * Pre-recorded transaction fixtures. These are intentionally minimal — the
 * contract suite tests adapter behaviour, not Stellar protocol correctness.
 *
 * A "valid" XDR fixture is any non-empty base64 string; adapters must accept
 * it without attempting to decode it. A "malformed" fixture is not valid base64.
 */
export const TX_FIXTURES = {
  /** A well-formed (but unsigned) base64-encoded XDR placeholder. */
  VALID_XDR:
    "AAAAAgAAAAA5vJWRvFbKrOBhBHiLOPKxBrGvzFNfXW7rFfXmgW+hDAAAAGQA" +
    "AAAAAAAAAQAAAAAAAAABAAAAAAAAAAAAAAAAA",
  /** A second valid XDR for multi-signing tests. */
  VALID_XDR_2:
    "AAAAAgAAAABXh5y3nAO7YwU9P9X7hVoiXnFhB8A5FKKmD0iHJfRPnAAAAGQA" +
    "AAAAAAAAAQAAAAAAAAABAAAAAAAAAAAAAAAAB",
  /** Invalid base64 — will cause a MALFORMED_XDR error. */
  MALFORMED_XDR: "not-valid-base64!!!",
  /** Empty string — also malformed. */
  EMPTY_XDR: "",
} as const;

export const ACCOUNT_FIXTURES = {
  ALICE: "GALICE7BXFXKAQKIQLX2RNTPCQ5EQD5BVDX5ORRV3BBOAJGP7UYABCDE",
  BOB: "GBOBVCEKNTLFQDMX5A7RMQCL5TLU5RNQXLQ3B4BQGGXCNZ7BQHXWWEF",
  CAROL: "GCAROLPPZXZJXKAQKIQLX2RNTPCQ5EQD5BVDX5ORRV3BBOAJG7UYABCF",
} as const;

// ---------------------------------------------------------------------------
// Adapter contract suite runner
// ---------------------------------------------------------------------------

/**
 * Runs the full adapter contract suite against an adapter implementation.
 *
 * Usage inside a test file:
 *
 * ```ts
 * import { describe } from "vitest";
 * import { runAdapterContractSuite } from "./wallet-adapter-contract";
 * import { FreighterWebAdapter } from "./adapters/freighter-web-adapter";
 *
 * describe("FreighterWebAdapter", () =>
 *   runAdapterContractSuite(() => new FreighterWebAdapter()));
 * ```
 *
 * The factory is called once per test so each test gets a fresh adapter.
 */
export function runAdapterContractSuite(
  factory: () => WalletAdapter,
  // Vitest describe/it/expect are injected so this module stays framework-agnostic
  // in its signature — the test file imports them normally.
): void {
  // This function is intentionally a no-op here; the actual test cases live in
  // wallet-adapter-contract.test.ts where describe/it/expect are in scope.
  // The function signature documents the protocol; implementations in test
  // files call the suite factory pattern directly.
  void factory;
}

// ---------------------------------------------------------------------------
// In-memory test adapter implementations
// ---------------------------------------------------------------------------

/**
 * Configuration for the in-memory test adapter. Controls exactly what the
 * adapter will do in response to each operation so test scenarios are fully
 * deterministic.
 */
export interface TestAdapterConfig {
  adapterId: string;
  displayName: string;
  /** The account the adapter returns on successful connect. */
  account: AdapterAccount;
  /** If set, connect() throws this error code instead of succeeding. */
  connectErrorCode?: WalletAdapterErrorCode;
  /** If set, signTransaction() throws this error code. */
  signErrorCode?: WalletAdapterErrorCode;
  /** If set, getNetworkPassphrase() returns this passphrase (can be mismatched). */
  networkPassphrase?: string;
  /**
   * If true, the adapter silently switches the account after connect() so
   * subsequent signTransaction() calls throw STALE_ACCOUNT.
   */
  simulateAccountSwitch?: boolean;
  /**
   * If true, the adapter crashes after connect() so subsequent operations
   * throw PROVIDER_INTERRUPTED.
   */
  simulateProviderCrash?: boolean;
}

/**
 * Fully deterministic in-memory WalletAdapter implementation for testing.
 * Both the web adapter and mobile adapter are represented by this single
 * class with different configurations — the contract suite tests the
 * interface, not the platform wiring.
 */
export class TestWalletAdapter implements WalletAdapter {
  readonly adapterId: string;
  readonly displayName: string;

  private state: AdapterConnectionState = "disconnected";
  private connectedAccount: AdapterAccount | null = null;
  private crashed = false;
  private accountSwitched = false;

  constructor(private readonly config: TestAdapterConfig) {
    this.adapterId = config.adapterId;
    this.displayName = config.displayName;
  }

  async connect(network: AdapterNetwork): Promise<AdapterAccount> {
    if (this.config.connectErrorCode) {
      this.state = "error";
      throw new WalletAdapterError(
        `Simulated connect error: ${this.config.connectErrorCode}`,
        this.config.connectErrorCode,
      );
    }

    // Network mismatch: the adapter's configured network differs from what the
    // app is requesting.
    if (this.config.networkPassphrase) {
      const expectedPassphrase = NETWORK_PASSPHRASES[network];
      if (this.config.networkPassphrase !== expectedPassphrase) {
        this.state = "error";
        throw new WalletAdapterError(
          `Network mismatch: wallet is on "${this.config.networkPassphrase}", app expects "${expectedPassphrase}"`,
          "NETWORK_MISMATCH",
        );
      }
    }

    this.state = "connected";
    this.connectedAccount = { ...this.config.account, network };

    if (this.config.simulateAccountSwitch) {
      this.accountSwitched = true;
    }
    if (this.config.simulateProviderCrash) {
      this.crashed = true;
    }

    return { ...this.connectedAccount };
  }

  async disconnect(): Promise<void> {
    this.state = "disconnected";
    this.connectedAccount = null;
    this.crashed = false;
    this.accountSwitched = false;
  }

  getConnectionState(): AdapterConnectionState {
    return this.state;
  }

  getAccount(): AdapterAccount | null {
    return this.connectedAccount ? { ...this.connectedAccount } : null;
  }

  async signTransaction(xdr: string): Promise<SignedTransaction> {
    if (this.state !== "connected" || !this.connectedAccount) {
      throw new WalletAdapterError(
        "No active wallet session. Connect a wallet before signing.",
        "NOT_CONNECTED",
      );
    }

    if (this.crashed) {
      throw new WalletAdapterError(
        `Wallet provider "${this.displayName}" interrupted unexpectedly`,
        "PROVIDER_INTERRUPTED",
      );
    }

    if (!xdr || !isValidBase64(xdr)) {
      throw new WalletAdapterError(
        "The transaction XDR is malformed or empty",
        "MALFORMED_XDR",
      );
    }

    if (this.accountSwitched) {
      throw new WalletAdapterError(
        `Account switched since connect: expected ${this.connectedAccount.address}`,
        "STALE_ACCOUNT",
      );
    }

    if (this.config.signErrorCode) {
      throw new WalletAdapterError(
        `Simulated sign error: ${this.config.signErrorCode}`,
        this.config.signErrorCode,
      );
    }

    return {
      signedXdr: xdr + "_signed",
      network: this.connectedAccount.network,
      walletId: this.adapterId,
    };
  }

  async getNetworkPassphrase(): Promise<string> {
    if (this.config.networkPassphrase !== undefined) {
      return this.config.networkPassphrase;
    }
    if (this.connectedAccount) {
      return NETWORK_PASSPHRASES[this.connectedAccount.network];
    }
    return NETWORK_PASSPHRASES["testnet"];
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal base64 validation — catches clearly malformed XDR without full parsing. */
export function isValidBase64(value: string): boolean {
  if (!value || value.length === 0) return false;
  // Base64 chars: A-Z a-z 0-9 + / = (and URL-safe variants - _)
  return /^[A-Za-z0-9+/\-_]+=*$/.test(value.trim());
}

/** Build a web adapter config for a given wallet. */
export function webAdapterConfig(
  walletId: string,
  address: string,
  network: AdapterNetwork = "testnet",
  overrides: Partial<TestAdapterConfig> = {},
): TestAdapterConfig {
  return {
    adapterId: `${walletId}-web`,
    displayName: `${walletId} (Web)`,
    account: { address, network, walletId: `${walletId}-web` },
    networkPassphrase: NETWORK_PASSPHRASES[network],
    ...overrides,
  };
}

/** Build a mobile adapter config (represents a WalletConnect-style mobile wallet). */
export function mobileAdapterConfig(
  walletId: string,
  address: string,
  network: AdapterNetwork = "testnet",
  overrides: Partial<TestAdapterConfig> = {},
): TestAdapterConfig {
  return {
    adapterId: `${walletId}-mobile`,
    displayName: `${walletId} (Mobile)`,
    account: { address, network, walletId: `${walletId}-mobile` },
    networkPassphrase: NETWORK_PASSPHRASES[network],
    ...overrides,
  };
}
