/**
 * Campaign discovery ranking explanations and user controls (issue #366).
 *
 * Produces deterministic recommendation and trending orderings with stable
 * reason codes and score contribution summaries while strictly excluding
 * protected or private user attributes.
 */

export const DISCOVERY_RANKING_SCHEMA_VERSION = "1.0.0" as const;

export type CampaignDiscoveryErrorCode =
  | "UNSUPPORTED_PREFERENCE"
  | "PROTECTED_ATTRIBUTE_FORBIDDEN"
  | "INVALID_PAGINATION"
  | "INVALID_CAMPAIGN";

export class CampaignDiscoveryError extends Error {
  public readonly code: CampaignDiscoveryErrorCode;

  constructor(code: CampaignDiscoveryErrorCode, message: string) {
    super(message);
    this.name = "CampaignDiscoveryError";
    this.code = code;
  }
}

export function isCampaignDiscoveryError(
  err: unknown,
): err is CampaignDiscoveryError {
  return err instanceof CampaignDiscoveryError;
}

export type DiscoveryMode = "recommended" | "trending";

export type RankingFactorKey =
  | "categoryMatch"
  | "regionMatch"
  | "verifiedEvidence"
  | "fundingMomentum"
  | "completionProximity"
  | "ecologicalImpact"
  | "recencyBoost";

export type RankingReasonCode =
  | "CATEGORY_MATCH"
  | "REGION_MATCH"
  | "VERIFIED_EVIDENCE"
  | "FUNDING_MOMENTUM"
  | "COMPLETION_PROXIMITY"
  | "ECOLOGICAL_IMPACT"
  | "RECENCY_BOOST"
  | "TRENDING_VELOCITY";

/**
 * Attributes that must never be accepted in ranking preferences or emitted
 * in ranking explanations.
 */
export const PROTECTED_USER_ATTRIBUTES: ReadonlySet<string> = new Set([
  "walletAddress",
  "email",
  "ipAddress",
  "deviceId",
  "donorHistory",
  "privateWatchlistIds",
  "demographicGroup",
  "incomeBracket",
  "politicalAffiliation",
  "healthStatus",
  "religion",
  "gender",
  "age",
  "ethnicity",
]);

const SUPPORTED_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "preferredCategories",
  "preferredRegions",
  "weights",
  "verifiedOnly",
]);

const SUPPORTED_FACTOR_KEYS: ReadonlySet<RankingFactorKey> = new Set([
  "categoryMatch",
  "regionMatch",
  "verifiedEvidence",
  "fundingMomentum",
  "completionProximity",
  "ecologicalImpact",
  "recencyBoost",
]);

const FACTOR_REASON_CODES: Readonly<Record<RankingFactorKey, RankingReasonCode>> = {
  categoryMatch: "CATEGORY_MATCH",
  regionMatch: "REGION_MATCH",
  verifiedEvidence: "VERIFIED_EVIDENCE",
  fundingMomentum: "FUNDING_MOMENTUM",
  completionProximity: "COMPLETION_PROXIMITY",
  ecologicalImpact: "ECOLOGICAL_IMPACT",
  recencyBoost: "RECENCY_BOOST",
};

const DEFAULT_WEIGHTS: Readonly<
  Record<DiscoveryMode, Readonly<Record<RankingFactorKey, number>>>
> = {
  recommended: {
    categoryMatch: 0.25,
    regionMatch: 0.15,
    verifiedEvidence: 0.2,
    fundingMomentum: 0.1,
    completionProximity: 0.1,
    ecologicalImpact: 0.15,
    recencyBoost: 0.05,
  },
  trending: {
    categoryMatch: 0.05,
    regionMatch: 0.05,
    verifiedEvidence: 0.15,
    fundingMomentum: 0.35,
    completionProximity: 0.15,
    ecologicalImpact: 0.1,
    recencyBoost: 0.15,
  },
};

export interface DiscoveryCampaign {
  readonly campaignId: string;
  readonly title: string;
  readonly category: string;
  readonly region: string;
  readonly verifiedEvidence: boolean;
  /** Normalized funding velocity in [0, 1]. */
  readonly fundingVelocityScore: number;
  /** Funding completion ratio in [0, 1]. */
  readonly completionRatio: number;
  /** Normalized ecological impact score in [0, 1]. */
  readonly ecologicalImpactScore: number;
  /** ISO-8601 creation timestamp used for recency and deterministic tie-breaking. */
  readonly createdAt: string;
}

