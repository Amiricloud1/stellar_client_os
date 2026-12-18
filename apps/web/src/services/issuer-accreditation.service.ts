/**
 * Issuer Accreditation and Periodic Review — issue #352
 *
 * Makes issuer eligibility and review status visible before carbon or impact
 * claims are accepted as verified. An issuer (a standards body, registry, or
 * verifier organisation) must hold an active, non-expired accreditation before
 * the system will accept a new verified claim they sign. Historical claims
 * already attributed to that issuer are preserved even after suspension or
 * expiry.
 *
 * Lifecycle: register → accredit → (periodic review) → suspend | revoke.
 *   - `registerIssuer`     — admin-only: creates the profile in pending state.
 *   - `accreditIssuer`     — admin-only: stamps accreditedAt and sets reviewDueAt.
 *   - `scheduleReview`     — admin-only: advances reviewDueAt after a successful
 *                            periodic review without resetting other fields.
 *   - `suspendIssuer`      — admin-only: blocks new claims immediately; reversible.
 *   - `reinstateIssuer`    — admin-only: lifts a suspension.
 *   - `revokeIssuer`       — admin-only: permanent removal.
 *   - `assertClaimEligible`— throws when the issuer cannot sign new claims
 *                            (not accredited, expired, or suspended).
 *   - `listIssuers`        — returns all profiles, optionally filtered by status.
 *
 * Clock injection keeps every time-sensitive boundary deterministically testable.
 */

import { randomUUID } from "crypto";

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

export const ISSUER_CREDENTIAL_SCOPES = [
  "carbon_offset",
  "biodiversity",
  "reforestation",
  "soil_carbon",
  "blue_carbon",
] as const;

export type IssuerCredentialScope = (typeof ISSUER_CREDENTIAL_SCOPES)[number];

export const ISSUER_STATUSES = [
  "pending",
  "accredited",
  "suspended",
  "revoked",
] as const;

export type IssuerStatus = (typeof ISSUER_STATUSES)[number];

/** Default review interval when none is supplied: 1 year (365 days). */
export const DEFAULT_REVIEW_INTERVAL_DAYS = 365;

// ---------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------

/** Auditable profile for an environmental-claim issuer. */
export interface IssuerProfile {
  /** Stable unique identifier (UUID v4). */
  id: string;
  /** Human-readable display name. */
  name: string;
  /** Standards or methodologies this issuer is authorised to certify. */
  credentialScopes: IssuerCredentialScope[];
  /** Current lifecycle status. */
  status: IssuerStatus;
  /**
   * Supporting documentary evidence (e.g. registration certificate URL,
   * standards-body membership document).
   */
  issuerEvidence: string[];
  /** ISO 8601 timestamp when the issuer was first registered. */
  registeredAt: string;
  /**
   * ISO 8601 timestamp when accreditation was granted (null until the first
   * `accreditIssuer` call).
   */
  accreditedAt: string | null;
  /**
   * ISO 8601 timestamp after which the accreditation is considered expired and
   * new claims are blocked.
   */
  accreditationExpiresAt: string | null;
  /**
   * ISO 8601 timestamp when the next periodic review must be completed.
   * Null until the issuer is accredited.
   */
  reviewDueAt: string | null;
  /**
   * How often (in days) a periodic review is required. Defaults to
   * DEFAULT_REVIEW_INTERVAL_DAYS.
   */
  reviewIntervalDays: number;
  /** ISO 8601 timestamp of the last status-change, for the audit log. */
  updatedAt: string;
  /** Free-text note recorded with the most recent admin action. */
  adminNote?: string;
}

export interface RegisterIssuerInput {
  name: string;
  credentialScopes: IssuerCredentialScope[];
  issuerEvidence?: string[];
  reviewIntervalDays?: number;
}

export interface AccreditIssuerInput {
  /** How long (in days) this accreditation is valid. Must be ≥ 1. */
  validityDays: number;
  adminNote?: string;
}

