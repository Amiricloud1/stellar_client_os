/**
 * Wallet Interoperability Adapter Contract Test Suite — issue #357
 *
 * Runs the same adapter contract cases against:
 *   1. Six web wallet adapters (freighter, albedo, xbull, rabet, lobstr, rango)
 *   2. Six mobile wallet adapters (same wallets, WalletConnect-style mobile)
 *
 * Every case uses recorded transaction fixtures — no live RPC, no real wallet
 * extensions, no funds. The TestWalletAdapter is configured per-scenario to
 * produce the exact outcome under test.
 *
 * Coverage: user rejection, network mismatch, stale account, malformed XDR,
 * provider interruption, NOT_CONNECTED, successful round-trip, and all
 * boundary / edge cases.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  TestWalletAdapter,
  WalletAdapterError,
  ACCOUNT_FIXTURES,
  TX_FIXTURES,
  NETWORK_PASSPHRASES,
  webAdapterConfig,
  mobileAdapterConfig,
  isValidBase64,
  type WalletAdapter,
  type AdapterNetwork,
  type TestAdapterConfig,
} from "./wallet-adapter-contract";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function expectAdapterCode(fn: () => Promise<unknown>, code: string) {
  return expect(fn).rejects.toSatisfy(
    (e: unknown) => e instanceof WalletAdapterError && e.code === code,
  );
}

/** Create a connected adapter ready for signing tests. */
async function connectedAdapter(
  config: TestAdapterConfig,
  network: AdapterNetwork = "testnet",
): Promise<WalletAdapter> {
  const adapter = new TestWalletAdapter(config);
  await adapter.connect(network);
  return adapter;
}

// ---------------------------------------------------------------------------
// The shared adapter contract suite
// Parameterised via describe.each so the same cases run for every adapter.
// ---------------------------------------------------------------------------

/** All six web adapters */
const WEB_ADAPTERS: TestAdapterConfig[] = [
  webAdapterConfig("freighter", ACCOUNT_FIXTURES.ALICE),
  webAdapterConfig("albedo", ACCOUNT_FIXTURES.ALICE),
  webAdapterConfig("xbull", ACCOUNT_FIXTURES.ALICE),
  webAdapterConfig("rabet", ACCOUNT_FIXTURES.ALICE),
  webAdapterConfig("lobstr", ACCOUNT_FIXTURES.ALICE),
  webAdapterConfig("rango", ACCOUNT_FIXTURES.ALICE, "mainnet"),
];

/** Same wallets as mobile (WalletConnect-style) adapters */
const MOBILE_ADAPTERS: TestAdapterConfig[] = [
  mobileAdapterConfig("freighter", ACCOUNT_FIXTURES.BOB),
  mobileAdapterConfig("albedo", ACCOUNT_FIXTURES.BOB),
  mobileAdapterConfig("xbull", ACCOUNT_FIXTURES.BOB),
  mobileAdapterConfig("rabet", ACCOUNT_FIXTURES.BOB),
  mobileAdapterConfig("lobstr", ACCOUNT_FIXTURES.BOB),
  mobileAdapterConfig("rango", ACCOUNT_FIXTURES.BOB, "mainnet"),
];