export interface DiscoveryUserPreferences {
  readonly mode?: DiscoveryMode;
  readonly preferredCategories?: readonly string[];
  readonly preferredRegions?: readonly string[];
  readonly weights?: Partial<Record<RankingFactorKey, number>>;
  readonly verifiedOnly?: boolean;
}

export interface DiscoveryPaginationOptions {
  /** 1-indexed page number (default 1). */
  readonly page?: number;
  /** Items per page (default 20, max 100). */
  readonly pageSize?: number;
}

export interface RankCampaignsOptions {
  readonly preferences?: DiscoveryUserPreferences;
  readonly pagination?: DiscoveryPaginationOptions;
  /** Reference timestamp for recency calculations (defaults to 2026-01-01T00:00:00.000Z when omitted for determinism if caller supplies one). */
  readonly asOf?: string;
}

export interface RankingContribution {
  readonly factor: RankingFactorKey;
  readonly reasonCode: RankingReasonCode;
  readonly rawSignal: number;
  readonly weight: number;
  readonly contribution: number;
  readonly summary: string;
}

export interface RankedCampaignItem {
  readonly rank: number;
  readonly campaignId: string;
  readonly title: string;
  readonly totalScore: number;
  readonly reasonCodes: readonly RankingReasonCode[];
  readonly contributions: readonly RankingContribution[];
}

export interface DiscoveryPageInfo {
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly hasNextPage: boolean;
  readonly hasPreviousPage: boolean;
}

export interface RankedCampaignsResult {
  readonly schemaVersion: typeof DISCOVERY_RANKING_SCHEMA_VERSION;
  readonly mode: DiscoveryMode;
  readonly asOf: string;
  readonly appliedWeights: Readonly<Record<RankingFactorKey, number>>;
  readonly items: readonly RankedCampaignItem[];
  readonly pageInfo: DiscoveryPageInfo;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function validatePreferences(
  rawPreferences: unknown,
): Required<Pick<DiscoveryUserPreferences, "mode" | "verifiedOnly">> & {
  preferredCategories: ReadonlySet<string>;
  preferredRegions: ReadonlySet<string>;
  appliedWeights: Record<RankingFactorKey, number>;
} {
  if (rawPreferences === undefined || rawPreferences === null) {
    return {
      mode: "recommended",
      verifiedOnly: false,
      preferredCategories: new Set(),
      preferredRegions: new Set(),
      appliedWeights: { ...DEFAULT_WEIGHTS.recommended },
    };
  }

  if (typeof rawPreferences !== "object" || Array.isArray(rawPreferences)) {
    throw new CampaignDiscoveryError(
      "UNSUPPORTED_PREFERENCE",
      "Preferences must be a plain object.",
    );
  }

  const record = rawPreferences as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (PROTECTED_USER_ATTRIBUTES.has(key)) {
      throw new CampaignDiscoveryError(
        "PROTECTED_ATTRIBUTE_FORBIDDEN",
        `Protected user attribute "${key}" cannot be used for campaign ranking.`,
      );
    }
    if (!SUPPORTED_PREFERENCE_KEYS.has(key)) {
      throw new CampaignDiscoveryError(
        "UNSUPPORTED_PREFERENCE",
        `Unsupported ranking preference "${key}".`,
      );
    }
  }

  const mode = (record.mode ?? "recommended") as string;
  if (mode !== "recommended" && mode !== "trending") {
    throw new CampaignDiscoveryError(
      "UNSUPPORTED_PREFERENCE",
      `Unsupported discovery mode "${String(mode)}". Expected "recommended" or "trending".`,
    );
  }

  const verifiedOnly = record.verifiedOnly ?? false;
  if (typeof verifiedOnly !== "boolean") {
    throw new CampaignDiscoveryError(
      "UNSUPPORTED_PREFERENCE",
      "Preference \"verifiedOnly\" must be a boolean.",
    );
  }

  const preferredCategories = new Set<string>();
  if (record.preferredCategories !== undefined) {
    if (!Array.isArray(record.preferredCategories)) {
      throw new CampaignDiscoveryError(
        "UNSUPPORTED_PREFERENCE",
        "Preference \"preferredCategories\" must be an array of strings.",
      );
    }
    for (const cat of record.preferredCategories) {
      if (typeof cat !== "string" || cat.trim().length === 0) {
        throw new CampaignDiscoveryError(
          "UNSUPPORTED_PREFERENCE",
          "Each preferred category must be a non-empty string.",
        );
      }
      preferredCategories.add(cat.trim().toLowerCase());
    }
  }

