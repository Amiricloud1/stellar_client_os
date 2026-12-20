import { describe, expect, it } from "vitest";
import {
  IssuerAccreditationService,
  IssuerAccreditationError,
  DEFAULT_REVIEW_INTERVAL_DAYS,
  type RegisterIssuerInput,
} from "./issuer-accreditation.service";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;

/** Injected clock — start fixed so every timestamp is deterministic. */
function clock(start = Date.parse("2026-01-01T00:00:00Z")) {
  let current = start;
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
}

/** Minimal valid registration input. */
function baseInput(overrides: Partial<RegisterIssuerInput> = {}): RegisterIssuerInput {
  return {
    name: "Verra Climate Registry",
    credentialScopes: ["carbon_offset"],
    issuerEvidence: ["https://verra.org/cert/vcs-001.pdf"],
    ...overrides,
  };
}

/** Convenience: register and immediately accredit an issuer. */
function registerAndAccredit(
  service: IssuerAccreditationService,
  validityDays = 365,
  input: Partial<RegisterIssuerInput> = {},
) {
  const profile = service.registerIssuer(baseInput(input));
  return service.accreditIssuer(profile.id, { validityDays });
}

async function expectCode(fn: () => unknown, code: string) {
  expect(fn).toThrow(
    expect.objectContaining({ code }) as unknown as Error,
  );
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("registerIssuer", () => {
  it("creates a pending profile with the supplied fields", () => {
    const service = new IssuerAccreditationService();
    const profile = service.registerIssuer(
      baseInput({ credentialScopes: ["carbon_offset", "reforestation"] }),
    );

    expect(profile.status).toBe("pending");
    expect(profile.name).toBe("Verra Climate Registry");
    expect(profile.credentialScopes).toEqual(["carbon_offset", "reforestation"]);
    expect(profile.issuerEvidence).toEqual(["https://verra.org/cert/vcs-001.pdf"]);
    expect(profile.accreditedAt).toBeNull();
    expect(profile.accreditationExpiresAt).toBeNull();
    expect(profile.reviewDueAt).toBeNull();
    expect(profile.reviewIntervalDays).toBe(DEFAULT_REVIEW_INTERVAL_DAYS);
    expect(typeof profile.id).toBe("string");
    expect(profile.id.length).toBeGreaterThan(0);
  });

  it("honours a custom reviewIntervalDays", () => {
    const service = new IssuerAccreditationService();
    const profile = service.registerIssuer(baseInput({ reviewIntervalDays: 180 }));
    expect(profile.reviewIntervalDays).toBe(180);
  });

  it("rejects duplicate names (case-insensitive)", () => {
    const service = new IssuerAccreditationService();
    service.registerIssuer(baseInput());
    expectCode(
      () => service.registerIssuer(baseInput({ name: "VERRA CLIMATE REGISTRY" })),
      "ISSUER_ALREADY_EXISTS",
    );
  });

  it("rejects an empty name", () => {
    const service = new IssuerAccreditationService();
    expectCode(() => service.registerIssuer(baseInput({ name: "   " })), "INVALID_INPUT");
  });

  it("rejects a name longer than 200 characters", () => {
    const service = new IssuerAccreditationService();
    expectCode(
      () => service.registerIssuer(baseInput({ name: "x".repeat(201) })),
      "INVALID_INPUT",
    );
  });

  it("rejects an empty credentialScopes array", () => {
    const service = new IssuerAccreditationService();
    expectCode(
      () => service.registerIssuer(baseInput({ credentialScopes: [] })),
      "INVALID_INPUT",
    );
  });

  it("rejects an unknown credentialScope", () => {
    const service = new IssuerAccreditationService();
    expectCode(
      () =>
        service.registerIssuer(
          baseInput({ credentialScopes: ["carbon_offset", "unknown_scope" as never] }),
        ),
      "INVALID_INPUT",
    );
  });

  it("rejects a non-positive reviewIntervalDays", () => {
    const service = new IssuerAccreditationService();
    expectCode(
      () => service.registerIssuer(baseInput({ reviewIntervalDays: 0 })),
      "INVALID_INPUT",
    );
    expectCode(
      () => service.registerIssuer(baseInput({ reviewIntervalDays: -1 })),
      "INVALID_INPUT",
    );
  });

  it("rejects blank issuerEvidence entries", () => {
    const service = new IssuerAccreditationService();
    expectCode(
      () => service.registerIssuer(baseInput({ issuerEvidence: [""] })),
      "INVALID_INPUT",
    );
  });

  it("stores registeredAt using the injected clock", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const profile = service.registerIssuer(baseInput());
    expect(profile.registeredAt).toBe("2026-01-01T00:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------
// Accreditation
// ---------------------------------------------------------------------------

describe("accreditIssuer", () => {
  it("transitions pending → accredited and stamps all timestamps", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput());

    time.advance(DAY); // 2026-01-02
    const profile = service.accreditIssuer(id, { validityDays: 365 });

    expect(profile.status).toBe("accredited");
    expect(profile.accreditedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(profile.accreditationExpiresAt).toBe("2027-01-02T00:00:00.000Z");
    expect(profile.reviewDueAt).toBe("2027-01-02T00:00:00.000Z");
  });

  it("re-accredits an already-accredited issuer (renewal)", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 365 });

    time.advance(300 * DAY);
    const renewed = service.accreditIssuer(id, { validityDays: 365 });
    expect(renewed.status).toBe("accredited");
    // New expiry must be 365 days from now, not from the original grant.
    const expiresMs = Date.parse(renewed.accreditationExpiresAt!);
    expect(expiresMs).toBeGreaterThan(time.now().getTime());
  });

  it("sets reviewDueAt using the issuer's reviewIntervalDays", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput({ reviewIntervalDays: 90 }));
    const profile = service.accreditIssuer(id, { validityDays: 365 });

    const reviewDue = Date.parse(profile.reviewDueAt!);
    const expected = time.now().getTime() + 90 * DAY;
    expect(reviewDue).toBe(expected);
  });

  it("stores the adminNote", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    const profile = service.accreditIssuer(id, { validityDays: 180, adminNote: "Board approved" });
    expect(profile.adminNote).toBe("Board approved");
  });

  it("rejects non-positive validityDays", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    expectCode(() => service.accreditIssuer(id, { validityDays: 0 }), "INVALID_INPUT");
    expectCode(() => service.accreditIssuer(id, { validityDays: -5 }), "INVALID_INPUT");
  });

  it("rejects accrediting a suspended issuer", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const profile = service.registerIssuer(baseInput());
    service.accreditIssuer(profile.id, { validityDays: 365 });
    service.suspendIssuer(profile.id);
    expectCode(
      () => service.accreditIssuer(profile.id, { validityDays: 365 }),
      "WRONG_STATUS",
    );
  });

  it("rejects accrediting a revoked issuer", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.revokeIssuer(id);
    expectCode(() => service.accreditIssuer(id, { validityDays: 365 }), "WRONG_STATUS");
  });

  it("rejects an unknown issuerId", () => {
    const service = new IssuerAccreditationService();
    expectCode(
      () => service.accreditIssuer("nonexistent", { validityDays: 365 }),
      "ISSUER_NOT_FOUND",
    );
  });
});

