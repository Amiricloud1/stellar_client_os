/**
 * Tests for WalletCapabilityService — issue #354
 *
 * Covers: capability declaration accuracy, assertCapability gate for all
 * error codes, negotiate() selection and failure, listCapable() filtering,
 * lifecycle event helpers (disconnection, account switch), custom registry
 * injection, and boundary cases.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  WalletCapabilityService,
  WalletCapabilityRegistry,
  WalletCapabilityError,
  DEFAULT_WALLET_CAPABILITIES,
  type WalletCapabilitySet,
  type WalletCapabilityRequirement,
} from "./wallet-capability";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeRegistry(caps: WalletCapabilitySet[] = DEFAULT_WALLET_CAPABILITIES) {
  return new WalletCapabilityRegistry(caps);
}

function makeService(caps?: WalletCapabilitySet[]) {
  return new WalletCapabilityService(makeRegistry(caps));
}

/** Minimal wallet capability for quick custom tests. */
function walletWith(
  id: string,
  overrides: Partial<WalletCapabilitySet> = {},
): WalletCapabilitySet {
  return {
    walletId: id,
    displayName: id,
    signing: ["transaction"],
    networks: ["testnet"],
    transactions: ["classic"],
    supportsNetworkSwitch: false,
    supportsAccountChangeEvent: false,
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string) {
  expect(fn).toThrow(expect.objectContaining({ code }) as unknown as Error);
}

// ---------------------------------------------------------------------------
// Default capability declarations
// ---------------------------------------------------------------------------

describe("default wallet capability declarations", () => {
  let service: WalletCapabilityService;

  beforeEach(() => {
    service = makeService();
  });

  it("Freighter supports transaction + auth_entry + message signing", () => {
    const cap = service.getCapabilities("freighter")!;
    expect(cap.signing).toContain("transaction");
    expect(cap.signing).toContain("auth_entry");
    expect(cap.signing).toContain("message");
  });

  it("Freighter supports soroban, classic, and fee_bump transactions", () => {
    const cap = service.getCapabilities("freighter")!;
    expect(cap.transactions).toContain("soroban");
    expect(cap.transactions).toContain("classic");
    expect(cap.transactions).toContain("fee_bump");
  });

  it("Freighter supports testnet and mainnet networks", () => {
    const cap = service.getCapabilities("freighter")!;
    expect(cap.networks).toContain("testnet");
    expect(cap.networks).toContain("mainnet");
  });

  it("Albedo does not support auth_entry signing", () => {
    const cap = service.getCapabilities("albedo")!;
    expect(cap.signing).not.toContain("auth_entry");
  });

  it("Rabet only supports classic transactions", () => {
    const cap = service.getCapabilities("rabet")!;
    expect(cap.transactions).toEqual(["classic"]);
  });

  it("Rango only supports mainnet (no testnet)", () => {
    const cap = service.getCapabilities("rango")!;
    expect(cap.networks).not.toContain("testnet");
    expect(cap.networks).toContain("mainnet");
  });

  it("all six default wallets are registered", () => {
    const ids = DEFAULT_WALLET_CAPABILITIES.map((c) => c.walletId);
    expect(ids).toEqual(
      expect.arrayContaining(["freighter", "albedo", "xbull", "rabet", "lobstr", "rango"]),
    );
  });

  it("returns undefined for an unregistered wallet", () => {
    expect(service.getCapabilities("phantom")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// hasCapabilities — non-throwing gate
// ---------------------------------------------------------------------------

describe("hasCapabilities", () => {
  let service: WalletCapabilityService;

  beforeEach(() => {
    service = makeService();
  });

  it("returns true when all requirements are met", () => {
    expect(
      service.hasCapabilities("freighter", {
        signing: ["transaction", "auth_entry"],
        networks: ["testnet"],
        transactions: ["soroban"],
      }),
    ).toBe(true);
  });

  it("returns false for an unregistered wallet", () => {
    expect(service.hasCapabilities("phantom", { signing: ["transaction"] })).toBe(false);
  });

  it("returns false when a signing capability is missing", () => {
    // rabet only has ["transaction"]
    expect(service.hasCapabilities("rabet", { signing: ["auth_entry"] })).toBe(false);
  });

  it("returns false when a network is unsupported", () => {
    // rango only has ["mainnet"]
    expect(service.hasCapabilities("rango", { networks: ["testnet"] })).toBe(false);
  });

  it("returns false when a transaction type is missing", () => {
    // rabet only has ["classic"]
    expect(service.hasCapabilities("rabet", { transactions: ["soroban"] })).toBe(false);
  });

  it("returns true for empty requirement (no constraints)", () => {
    expect(service.hasCapabilities("freighter", {})).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// assertCapability — throwing gate
// ---------------------------------------------------------------------------

describe("assertCapability", () => {
  let service: WalletCapabilityService;

  beforeEach(() => {
    service = makeService();
  });

  it("passes silently when all requirements are met", () => {
    expect(() =>
      service.assertCapability("freighter", {
        signing: ["transaction", "auth_entry", "message"],
        networks: ["testnet", "mainnet"],
        transactions: ["soroban", "classic"],
      }),
    ).not.toThrow();
  });

  it("throws WALLET_NOT_REGISTERED for an unknown walletId", () => {
    expectCode(
      () => service.assertCapability("unknown-wallet", { signing: ["transaction"] }),
      "WALLET_NOT_REGISTERED",
    );
  });

  it("throws MISSING_SIGNING_CAPABILITY when auth_entry is required but missing", () => {
    // albedo doesn't have auth_entry
    expectCode(
      () => service.assertCapability("albedo", { signing: ["auth_entry"] }),
      "MISSING_SIGNING_CAPABILITY",
    );
  });

  it("throws UNSUPPORTED_NETWORK when wallet doesn't support the target network", () => {
    // rango only supports mainnet
    expectCode(
      () => service.assertCapability("rango", { networks: ["testnet"] }),
      "UNSUPPORTED_NETWORK",
    );
  });

  it("throws MISSING_TRANSACTION_CAPABILITY when soroban is required but missing", () => {
    // rabet only has classic
    expectCode(
      () => service.assertCapability("rabet", { transactions: ["soroban"] }),
      "MISSING_TRANSACTION_CAPABILITY",
    );
  });

  it("includes the walletId in the thrown error", () => {
    expect(() =>
      service.assertCapability("rango", { networks: ["testnet"] }),
    ).toThrow(expect.objectContaining({ walletId: "rango" }) as unknown as Error);
  });

  it("checks signing before networks (most-specific-first order)", () => {
    // albedo: missing auth_entry AND futurenet — the signing error fires first
    const err = (() => {
      try {
        service.assertCapability("albedo", {
          signing: ["auth_entry"],
          networks: ["futurenet"],
        });
      } catch (e) {
        return e as WalletCapabilityError;
      }
    })();
    expect(err?.code).toBe("MISSING_SIGNING_CAPABILITY");
  });

  it("throws MISSING_TRANSACTION_CAPABILITY for fee_bump when wallet lacks it", () => {
    // albedo doesn't have fee_bump
    expectCode(
      () => service.assertCapability("albedo", { transactions: ["fee_bump"] }),
      "MISSING_TRANSACTION_CAPABILITY",
    );
  });
});

// ---------------------------------------------------------------------------
// negotiate — best-fit selection
// ---------------------------------------------------------------------------

describe("negotiate", () => {
  let service: WalletCapabilityService;

  beforeEach(() => {
    service = makeService();
  });

  it("returns the first wallet that satisfies requirements", () => {
    const result = service.negotiate(["freighter", "albedo"], {
      signing: ["auth_entry"],
    });
    expect(result.walletId).toBe("freighter"); // albedo lacks auth_entry
  });

  it("skips wallets that don't meet the requirement and picks the next", () => {
    const result = service.negotiate(["rango", "freighter"], {
      networks: ["testnet"],
    });
    expect(result.walletId).toBe("freighter"); // rango is mainnet-only
  });

  it("throws NO_CAPABLE_WALLET when no wallet meets requirements", () => {
    expectCode(
      () =>
        service.negotiate(["rabet", "rango"], {
          transactions: ["soroban"],
          networks: ["futurenet"],
        }),
      "NO_CAPABLE_WALLET",
    );
  });

  it("throws WALLET_NOT_REGISTERED when all provided walletIds are unregistered", () => {
    expectCode(
      () =>
        service.negotiate(["phantom", "metamask"], { signing: ["transaction"] }),
      "WALLET_NOT_REGISTERED",
    );
  });

  it("respects caller-supplied priority order", () => {
    // Both freighter and xbull support soroban — first in list wins
    const result = service.negotiate(["xbull", "freighter"], {
      transactions: ["soroban"],
    });
    expect(result.walletId).toBe("xbull");
  });

  it("works with an empty requirement (any wallet passes)", () => {
    const result = service.negotiate(["lobstr"], {});
    expect(result.walletId).toBe("lobstr");
  });
});

// ---------------------------------------------------------------------------
// listCapable — filtered + sorted list
// ---------------------------------------------------------------------------

describe("listCapable", () => {
  let service: WalletCapabilityService;

  beforeEach(() => {
    service = makeService();
  });

  it("returns all wallets that support soroban transactions", () => {
    const capable = service.listCapable({ transactions: ["soroban"] });
    const ids = capable.map((c) => c.walletId);
    expect(ids).toContain("freighter");
    expect(ids).toContain("albedo");
    expect(ids).not.toContain("rabet");
    expect(ids).not.toContain("rango");
  });

  it("returns only wallets that support auth_entry signing", () => {
    const capable = service.listCapable({ signing: ["auth_entry"] });
    expect(capable.map((c) => c.walletId)).toEqual(["freighter"]);
  });

  it("returns most-capable wallets first", () => {
    const capable = service.listCapable({ transactions: ["classic"] });
    // Freighter has signing[3] + networks[2] + transactions[3] = 8
    expect(capable[0].walletId).toBe("freighter");
  });

  it("returns empty array when no wallet meets the requirement", () => {
    const capable = service.listCapable({ networks: ["futurenet"] });
    expect(capable).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Lifecycle event helpers
// ---------------------------------------------------------------------------

describe("lifecycle event helpers", () => {
  it("signalDisconnection throws WALLET_DISCONNECTED", () => {
    expectCode(
      () => WalletCapabilityService.signalDisconnection("freighter"),
      "WALLET_DISCONNECTED",
    );
  });

  it("signalAccountSwitch throws ACCOUNT_SWITCHED", () => {
    expectCode(
      () =>
        WalletCapabilityService.signalAccountSwitch(
          "freighter",
          "GALICE...AAAA",
          "GBOB...BBBB",
        ),
      "ACCOUNT_SWITCHED",
    );
  });

  it("ACCOUNT_SWITCHED error message contains both addresses", () => {
    const prev = "GALICE...AAAA";
    const next = "GBOB...BBBB";
    expect(() =>
      WalletCapabilityService.signalAccountSwitch("freighter", prev, next),
    ).toThrow(new RegExp(prev));
  });
});

// ---------------------------------------------------------------------------
// Custom registry injection
// ---------------------------------------------------------------------------

describe("custom registry injection", () => {
  it("accepts a custom capability set for testing", () => {
    const custom = walletWith("mock-wallet", {
      signing: ["transaction", "auth_entry", "message"],
      networks: ["testnet", "mainnet", "futurenet"],
      transactions: ["classic", "soroban", "fee_bump"],
      supportsNetworkSwitch: true,
      supportsAccountChangeEvent: true,
    });
    const service = makeService([custom]);

    expect(service.hasCapabilities("mock-wallet", { networks: ["futurenet"] })).toBe(true);
    expect(service.hasCapabilities("freighter", {})).toBe(false); // not in this registry
  });

  it("allows adding to a live registry via register()", () => {
    const registry = new WalletCapabilityRegistry([]);
    const service = new WalletCapabilityService(registry);

    expect(service.hasCapabilities("freighter", {})).toBe(false);

    registry.register(walletWith("freighter", { displayName: "Freighter Custom" }));
    expect(service.hasCapabilities("freighter", { signing: ["transaction"] })).toBe(true);
  });

  it("allows removing a wallet via unregister()", () => {
    const registry = makeRegistry();
    const service = new WalletCapabilityService(registry);

    expect(service.hasCapabilities("freighter", {})).toBe(true);
    registry.unregister("freighter");
    expect(service.hasCapabilities("freighter", {})).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Boundary cases
// ---------------------------------------------------------------------------

describe("boundary cases", () => {
  it("empty walletIds list to negotiate throws NO_CAPABLE_WALLET", () => {
    const service = makeService();
    expectCode(() => service.negotiate([], {}), "NO_CAPABLE_WALLET");
  });

  it("empty requirement matches every registered wallet in negotiate", () => {
    const service = makeService([walletWith("w1"), walletWith("w2")]);
    const result = service.negotiate(["w2", "w1"], {});
    expect(result.walletId).toBe("w2"); // first in list
  });

  it("WalletCapabilityError carries the walletId that caused it", () => {
    const service = makeService();
    const err = (() => {
      try {
        service.assertCapability("rabet", { transactions: ["soroban"] });
      } catch (e) {
        return e as WalletCapabilityError;
      }
    })();
    expect(err?.walletId).toBe("rabet");
    expect(err?.code).toBe("MISSING_TRANSACTION_CAPABILITY");
    expect(err?.name).toBe("WalletCapabilityError");
  });

  it("negotiate with one unregistered + one capable wallet skips the unregistered one", () => {
    const service = makeService();
    const result = service.negotiate(["phantom", "freighter"], { signing: ["transaction"] });
    expect(result.walletId).toBe("freighter");
  });

  it("supportsNetworkSwitch flag is accurately declared for all default wallets", () => {
    const service = makeService();
    for (const id of ["freighter", "albedo", "xbull", "rabet", "lobstr", "rango"]) {
      const cap = service.getCapabilities(id)!;
      // All default wallets require manual network switch
      expect(cap.supportsNetworkSwitch).toBe(false);
    }
  });

  it("supportsAccountChangeEvent is true only for wallets that emit the event", () => {
    const service = makeService();
    expect(service.getCapabilities("freighter")!.supportsAccountChangeEvent).toBe(true);
    expect(service.getCapabilities("xbull")!.supportsAccountChangeEvent).toBe(true);
    expect(service.getCapabilities("albedo")!.supportsAccountChangeEvent).toBe(false);
    expect(service.getCapabilities("rabet")!.supportsAccountChangeEvent).toBe(false);
    expect(service.getCapabilities("lobstr")!.supportsAccountChangeEvent).toBe(false);
    expect(service.getCapabilities("rango")!.supportsAccountChangeEvent).toBe(false);
  });
});