  const preferredRegions = new Set<string>();
  if (record.preferredRegions !== undefined) {
    if (!Array.isArray(record.preferredRegions)) {
      throw new CampaignDiscoveryError(
        "UNSUPPORTED_PREFERENCE",
        "Preference \"preferredRegions\" must be an array of strings.",
      );
    }
    for (const reg of record.preferredRegions) {
      if (typeof reg !== "string" || reg.trim().length === 0) {
        throw new CampaignDiscoveryError(
          "UNSUPPORTED_PREFERENCE",
          "Each preferred region must be a non-empty string.",
        );
      }
      preferredRegions.add(reg.trim().toLowerCase());
    }
  }

  const baseWeights: Record<RankingFactorKey, number> = {
    ...DEFAULT_WEIGHTS[mode],
  };

  if (record.weights !== undefined) {
    if (
      typeof record.weights !== "object" ||
      record.weights === null ||
      Array.isArray(record.weights)
    ) {
      throw new CampaignDiscoveryError(
        "UNSUPPORTED_PREFERENCE",
        "Preference \"weights\" must be a plain object.",
      );
    }

    const weightRecord = record.weights as Record<string, unknown>;
    for (const [k, v] of Object.entries(weightRecord)) {
      if (PROTECTED_USER_ATTRIBUTES.has(k)) {
        throw new CampaignDiscoveryError(
          "PROTECTED_ATTRIBUTE_FORBIDDEN",
          `Protected user attribute "${k}" cannot be used as a ranking weight.`,
        );
      }
      if (!SUPPORTED_FACTOR_KEYS.has(k as RankingFactorKey)) {
        throw new CampaignDiscoveryError(
          "UNSUPPORTED_PREFERENCE",
          `Unsupported ranking weight factor "${k}".`,
        );
      }
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
        throw new CampaignDiscoveryError(
          "UNSUPPORTED_PREFERENCE",
          `Weight for "${k}" must be a finite number in [0, 1].`,
        );
      }
      baseWeights[k as RankingFactorKey] = v;
    }
  }

  const totalWeight = Object.values(baseWeights).reduce((acc, w) => acc + w, 0);
  if (totalWeight <= 0) {
    throw new CampaignDiscoveryError(
      "UNSUPPORTED_PREFERENCE",
      "At least one ranking weight must be greater than zero.",
    );
  }

  const normalizedWeights = {} as Record<RankingFactorKey, number>;
  for (const key of SUPPORTED_FACTOR_KEYS) {
    normalizedWeights[key] = round6(baseWeights[key] / totalWeight);
  }

  return {
    mode,
    verifiedOnly,
    preferredCategories,
    preferredRegions,
    appliedWeights: normalizedWeights,
  };
}

function validatePagination(pagination?: DiscoveryPaginationOptions): {
  page: number;
  pageSize: number;
} {
  const page = pagination?.page ?? 1;
  const pageSize = pagination?.pageSize ?? 20;

  if (!Number.isInteger(page) || page < 1) {
    throw new CampaignDiscoveryError(
      "INVALID_PAGINATION",
      `Page must be a positive integer, received ${String(page)}.`,
    );
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new CampaignDiscoveryError(
      "INVALID_PAGINATION",
      `pageSize must be an integer in [1, 100], received ${String(pageSize)}.`,
    );
  }
  return { page, pageSize };
}

function computeRecencySignal(createdAtIso: string, asOfMs: number): number {
  const createdMs = Date.parse(createdAtIso);
  if (Number.isNaN(createdMs)) {
    throw new CampaignDiscoveryError(
      "INVALID_CAMPAIGN",
      `Invalid createdAt timestamp "${createdAtIso}".`,
    );
  }
  const ageDays = Math.max(0, (asOfMs - createdMs) / 86_400_000);
  // Smooth 90-day decay window in [0, 1]
  return round6(clamp01(1 - ageDays / 90));
}

function summarizeFactor(
  factor: RankingFactorKey,
  rawSignal: number,
  mode: DiscoveryMode,
): string {
  switch (factor) {
    case "categoryMatch":
      return rawSignal > 0
        ? "Matches selected campaign category preference"
        : "No category preference match";
    case "regionMatch":
      return rawSignal > 0
        ? "Matches selected geographic region preference"
        : "No region preference match";
    case "verifiedEvidence":
      return rawSignal > 0
        ? "Campaign has verified impact evidence"
        : "Campaign evidence is not yet verified";
    case "fundingMomentum":
      return mode === "trending"
        ? `Trending funding velocity signal (${round6(rawSignal * 100)}%)`
        : `Recent funding momentum (${round6(rawSignal * 100)}%)`;
    case "completionProximity":
      return `Funding progress (${round6(rawSignal * 100)}% of goal)`;
    case "ecologicalImpact":
      return `Ecological impact score (${round6(rawSignal * 100)}%)`;
    case "recencyBoost":
      return `Campaign recency score (${round6(rawSignal * 100)}%)`;
  }
}