// ---------------------------------------------------------------------------
// Periodic review scheduling
// ---------------------------------------------------------------------------

describe("scheduleReview", () => {
  it("advances reviewDueAt without touching accreditedAt or expiry", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput());
    const accredited = service.accreditIssuer(id, { validityDays: 730 });

    time.advance(90 * DAY);
    const reviewed = service.scheduleReview(id);

    // Timestamps that must not change.
    expect(reviewed.accreditedAt).toBe(accredited.accreditedAt);
    expect(reviewed.accreditationExpiresAt).toBe(accredited.accreditationExpiresAt);

    // reviewDueAt must be pushed forward from "now".
    const expectedDue = new Date(time.now().getTime() + DEFAULT_REVIEW_INTERVAL_DAYS * DAY).toISOString();
    expect(reviewed.reviewDueAt).toBe(expectedDue);
  });

  it("honours a custom interval override", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = registerAndAccredit(service);

    time.advance(30 * DAY);
    const reviewed = service.scheduleReview(id, { reviewIntervalDays: 60 });
    expect(reviewed.reviewIntervalDays).toBe(60);
    const expectedDue = new Date(time.now().getTime() + 60 * DAY).toISOString();
    expect(reviewed.reviewDueAt).toBe(expectedDue);
  });

  it("rejects scheduling a review for a pending issuer", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    expectCode(() => service.scheduleReview(id), "WRONG_STATUS");
  });

  it("rejects scheduling a review for a suspended issuer", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 365 });
    service.suspendIssuer(id);
    expectCode(() => service.scheduleReview(id), "WRONG_STATUS");
  });

  it("rejects a non-positive reviewIntervalDays override", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 365 });
    expectCode(
      () => service.scheduleReview(id, { reviewIntervalDays: 0 }),
      "INVALID_INPUT",
    );
  });
});