export interface ScheduleReviewInput {
  /**
   * Override the next review interval in days.  When omitted the issuer's
   * stored reviewIntervalDays is used.
   */
  reviewIntervalDays?: number;
  adminNote?: string;
}

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export type IssuerAccreditationErrorCode =
  | "ISSUER_NOT_FOUND"
  | "ISSUER_ALREADY_EXISTS"
  | "INVALID_INPUT"
  | "WRONG_STATUS"
  | "CLAIM_BLOCKED_NOT_ACCREDITED"
  | "CLAIM_BLOCKED_EXPIRED"
  | "CLAIM_BLOCKED_SUSPENDED"
  | "CLAIM_BLOCKED_REVOKED";

export class IssuerAccreditationError extends Error {
  constructor(
    message: string,
    public readonly code: IssuerAccreditationErrorCode,
  ) {
    super(message);
    this.name = "IssuerAccreditationError";
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class IssuerAccreditationService {
  private readonly issuers = new Map<string, IssuerProfile>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  // -------------------------------------------------------------------------
  // Mutations (admin-only in production; auth is enforced at the API layer)
  // -------------------------------------------------------------------------

  /**
   * Creates an issuer profile in `pending` state. Names must be unique within
   * the registry.
   */
  registerIssuer(input: RegisterIssuerInput): IssuerProfile {
    this.validateRegisterInput(input);

    // Reject duplicate names (case-insensitive) to avoid confusion.
    const normalised = input.name.trim().toLowerCase();
    for (const existing of this.issuers.values()) {
      if (existing.name.trim().toLowerCase() === normalised) {
        throw new IssuerAccreditationError(
          `An issuer named "${input.name}" already exists`,
          "ISSUER_ALREADY_EXISTS",
        );
      }
    }

    const now = this.now().toISOString();
    const profile: IssuerProfile = {
      id: randomUUID(),
      name: input.name.trim(),
      credentialScopes: [...input.credentialScopes],
      status: "pending",
      issuerEvidence: input.issuerEvidence ? [...input.issuerEvidence] : [],
      registeredAt: now,
      accreditedAt: null,
      accreditationExpiresAt: null,
      reviewDueAt: null,
      reviewIntervalDays: input.reviewIntervalDays ?? DEFAULT_REVIEW_INTERVAL_DAYS,
      updatedAt: now,
    };

    this.issuers.set(profile.id, profile);
    return { ...profile };
  }

  /**
   * Grants accreditation to a pending or previously-reinstated issuer.
   * Sets accreditedAt, accreditationExpiresAt, and reviewDueAt.
   */
  accreditIssuer(issuerId: string, input: AccreditIssuerInput): IssuerProfile {
    if (!Number.isInteger(input.validityDays) || input.validityDays < 1) {
      throw new IssuerAccreditationError(
        "validityDays must be a positive integer",
        "INVALID_INPUT",
      );
    }

    const profile = this.loadIssuer(issuerId);

    if (profile.status !== "pending" && profile.status !== "accredited") {
      throw new IssuerAccreditationError(
        `Cannot accredit an issuer with status "${profile.status}"`,
        "WRONG_STATUS",
      );
    }

    const now = this.now();
    const accreditedAt = now.toISOString();
    const expiresAt = new Date(
      now.getTime() + input.validityDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    const reviewDueAt = new Date(
      now.getTime() + profile.reviewIntervalDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    const updated: IssuerProfile = {
      ...profile,
      status: "accredited",
      accreditedAt,
      accreditationExpiresAt: expiresAt,
      reviewDueAt,
      updatedAt: accreditedAt,
      adminNote: input.adminNote,
    };

    this.issuers.set(issuerId, updated);
    return { ...updated };
  }

  /**
   * Advances reviewDueAt after a completed periodic review.  Does not modify
   * expiry or accreditation date — it only acknowledges the review and
   * schedules the next one.
   */
  scheduleReview(issuerId: string, input: ScheduleReviewInput = {}): IssuerProfile {
    const profile = this.loadIssuer(issuerId);

    if (profile.status !== "accredited") {
      throw new IssuerAccreditationError(
        `Periodic review can only be scheduled for an accredited issuer (current status: "${profile.status}")`,
        "WRONG_STATUS",
      );
    }

    const intervalDays = input.reviewIntervalDays ?? profile.reviewIntervalDays;
    if (!Number.isInteger(intervalDays) || intervalDays < 1) {
      throw new IssuerAccreditationError(
        "reviewIntervalDays must be a positive integer",
        "INVALID_INPUT",
      );
    }

    const now = this.now();
    const reviewDueAt = new Date(
      now.getTime() + intervalDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    const updated: IssuerProfile = {
      ...profile,
      reviewDueAt,
      reviewIntervalDays: intervalDays,
      updatedAt: now.toISOString(),
      adminNote: input.adminNote,
    };

    this.issuers.set(issuerId, updated);
    return { ...updated };
  }

  /**
   * Suspends an accredited issuer. New claims are immediately blocked; the
   * issuer can be reinstated (reversible).
   */
  suspendIssuer(issuerId: string, adminNote?: string): IssuerProfile {
    const profile = this.loadIssuer(issuerId);

    if (profile.status !== "accredited") {
      throw new IssuerAccreditationError(
        `Only an accredited issuer can be suspended (current status: "${profile.status}")`,
        "WRONG_STATUS",
      );
    }

    const now = this.now().toISOString();
    const updated: IssuerProfile = {
      ...profile,
      status: "suspended",
      updatedAt: now,
      adminNote,
    };

    this.issuers.set(issuerId, updated);
    return { ...updated };
  }

  /**
   * Lifts a suspension. The issuer returns to `accredited` with its original
   * expiry and review dates intact.
   */
  reinstateIssuer(issuerId: string, adminNote?: string): IssuerProfile {
    const profile = this.loadIssuer(issuerId);

    if (profile.status !== "suspended") {
      throw new IssuerAccreditationError(
        `Only a suspended issuer can be reinstated (current status: "${profile.status}")`,
        "WRONG_STATUS",
      );
    }

    const now = this.now().toISOString();
    const updated: IssuerProfile = {
      ...profile,
      status: "accredited",
      updatedAt: now,
      adminNote,
    };

    this.issuers.set(issuerId, updated);
    return { ...updated };
  }

  /**
   * Permanently revokes an issuer. Historical claims retain attribution but
   * no new claims are accepted. Revocation cannot be undone through the normal
   * lifecycle — a new issuer profile must be registered.
   */
  revokeIssuer(issuerId: string, adminNote?: string): IssuerProfile {
    const profile = this.loadIssuer(issuerId);

    if (profile.status === "revoked") {
      throw new IssuerAccreditationError(
        "Issuer is already revoked",
        "WRONG_STATUS",
      );
    }

    const now = this.now().toISOString();
    const updated: IssuerProfile = {
      ...profile,
      status: "revoked",
      updatedAt: now,
      adminNote,
    };

    this.issuers.set(issuerId, updated);
    return { ...updated };
  }

  // -------------------------------------------------------------------------
  // Claim eligibility gate
  // -------------------------------------------------------------------------

  /**
   * Asserts that the issuer with `issuerId` may sign a new verified claim
   * right now. Throws an `IssuerAccreditationError` with an appropriate code
   * when the issuer is ineligible. Historical claims are unaffected — only
   * call this gate before persisting a *new* claim.
   *
   * Optionally filtered by `scope`: if supplied, the issuer must hold that
   * credential scope in addition to being active.
   */
  assertClaimEligible(issuerId: string, scope?: IssuerCredentialScope): void {
    const profile = this.loadIssuer(issuerId);

    switch (profile.status) {
      case "pending":
        throw new IssuerAccreditationError(
          `Issuer "${profile.name}" has not been accredited yet`,
          "CLAIM_BLOCKED_NOT_ACCREDITED",
        );
      case "suspended":
        throw new IssuerAccreditationError(
          `Issuer "${profile.name}" is currently suspended`,
          "CLAIM_BLOCKED_SUSPENDED",
        );
      case "revoked":
        throw new IssuerAccreditationError(
          `Issuer "${profile.name}" has been permanently revoked`,
          "CLAIM_BLOCKED_REVOKED",
        );
      case "accredited":
        break;
    }

    // Accreditation expiry check.
    if (profile.accreditationExpiresAt) {
      const expiresMs = Date.parse(profile.accreditationExpiresAt);
      if (this.now().getTime() >= expiresMs) {
        throw new IssuerAccreditationError(
          `Issuer "${profile.name}" accreditation expired at ${profile.accreditationExpiresAt}`,
          "CLAIM_BLOCKED_EXPIRED",
        );
      }
    }

    // Credential scope check (optional).
    if (scope && !profile.credentialScopes.includes(scope)) {
      throw new IssuerAccreditationError(
        `Issuer "${profile.name}" is not accredited for scope "${scope}"`,
        "CLAIM_BLOCKED_NOT_ACCREDITED",
      );
    }
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  getIssuer(issuerId: string): IssuerProfile {
    return { ...this.loadIssuer(issuerId) };
  }

  /**
   * Returns all issuer profiles, optionally filtered by status.
   * Results are sorted by registeredAt ascending.
   */
  listIssuers(statusFilter?: IssuerStatus): IssuerProfile[] {
    const all = [...this.issuers.values()]
      .filter((p) => !statusFilter || p.status === statusFilter)
      .sort((a, b) => a.registeredAt.localeCompare(b.registeredAt));
    return all.map((p) => ({ ...p }));
  }

  /**
   * Returns every issuer whose reviewDueAt is at or before `asOf`.
   * Useful for a background job that reminds admins to complete periodic reviews.
   */
  listOverdueReviews(asOf: Date = this.now()): IssuerProfile[] {
    const asOfMs = asOf.getTime();
    return [...this.issuers.values()]
      .filter(
        (p) =>
          p.status === "accredited" &&
          p.reviewDueAt !== null &&
          Date.parse(p.reviewDueAt) <= asOfMs,
      )
      .sort((a, b) => (a.reviewDueAt ?? "").localeCompare(b.reviewDueAt ?? ""))
      .map((p) => ({ ...p }));
  }

  /**
   * Returns every accredited issuer whose accreditation expires within the
   * next `withinDays` days (defaults to 30). Useful for proactive renewal alerts.
   */
  listExpiringAccreditations(withinDays = 30): IssuerProfile[] {
    const now = this.now().getTime();
    const horizon = now + withinDays * 24 * 60 * 60 * 1000;
    return [...this.issuers.values()]
      .filter(
        (p) =>
          p.status === "accredited" &&
          p.accreditationExpiresAt !== null &&
          Date.parse(p.accreditationExpiresAt) > now &&
          Date.parse(p.accreditationExpiresAt) <= horizon,
      )
      .sort((a, b) =>
        (a.accreditationExpiresAt ?? "").localeCompare(b.accreditationExpiresAt ?? ""),
      )
      .map((p) => ({ ...p }));
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private loadIssuer(issuerId: string): IssuerProfile {
    const profile = this.issuers.get(issuerId);
    if (!profile) {
      throw new IssuerAccreditationError(
        `Issuer "${issuerId}" not found`,
        "ISSUER_NOT_FOUND",
      );
    }
    return profile;
  }

  private validateRegisterInput(input: RegisterIssuerInput): void {
    const fail = (message: string) => {
      throw new IssuerAccreditationError(message, "INVALID_INPUT");
    };

    if (!input.name?.trim()) fail("name is required");
    if (input.name.trim().length > 200) fail("name must be 200 characters or fewer");

    if (!Array.isArray(input.credentialScopes) || input.credentialScopes.length === 0) {
      fail("at least one credentialScope is required");
    }
    for (const scope of input.credentialScopes) {
      if (!(ISSUER_CREDENTIAL_SCOPES as readonly string[]).includes(scope)) {
        fail(
          `"${scope}" is not a valid credentialScope; must be one of: ${ISSUER_CREDENTIAL_SCOPES.join(", ")}`,
        );
      }
    }

    if (
      input.reviewIntervalDays !== undefined &&
      (!Number.isInteger(input.reviewIntervalDays) || input.reviewIntervalDays < 1)
    ) {
      fail("reviewIntervalDays must be a positive integer");
    }

    if (Array.isArray(input.issuerEvidence)) {
      for (const url of input.issuerEvidence) {
        if (typeof url !== "string" || !url.trim()) {
          fail("each issuerEvidence entry must be a non-empty string");
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Module-level singleton
// ---------------------------------------------------------------------------

let _instance: IssuerAccreditationService | null = null;

export function getIssuerAccreditationService(): IssuerAccreditationService {
  _instance ??= new IssuerAccreditationService();
  return _instance;
}