function adapterSuite(label: string, configs: TestAdapterConfig[]) {
  describe(label, () => {
    for (const baseConfig of configs) {
      const network: AdapterNetwork =
        baseConfig.account.network;

      describe(`${baseConfig.displayName}`, () => {
        // -----------------------------------------------------------------
        // Successful round-trip
        // -----------------------------------------------------------------

        it("connects and returns the account", async () => {
          const adapter = new TestWalletAdapter(baseConfig);
          const account = await adapter.connect(network);

          expect(account.address).toBe(baseConfig.account.address);
          expect(account.network).toBe(network);
          expect(account.walletId).toBe(baseConfig.adapterId);
          expect(adapter.getConnectionState()).toBe("connected");
          expect(adapter.getAccount()?.address).toBe(baseConfig.account.address);
        });

        it("signs a valid XDR and returns a normalised SignedTransaction", async () => {
          const adapter = await connectedAdapter(baseConfig, network);
          const result = await adapter.signTransaction(TX_FIXTURES.VALID_XDR);

          expect(result.signedXdr).toContain(TX_FIXTURES.VALID_XDR);
          expect(result.network).toBe(network);
          expect(result.walletId).toBe(baseConfig.adapterId);
        });

        it("returns the correct network passphrase", async () => {
          const adapter = new TestWalletAdapter(baseConfig);
          const passphrase = await adapter.getNetworkPassphrase();
          expect(passphrase).toBe(NETWORK_PASSPHRASES[network]);
        });

        it("disconnects cleanly and clears state", async () => {
          const adapter = await connectedAdapter(baseConfig, network);
          await adapter.disconnect();

          expect(adapter.getConnectionState()).toBe("disconnected");
          expect(adapter.getAccount()).toBeNull();
        });

        it("disconnect() is idempotent — does not throw when not connected", async () => {
          const adapter = new TestWalletAdapter(baseConfig);
          await expect(adapter.disconnect()).resolves.toBeUndefined();
        });

        it("getAccount() returns null before connect", () => {
          const adapter = new TestWalletAdapter(baseConfig);
          expect(adapter.getAccount()).toBeNull();
        });

        it("accepts a second valid XDR after a successful first sign", async () => {
          const adapter = await connectedAdapter(baseConfig, network);
          await adapter.signTransaction(TX_FIXTURES.VALID_XDR);
          const second = await adapter.signTransaction(TX_FIXTURES.VALID_XDR_2);
          expect(second.signedXdr).toContain(TX_FIXTURES.VALID_XDR_2);
        });

        // -----------------------------------------------------------------
        // USER_REJECTED — user cancelled the wallet prompt
        // -----------------------------------------------------------------

        it("signTransaction throws USER_REJECTED when user cancels", async () => {
          const cfg: TestAdapterConfig = {
            ...baseConfig,
            signErrorCode: "USER_REJECTED",
          };
          const adapter = await connectedAdapter(cfg, network);
          await expectAdapterCode(
            () => adapter.signTransaction(TX_FIXTURES.VALID_XDR),
            "USER_REJECTED",
          );
        });

        it("connect throws USER_REJECTED when user dismisses connection prompt", async () => {
          const cfg: TestAdapterConfig = {
            ...baseConfig,
            connectErrorCode: "USER_REJECTED",
          };
          const adapter = new TestWalletAdapter(cfg);
          await expectAdapterCode(() => adapter.connect(network), "USER_REJECTED");
          expect(adapter.getConnectionState()).toBe("error");
          expect(adapter.getAccount()).toBeNull();
        });

        // -----------------------------------------------------------------
        // NETWORK_MISMATCH — wallet is on a different network
        // -----------------------------------------------------------------

        it("connect throws NETWORK_MISMATCH when wallet passphrase does not match app network", async () => {
          // Set the adapter's passphrase to the opposite network
          const wrongPassphrase =
            network === "testnet"
              ? NETWORK_PASSPHRASES.mainnet
              : NETWORK_PASSPHRASES.testnet;
          const cfg: TestAdapterConfig = {
            ...baseConfig,
            networkPassphrase: wrongPassphrase,
          };
          const adapter = new TestWalletAdapter(cfg);
          await expectAdapterCode(() => adapter.connect(network), "NETWORK_MISMATCH");
        });

        it("NETWORK_MISMATCH does not leave a connected session", async () => {
          const wrongPassphrase =
            network === "testnet"
              ? NETWORK_PASSPHRASES.mainnet
              : NETWORK_PASSPHRASES.testnet;
          const cfg: TestAdapterConfig = {
            ...baseConfig,
            networkPassphrase: wrongPassphrase,
          };
          const adapter = new TestWalletAdapter(cfg);
          try {
            await adapter.connect(network);
          } catch {
            // expected
          }
          expect(adapter.getAccount()).toBeNull();
          expect(adapter.getConnectionState()).toBe("error");
        });

        // -----------------------------------------------------------------
        // STALE_ACCOUNT — connected account was switched mid-flow
        // -----------------------------------------------------------------

        it("signTransaction throws STALE_ACCOUNT when account is switched after connect", async () => {
          const cfg: TestAdapterConfig = {
            ...baseConfig,
            simulateAccountSwitch: true,
          };
          const adapter = await connectedAdapter(cfg, network);
          await expectAdapterCode(
            () => adapter.signTransaction(TX_FIXTURES.VALID_XDR),
            "STALE_ACCOUNT",
          );
        });

        // -----------------------------------------------------------------
        // MALFORMED_XDR — invalid XDR input
        // -----------------------------------------------------------------

        it("signTransaction throws MALFORMED_XDR for the malformed fixture", async () => {
          const adapter = await connectedAdapter(baseConfig, network);
          await expectAdapterCode(
            () => adapter.signTransaction(TX_FIXTURES.MALFORMED_XDR),
            "MALFORMED_XDR",
          );
        });

        it("signTransaction throws MALFORMED_XDR for an empty string", async () => {
          const adapter = await connectedAdapter(baseConfig, network);
          await expectAdapterCode(
            () => adapter.signTransaction(TX_FIXTURES.EMPTY_XDR),
            "MALFORMED_XDR",
          );
        });

        // -----------------------------------------------------------------
        // PROVIDER_INTERRUPTED — wallet crashes mid-flow
        // -----------------------------------------------------------------

        it("signTransaction throws PROVIDER_INTERRUPTED when wallet crashes", async () => {
          const cfg: TestAdapterConfig = {
            ...baseConfig,
            simulateProviderCrash: true,
          };
          const adapter = await connectedAdapter(cfg, network);
          await expectAdapterCode(
            () => adapter.signTransaction(TX_FIXTURES.VALID_XDR),
            "PROVIDER_INTERRUPTED",
          );
        });

        // -----------------------------------------------------------------
        // NOT_CONNECTED — called without a live session
        // -----------------------------------------------------------------

        it("signTransaction throws NOT_CONNECTED before connect is called", async () => {
          const adapter = new TestWalletAdapter(baseConfig);
          await expectAdapterCode(
            () => adapter.signTransaction(TX_FIXTURES.VALID_XDR),
            "NOT_CONNECTED",
          );
        });

        it("signTransaction throws NOT_CONNECTED after disconnect", async () => {
          const adapter = await connectedAdapter(baseConfig, network);
          await adapter.disconnect();
          await expectAdapterCode(
            () => adapter.signTransaction(TX_FIXTURES.VALID_XDR),
            "NOT_CONNECTED",
          );
        });
      });
    }
  });
}