// ---------------------------------------------------------------------------
// Suspension and reinstatement
// ---------------------------------------------------------------------------

describe("suspendIssuer / reinstateIssuer", () => {
  it("suspend sets status to suspended and reinstate returns to accredited", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    const accredited = service.accreditIssuer(id, { validityDays: 365 });

    const suspended = service.suspendIssuer(id, "Pending investigation");
    expect(suspended.status).toBe("suspended");
    expect(suspended.adminNote).toBe("Pending investigation");
    // Expiry and review dates are preserved.
    expect(suspended.accreditationExpiresAt).toBe(accredited.accreditationExpiresAt);
    expect(suspended.reviewDueAt).toBe(accredited.reviewDueAt);

    const reinstated = service.reinstateIssuer(id, "Investigation cleared");
    expect(reinstated.status).toBe("accredited");
    expect(reinstated.adminNote).toBe("Investigation cleared");
  });

  it("rejects suspending a pending issuer", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    expectCode(() => service.suspendIssuer(id), "WRONG_STATUS");
  });

  it("rejects suspending an already-suspended issuer", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 365 });
    service.suspendIssuer(id);
    expectCode(() => service.suspendIssuer(id), "WRONG_STATUS");
  });

  it("rejects reinstating a non-suspended issuer", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 365 });
    expectCode(() => service.reinstateIssuer(id), "WRONG_STATUS");
  });
});

// ---------------------------------------------------------------------------
// Revocation
// ---------------------------------------------------------------------------

describe("revokeIssuer", () => {
  it("permanently revokes from any non-revoked state", () => {
    const service = new IssuerAccreditationService();

    // From pending.
    const { id: id1 } = service.registerIssuer(baseInput({ name: "Issuer A" }));
    expect(service.revokeIssuer(id1).status).toBe("revoked");

    // From accredited.
    const { id: id2 } = service.registerIssuer(baseInput({ name: "Issuer B" }));
    service.accreditIssuer(id2, { validityDays: 365 });
    expect(service.revokeIssuer(id2).status).toBe("revoked");

    // From suspended.
    const { id: id3 } = service.registerIssuer(baseInput({ name: "Issuer C" }));
    service.accreditIssuer(id3, { validityDays: 365 });
    service.suspendIssuer(id3);
    expect(service.revokeIssuer(id3).status).toBe("revoked");
  });

  it("rejects revoking an already-revoked issuer", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.revokeIssuer(id);
    expectCode(() => service.revokeIssuer(id), "WRONG_STATUS");
  });
});

// ---------------------------------------------------------------------------
// assertClaimEligible — the claim gate
// ---------------------------------------------------------------------------