/**
 * Deterministically ranks campaigns with stable reason codes, score contribution
 * summaries, strict protected-attribute exclusion, and consistent pagination.
 */
export function rankCampaigns(
  campaigns: readonly DiscoveryCampaign[],
  options: RankCampaignsOptions = {},
): RankedCampaignsResult {
  const prefs = validatePreferences(options.preferences);
  const { page, pageSize } = validatePagination(options.pagination);
  const asOf = options.asOf ?? "2026-01-01T00:00:00.000Z";
  const asOfMs = Date.parse(asOf);
  if (Number.isNaN(asOfMs)) {
    throw new CampaignDiscoveryError(
      "UNSUPPORTED_PREFERENCE",
      `Invalid asOf timestamp "${asOf}".`,
    );
  }

  const eligible = prefs.verifiedOnly
    ? campaigns.filter((c) => c.verifiedEvidence)
    : [...campaigns];

  const scored = eligible.map((campaign) => {
    if (!campaign.campaignId || campaign.campaignId.trim().length === 0) {
      throw new CampaignDiscoveryError(
        "INVALID_CAMPAIGN",
        "Campaign must have a non-empty campaignId.",
      );
    }

    const signals: Record<RankingFactorKey, number> = {
      categoryMatch: prefs.preferredCategories.has(
        campaign.category.trim().toLowerCase(),
      )
        ? 1
        : 0,
      regionMatch: prefs.preferredRegions.has(
        campaign.region.trim().toLowerCase(),
      )
        ? 1
        : 0,
      verifiedEvidence: campaign.verifiedEvidence ? 1 : 0,
      fundingMomentum: round6(clamp01(campaign.fundingVelocityScore)),
      completionProximity: round6(clamp01(campaign.completionRatio)),
      ecologicalImpact: round6(clamp01(campaign.ecologicalImpactScore)),
      recencyBoost: computeRecencySignal(campaign.createdAt, asOfMs),
    };

    const contributions: RankingContribution[] = [];
    let totalScore = 0;

    for (const factor of SUPPORTED_FACTOR_KEYS) {
      const weight = prefs.appliedWeights[factor];
      const rawSignal = signals[factor];
      const contribution = round6(rawSignal * weight);
      totalScore = round6(totalScore + contribution);

      const reasonCode: RankingReasonCode =
        factor === "fundingMomentum" && prefs.mode === "trending"
          ? "TRENDING_VELOCITY"
          : FACTOR_REASON_CODES[factor];

      contributions.push({
        factor,
        reasonCode,
        rawSignal,
        weight,
        contribution,
        summary: summarizeFactor(factor, rawSignal, prefs.mode),
      });
    }

    // Sort contributions descending by contribution, then by reasonCode for determinism
    contributions.sort((a, b) => {
      if (b.contribution !== a.contribution) {
        return b.contribution - a.contribution;
      }
      return a.reasonCode.localeCompare(b.reasonCode);
    });

    const reasonCodes = contributions
      .filter((c) => c.contribution > 0)
      .map((c) => c.reasonCode);

    return {
      campaign,
      totalScore,
      reasonCodes,
      contributions,
    };
  });

  // Total-order deterministic sort: totalScore DESC, createdAt DESC, campaignId ASC
  scored.sort((a, b) => {
    if (b.totalScore !== a.totalScore) {
      return b.totalScore - a.totalScore;
    }
    const timeDiff =
      Date.parse(b.campaign.createdAt) - Date.parse(a.campaign.createdAt);
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.campaign.campaignId.localeCompare(b.campaign.campaignId);
  });

  const totalItems = scored.length;
  const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / pageSize);
  const startIndex = (page - 1) * pageSize;
  const pageSlice = scored.slice(startIndex, startIndex + pageSize);

  const items: RankedCampaignItem[] = pageSlice.map((entry, idx) => ({
    rank: startIndex + idx + 1,
    campaignId: entry.campaign.campaignId,
    title: entry.campaign.title,
    totalScore: entry.totalScore,
    reasonCodes: entry.reasonCodes,
    contributions: entry.contributions,
  }));

  return {
    schemaVersion: DISCOVERY_RANKING_SCHEMA_VERSION,
    mode: prefs.mode,
    asOf,
    appliedWeights: prefs.appliedWeights,
    items,
    pageInfo: {
      page,
      pageSize,
      totalItems,
      totalPages,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1 && totalPages > 0,
    },
  };
}