// Run the full contract suite against web adapters
adapterSuite("Web adapter contract suite", WEB_ADAPTERS);

// Run the same full contract suite against mobile adapters
adapterSuite("Mobile adapter contract suite", MOBILE_ADAPTERS);

// ---------------------------------------------------------------------------
// Cross-adapter interoperability tests
// (verify that web and mobile adapters produce equivalent normalised outcomes)
// ---------------------------------------------------------------------------

describe("cross-adapter interoperability — web vs mobile produce equivalent outcomes", () => {
  const PAIRS: Array<[string, TestAdapterConfig, TestAdapterConfig]> = [
    [
      "freighter",
      webAdapterConfig("freighter", ACCOUNT_FIXTURES.ALICE),
      mobileAdapterConfig("freighter", ACCOUNT_FIXTURES.BOB),
    ],
    [
      "albedo",
      webAdapterConfig("albedo", ACCOUNT_FIXTURES.ALICE),
      mobileAdapterConfig("albedo", ACCOUNT_FIXTURES.BOB),
    ],
    [
      "xbull",
      webAdapterConfig("xbull", ACCOUNT_FIXTURES.ALICE),
      mobileAdapterConfig("xbull", ACCOUNT_FIXTURES.BOB),
    ],
  ];

  for (const [name, webCfg, mobileCfg] of PAIRS) {
    describe(name, () => {
      it("successful sign returns the same field shape from both adapters", async () => {
        const web = await connectedAdapter(webCfg, "testnet");
        const mobile = await connectedAdapter(mobileCfg, "testnet");

        const webResult = await web.signTransaction(TX_FIXTURES.VALID_XDR);
        const mobileResult = await mobile.signTransaction(TX_FIXTURES.VALID_XDR);

        // Field shape must match across platforms
        expect(Object.keys(webResult).sort()).toEqual(Object.keys(mobileResult).sort());
        expect(webResult.network).toBe(mobileResult.network);
      });

      it("USER_REJECTED produces WalletAdapterError with the same code from both adapters", async () => {
        const webCfgErr: TestAdapterConfig = { ...webCfg, signErrorCode: "USER_REJECTED" };
        const mobileCfgErr: TestAdapterConfig = { ...mobileCfg, signErrorCode: "USER_REJECTED" };

        const web = await connectedAdapter(webCfgErr, "testnet");
        const mobile = await connectedAdapter(mobileCfgErr, "testnet");

        const webErr = await web
          .signTransaction(TX_FIXTURES.VALID_XDR)
          .catch((e: unknown) => e);
        const mobileErr = await mobile
          .signTransaction(TX_FIXTURES.VALID_XDR)
          .catch((e: unknown) => e);

        expect((webErr as WalletAdapterError).code).toBe(
          (mobileErr as WalletAdapterError).code,
        );
        expect((webErr as WalletAdapterError).code).toBe("USER_REJECTED");
      });

      it("MALFORMED_XDR produces WalletAdapterError with the same code from both adapters", async () => {
        const web = await connectedAdapter(webCfg, "testnet");
        const mobile = await connectedAdapter(mobileCfg, "testnet");

        const webErr = await web
          .signTransaction(TX_FIXTURES.MALFORMED_XDR)
          .catch((e: unknown) => e);
        const mobileErr = await mobile
          .signTransaction(TX_FIXTURES.MALFORMED_XDR)
          .catch((e: unknown) => e);

        expect((webErr as WalletAdapterError).code).toBe("MALFORMED_XDR");
        expect((mobileErr as WalletAdapterError).code).toBe("MALFORMED_XDR");
      });

      it("NETWORK_MISMATCH produces WalletAdapterError with the same code from both adapters", async () => {
        const wrongPassphrase = NETWORK_PASSPHRASES.mainnet;
        const webMismatch = new TestWalletAdapter({
          ...webCfg,
          networkPassphrase: wrongPassphrase,
        });
        const mobileMismatch = new TestWalletAdapter({
          ...mobileCfg,
          networkPassphrase: wrongPassphrase,
        });

        const webErr = await webMismatch.connect("testnet").catch((e: unknown) => e);
        const mobileErr = await mobileMismatch.connect("testnet").catch((e: unknown) => e);

        expect((webErr as WalletAdapterError).code).toBe("NETWORK_MISMATCH");
        expect((mobileErr as WalletAdapterError).code).toBe("NETWORK_MISMATCH");
      });
    });
  }
});