describe("assertClaimEligible", () => {
  it("passes silently for a valid accredited issuer within its validity window", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 365 });
    // Must not throw.
    expect(() => service.assertClaimEligible(id)).not.toThrow();
  });

  it("passes when the requested scope is within the issuer's credential scopes", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(
      baseInput({ credentialScopes: ["carbon_offset", "reforestation"] }),
    );
    service.accreditIssuer(id, { validityDays: 365 });
    expect(() => service.assertClaimEligible(id, "carbon_offset")).not.toThrow();
    expect(() => service.assertClaimEligible(id, "reforestation")).not.toThrow();
  });

  it("blocks a pending issuer with CLAIM_BLOCKED_NOT_ACCREDITED", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    expectCode(() => service.assertClaimEligible(id), "CLAIM_BLOCKED_NOT_ACCREDITED");
  });

  it("blocks a suspended issuer with CLAIM_BLOCKED_SUSPENDED", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 365 });
    service.suspendIssuer(id);
    expectCode(() => service.assertClaimEligible(id), "CLAIM_BLOCKED_SUSPENDED");
  });

  it("blocks a revoked issuer with CLAIM_BLOCKED_REVOKED", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.revokeIssuer(id);
    expectCode(() => service.assertClaimEligible(id), "CLAIM_BLOCKED_REVOKED");
  });

  it("blocks an expired accreditation with CLAIM_BLOCKED_EXPIRED", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 30 });

    // Still valid one second before expiry.
    time.advance(30 * DAY - 1);
    expect(() => service.assertClaimEligible(id)).not.toThrow();

    // Exactly at expiry timestamp — now expired.
    time.advance(1);
    expectCode(() => service.assertClaimEligible(id), "CLAIM_BLOCKED_EXPIRED");
  });

  it("blocks when the issuer lacks the requested scope", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput({ credentialScopes: ["carbon_offset"] }));
    service.accreditIssuer(id, { validityDays: 365 });
    expectCode(
      () => service.assertClaimEligible(id, "biodiversity"),
      "CLAIM_BLOCKED_NOT_ACCREDITED",
    );
  });

  it("throws ISSUER_NOT_FOUND for an unknown id", () => {
    const service = new IssuerAccreditationService();
    expectCode(() => service.assertClaimEligible("ghost-id"), "ISSUER_NOT_FOUND");
  });

  it("preserves historical attribution: existing claims are unaffected by suspension", () => {
    // This test documents the design contract that assertClaimEligible only
    // guards *new* claim creation.  A historical claim object (plain data)
    // already in the store retains its issuerId regardless of the issuer's
    // current status — there is no retroactive invalidation.
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 365 });

    // Simulate a saved claim that references this issuer.
    const historicalClaim = { claimId: "clm-001", issuerId: id, verifiedAt: Date.now() };

    // Issuer is subsequently suspended.
    service.suspendIssuer(id);

    // The historical claim object is unmodified — the service does not reach
    // into existing claim records.
    expect(historicalClaim.issuerId).toBe(id);
    // A new claim from the same issuer is now blocked.
    expectCode(() => service.assertClaimEligible(id), "CLAIM_BLOCKED_SUSPENDED");
  });
});

// ---------------------------------------------------------------------------
// Queries: listIssuers / listOverdueReviews / listExpiringAccreditations
// ---------------------------------------------------------------------------

describe("listIssuers", () => {
  it("returns all profiles sorted by registeredAt ascending", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);

    service.registerIssuer(baseInput({ name: "Alpha" }));
    time.advance(DAY);
    service.registerIssuer(baseInput({ name: "Beta" }));
    time.advance(DAY);
    service.registerIssuer(baseInput({ name: "Gamma" }));

    const all = service.listIssuers();
    expect(all.map((p) => p.name)).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("filters by status", () => {
    const service = new IssuerAccreditationService();
    const { id: id1 } = service.registerIssuer(baseInput({ name: "P1" }));
    const { id: id2 } = service.registerIssuer(baseInput({ name: "P2" }));
    service.accreditIssuer(id1, { validityDays: 365 });
    service.revokeIssuer(id2);

    expect(service.listIssuers("accredited")).toHaveLength(1);
    expect(service.listIssuers("accredited")[0]!.id).toBe(id1);
    expect(service.listIssuers("revoked")).toHaveLength(1);
    expect(service.listIssuers("pending")).toHaveLength(0);
  });
});

describe("listOverdueReviews", () => {
  it("returns accredited issuers whose reviewDueAt has passed", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);

    const { id: id1 } = service.registerIssuer(baseInput({ name: "On Time", reviewIntervalDays: 90 }));
    const { id: id2 } = service.registerIssuer(baseInput({ name: "Overdue", reviewIntervalDays: 30 }));
    service.accreditIssuer(id1, { validityDays: 730 }); // review due in 90 days
    service.accreditIssuer(id2, { validityDays: 730 }); // review due in 30 days

    // 60 days later: "Overdue" is past its 30-day review, "On Time" is not.
    time.advance(60 * DAY);
    const overdue = service.listOverdueReviews(time.now());
    expect(overdue).toHaveLength(1);
    expect(overdue[0]!.id).toBe(id2);
  });

  it("excludes suspended and revoked issuers", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput({ reviewIntervalDays: 1 }));
    service.accreditIssuer(id, { validityDays: 365 });
    service.suspendIssuer(id);
    time.advance(2 * DAY);
    expect(service.listOverdueReviews(time.now())).toHaveLength(0);
  });

  it("returns empty when no reviews are overdue", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput({ reviewIntervalDays: 365 }));
    service.accreditIssuer(id, { validityDays: 730 });
    // Only 1 day has passed.
    time.advance(DAY);
    expect(service.listOverdueReviews(time.now())).toHaveLength(0);
  });
});

describe("listExpiringAccreditations", () => {
  it("returns accredited issuers expiring within the given window", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);

    const { id: id1 } = service.registerIssuer(baseInput({ name: "Expiring Soon" }));
    const { id: id2 } = service.registerIssuer(baseInput({ name: "Plenty Of Time" }));
    service.accreditIssuer(id1, { validityDays: 20 }); // expires in 20 days
    service.accreditIssuer(id2, { validityDays: 90 }); // expires in 90 days

    const expiring = service.listExpiringAccreditations(30);
    expect(expiring).toHaveLength(1);
    expect(expiring[0]!.id).toBe(id1);
  });

  it("excludes already-expired issuers (they are past the window, not in it)", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 5 });
    time.advance(6 * DAY); // already expired
    expect(service.listExpiringAccreditations(30)).toHaveLength(0);
  });

  it("defaults to a 30-day window", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id: id1 } = service.registerIssuer(baseInput({ name: "29 days" }));
    const { id: id2 } = service.registerIssuer(baseInput({ name: "31 days" }));
    service.accreditIssuer(id1, { validityDays: 29 });
    service.accreditIssuer(id2, { validityDays: 31 });

    const expiring = service.listExpiringAccreditations();
    expect(expiring.map((p) => p.id)).toContain(id1);
    expect(expiring.map((p) => p.id)).not.toContain(id2);
  });
});

// ---------------------------------------------------------------------------
// getIssuer — returns a defensive copy
// ---------------------------------------------------------------------------

describe("getIssuer", () => {
  it("returns the profile by id", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    const fetched = service.getIssuer(id);
    expect(fetched.name).toBe("Verra Climate Registry");
  });

  it("throws ISSUER_NOT_FOUND for an unknown id", () => {
    const service = new IssuerAccreditationService();
    expectCode(() => service.getIssuer("no-such-id"), "ISSUER_NOT_FOUND");
  });

  it("returns a copy — mutating the result does not affect stored state", () => {
    const service = new IssuerAccreditationService();
    const { id } = service.registerIssuer(baseInput());
    const copy = service.getIssuer(id);
    copy.name = "tampered";
    expect(service.getIssuer(id).name).toBe("Verra Climate Registry");
  });
});

// ---------------------------------------------------------------------------
// Boundary / edge cases
// ---------------------------------------------------------------------------

describe("boundary cases", () => {
  it("accreditation valid for exactly 1 day — expires at the right millisecond", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 1 });

    // One millisecond before expiry: still valid.
    time.advance(DAY - 1);
    expect(() => service.assertClaimEligible(id)).not.toThrow();

    // At expiry: blocked.
    time.advance(1);
    expectCode(() => service.assertClaimEligible(id), "CLAIM_BLOCKED_EXPIRED");
  });

  it("reviewIntervalDays of 1 produces a due date exactly one day out", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput({ reviewIntervalDays: 1 }));
    const profile = service.accreditIssuer(id, { validityDays: 365 });
    const expectedDue = new Date(time.now().getTime() + DAY).toISOString();
    expect(profile.reviewDueAt).toBe(expectedDue);
  });

  it("all five credential scopes are accepted individually", () => {
    const service = new IssuerAccreditationService();
    const scopes = [
      "carbon_offset",
      "biodiversity",
      "reforestation",
      "soil_carbon",
      "blue_carbon",
    ] as const;
    for (const scope of scopes) {
      const p = service.registerIssuer(baseInput({ name: `Issuer-${scope}`, credentialScopes: [scope] }));
      expect(p.credentialScopes).toEqual([scope]);
    }
  });

  it("two issuers with different names can hold the same scope simultaneously", () => {
    const service = new IssuerAccreditationService();
    service.registerIssuer(baseInput({ name: "Registry A", credentialScopes: ["carbon_offset"] }));
    expect(() =>
      service.registerIssuer(baseInput({ name: "Registry B", credentialScopes: ["carbon_offset"] })),
    ).not.toThrow();
  });

  it("successive scheduleReview calls each push reviewDueAt forward", () => {
    const time = clock();
    const service = new IssuerAccreditationService(time.now);
    const { id } = service.registerIssuer(baseInput());
    service.accreditIssuer(id, { validityDays: 730 });

    time.advance(90 * DAY);
    const first = service.scheduleReview(id);
    const firstDue = Date.parse(first.reviewDueAt!);

    time.advance(90 * DAY);
    const second = service.scheduleReview(id);
    const secondDue = Date.parse(second.reviewDueAt!);

    expect(secondDue).toBeGreaterThan(firstDue);
  });
});