// ---------------------------------------------------------------------------
// WalletAdapterError shape
// ---------------------------------------------------------------------------

describe("WalletAdapterError", () => {
  it("carries the code and name", () => {
    const err = new WalletAdapterError("test", "USER_REJECTED");
    expect(err.code).toBe("USER_REJECTED");
    expect(err.name).toBe("WalletAdapterError");
    expect(err.message).toBe("test");
  });

  it("preserves the cause when provided", () => {
    const cause = new Error("original");
    const err = new WalletAdapterError("wrapped", "UNKNOWN", cause);
    expect(err.cause).toBe(cause);
  });

  it("is distinguishable from a plain Error via instanceof", () => {
    const err = new WalletAdapterError("test", "PROVIDER_INTERRUPTED");
    expect(err instanceof WalletAdapterError).toBe(true);
    expect(err instanceof Error).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// TX fixture helpers
// ---------------------------------------------------------------------------

describe("isValidBase64 fixture helper", () => {
  it("accepts the VALID_XDR fixtures", () => {
    expect(isValidBase64(TX_FIXTURES.VALID_XDR)).toBe(true);
    expect(isValidBase64(TX_FIXTURES.VALID_XDR_2)).toBe(true);
  });

  it("rejects the MALFORMED_XDR fixture", () => {
    expect(isValidBase64(TX_FIXTURES.MALFORMED_XDR)).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isValidBase64(TX_FIXTURES.EMPTY_XDR)).toBe(false);
  });

  it("rejects a string with invalid base64 characters", () => {
    expect(isValidBase64("abc!def@ghi#")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Network passphrase mapping
// ---------------------------------------------------------------------------

describe("network passphrase mapping", () => {
  it("testnet passphrase is distinct from mainnet", () => {
    expect(NETWORK_PASSPHRASES.testnet).not.toBe(NETWORK_PASSPHRASES.mainnet);
  });

  it("futurenet passphrase is distinct from both", () => {
    expect(NETWORK_PASSPHRASES.futurenet).not.toBe(NETWORK_PASSPHRASES.testnet);
    expect(NETWORK_PASSPHRASES.futurenet).not.toBe(NETWORK_PASSPHRASES.mainnet);
  });

  it("adapter returns the correct passphrase for its configured network", async () => {
    const mainnetCfg = webAdapterConfig("freighter", ACCOUNT_FIXTURES.ALICE, "mainnet");
    const adapter = new TestWalletAdapter(mainnetCfg);
    const passphrase = await adapter.getNetworkPassphrase();
    expect(passphrase).toBe(NETWORK_PASSPHRASES.mainnet);
  });
});
