import { z } from "zod";

/**
 * Privacy-preserving aggregate analytics (issue #387).
 *
 * Dashboards, leaderboards and public reports can leak individual donor or
 * planter activity when a cohort is tiny. This module is the single release
 * boundary for aggregate analytics: callers hand it raw per-segment counts and
 * receive a release-ready aggregate that has already applied the configured
 * minimum cohort threshold.
 *
 * Two configurable release modes are supported:
 *
 * - `suppress`: segments below the minimum cohort size are removed and at
 *   least one additional segment is removed (complementary suppression) so a
 *   single suppressed segment cannot be recovered from the total or from a
 *   difference against released siblings. The total is suppressed whenever any
 *   segment is suppressed.
 * - `coarsen`: every count is placed in a fixed-width band of at least the
 *   minimum cohort size. Values for small cohorts are withheld while the band
 *   still communicates that activity occurred. Exact counts are never returned.
 *
 * Repeated-filter and differencing protection
 * -------------------------------------------
 * A stateless threshold check alone is not sufficient: releasing cohort A, then
 * releasing a slightly different cohort B, can reveal `A \ B` even when both A
 * and B are above the threshold. The stateful
 * {@link PrivacyPreservingAggregator} records every released cohort's opaque
 * member set and suppresses any later cohort whose difference, superset
 * remainder, or overlap with a previous release is smaller than the threshold.
 * An identical repeat of an already-released cohort is still allowed because it
 * reveals nothing new.
 *
 * Member labels are only used for these comparisons and are never included in
 * the returned result.
 */

export type CohortSuppressionMode = "suppress" | "coarsen";

export const DEFAULT_MIN_COHORT_SIZE = 5;
export const MIN_ALLOWED_COHORT_SIZE = 2;
export const DEFAULT_COHORT_SUPPRESSION_MODE: CohortSuppressionMode = "suppress";

export const ANALYTICS_PRIVACY_ENV = {
  minCohortSize: "ANALYTICS_PRIVACY_MIN_COHORT_SIZE",
  mode: "ANALYTICS_PRIVACY_MODE",
  coarsenBucketSize: "ANALYTICS_PRIVACY_COARSEN_BUCKET_SIZE",
} as const;

export interface AnalyticsPrivacyConfig {
  /** Minimum number of subjects in any released cohort. Must be >= 2. */
  minCohortSize: number;
  /** `suppress` removes small cohorts; `coarsen` returns a coarse band. */
  mode: CohortSuppressionMode;
  /** Width of each released band in `coarsen` mode. Defaults to minCohortSize. */
  coarsenBucketSize: number;
}

export interface AnalyticsPrivacyConfigInput {
  minCohortSize?: number;
  mode?: CohortSuppressionMode;
  coarsenBucketSize?: number;
}

/** Public JSON schema for the configurable threshold and release mode. */
export const analyticsPrivacyConfigSchema = z
  .object({
    minCohortSize: z
      .number()
      .int()
      .min(MIN_ALLOWED_COHORT_SIZE)
      .default(DEFAULT_MIN_COHORT_SIZE),
    mode: z.enum(["suppress", "coarsen"]).default(DEFAULT_COHORT_SUPPRESSION_MODE),
    coarsenBucketSize: z.number().int().min(MIN_ALLOWED_COHORT_SIZE).optional(),
  })
  .strict();

/**
 * Validate and normalize a privacy configuration.
 *
 * Throws when the threshold is below 2 (which cannot protect any cohort) or
 * when a coarsening band is narrower than the minimum cohort size.
 */
export function normalizePrivacyConfig(
  input: AnalyticsPrivacyConfigInput = {},
): AnalyticsPrivacyConfig {
  const minCohortSize = input.minCohortSize ?? DEFAULT_MIN_COHORT_SIZE;
  if (
    !Number.isInteger(minCohortSize) ||
    minCohortSize < MIN_ALLOWED_COHORT_SIZE
  ) {
    throw new Error(
      `minCohortSize must be an integer >= ${MIN_ALLOWED_COHORT_SIZE}`,
    );
  }

  const mode = input.mode ?? DEFAULT_COHORT_SUPPRESSION_MODE;
  if (mode !== "suppress" && mode !== "coarsen") {
    throw new Error('mode must be either "suppress" or "coarsen"');
  }

  const coarsenBucketSize = input.coarsenBucketSize ?? minCohortSize;
  if (
    !Number.isInteger(coarsenBucketSize) ||
    coarsenBucketSize < minCohortSize
  ) {
    throw new Error(
      "coarsenBucketSize must be an integer greater than or equal to minCohortSize",
    );
  }

  return { minCohortSize, mode, coarsenBucketSize };
}

/**
 * Read the release configuration from environment variables.
 *
 * Missing variables fall back to the defaults; malformed values fail closed by
 * throwing so a typo cannot silently disable the threshold.
 */
export function getAnalyticsPrivacyConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): AnalyticsPrivacyConfig {
  const rawMin = env[ANALYTICS_PRIVACY_ENV.minCohortSize];
  const rawMode = env[ANALYTICS_PRIVACY_ENV.mode];
  const rawBucket = env[ANALYTICS_PRIVACY_ENV.coarsenBucketSize];

  const parseInteger = (raw: string | undefined, name: string): number | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    if (!/^\d+$/.test(raw.trim())) {
      throw new Error(`${name} must be an integer`);
    }
    return Number(raw.trim());
  };

  const minCohortSize = parseInteger(
    rawMin,
    ANALYTICS_PRIVACY_ENV.minCohortSize,
  );
  const coarsenBucketSize = parseInteger(
    rawBucket,
    ANALYTICS_PRIVACY_ENV.coarsenBucketSize,
  );

  let mode: CohortSuppressionMode | undefined;
  if (rawMode !== undefined && rawMode.trim() !== "") {
    const normalized = rawMode.trim().toLowerCase();
    if (normalized !== "suppress" && normalized !== "coarsen") {
      throw new Error(
        `${ANALYTICS_PRIVACY_ENV.mode} must be either "suppress" or "coarsen"`,
      );
    }
    mode = normalized;
  }

  return normalizePrivacyConfig({
    ...(minCohortSize !== undefined ? { minCohortSize } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(coarsenBucketSize !== undefined ? { coarsenBucketSize } : {}),
  });
}

/** One raw cohort segment supplied by a caller before privacy release. */
export interface CohortSegment<T = Record<string, unknown>> {
  /** Stable, non-PII segment label (e.g. a region key). */
  key: string;
  /** Number of subjects in the cohort. Must be a non-negative integer. */
  count: number;
  /** Metric values derived from the cohort. Withheld when suppressed. */
  values: T;
  /**
   * Optional opaque member labels used only for differencing/repeat-filter
   * checks. Never returned. When provided, it must contain exactly `count`
   * unique labels.
   */
  members?: readonly string[];
}

export type SegmentReleaseStatus = "released" | "suppressed" | "coarsened";

export type SuppressionReason =
  | "released"
  | "coarsened"
  | "below_min_cohort"
  | "complementary_suppression"
  | "reconstruction_risk";

export interface ReleasedSegment<T = Record<string, unknown>> {
  key: string;
  status: SegmentReleaseStatus;
  reason: SuppressionReason;
  /** Exact count for released cohorts; lower band bound for coarsened; null when suppressed. */
  count: number | null;
  /** Null when suppressed or when a small cohort was coarsened. */
  values: T | null;
  coarsened: boolean;
  /** Human-readable band, e.g. `5-9`, present only in coarsen mode. */
  band?: string;
}

export interface PrivacyAggregateTotal {
  count: number | null;
  suppressed: boolean;
  coarsened: boolean;
  band?: string;
  reason: SuppressionReason;
}

export interface PrivacyAggregateResult<T = Record<string, unknown>> {
  segments: ReleasedSegment<T>[];
  total: PrivacyAggregateTotal;
  config: AnalyticsPrivacyConfig;
  suppressedSegmentCount: number;
  releasedSegmentCount: number;
  coarsenedSegmentCount: number;
}

/** A previously released cohort, retained for adaptive-query checks. */
export interface ReleasedCohort {
  members: readonly string[];
  count: number;
}

interface WorkingSegment<T> {
  original: CohortSegment<T>;
  status: SegmentReleaseStatus;
  reason: SuppressionReason;
  count: number | null;
  values: T | null;
  coarsened: boolean;
  band?: string;
}

function validateSegments<T>(segments: readonly CohortSegment<T>[]): void {
  const keys = new Set<string>();
  for (const segment of segments) {
    if (typeof segment.key !== "string" || segment.key.trim().length === 0) {
      throw new Error("Every cohort segment requires a non-empty key");
    }
    if (keys.has(segment.key)) {
      throw new Error(`Duplicate cohort segment key: ${segment.key}`);
    }
    keys.add(segment.key);

    if (
      !Number.isInteger(segment.count) ||
      segment.count < 0
    ) {
      throw new Error(
        `Cohort count for "${segment.key}" must be a non-negative integer`,
      );
    }

    if (segment.members !== undefined) {
      const unique = new Set(segment.members);
      if (unique.size !== segment.members.length) {
        throw new Error(
          `Cohort members for "${segment.key}" must be unique`,
        );
      }
      if (unique.size !== segment.count) {
        throw new Error(
          `Cohort members for "${segment.key}" must match its count`,
        );
      }
    }
  }
}

function coarsenCount(
  count: number,
  bucketSize: number,
): { lower: number; band: string } {
  if (count === 0) {
    return { lower: 0, band: "0" };
  }
  const lower =
    count < bucketSize ? 1 : Math.floor(count / bucketSize) * bucketSize;
  const upper = lower === 1 ? bucketSize - 1 : lower + bucketSize - 1;
  return { lower, band: `${lower}-${upper}` };
}

function hasReconstructionRisk<T>(
  segment: WorkingSegment<T>,
  history: readonly ReleasedCohort[],
  minCohortSize: number,
): boolean {
  const members = segment.original.members;
  if (!members || members.length === 0) return false;
  const candidate = new Set(members);

  for (const previous of history) {
    const prior = new Set(previous.members);

    // An identical repeat reveals nothing new and is allowed.
    if (
      candidate.size === prior.size &&
      [...candidate].every((member) => prior.has(member))
    ) {
      continue;
    }

    let intersection = 0;
    for (const member of candidate) {
      if (prior.has(member)) intersection += 1;
    }
    const onlyInCandidate = candidate.size - intersection;
    const onlyInPrevious = prior.size - intersection;

    // Either side of the symmetric difference, or the overlap itself, can be
    // isolated through inclusion-exclusion when it is smaller than the
    // threshold. Suppress conservatively so no combination of releases can
    // reconstruct a small cohort.
    if (
      (onlyInCandidate > 0 && onlyInCandidate < minCohortSize) ||
      (onlyInPrevious > 0 && onlyInPrevious < minCohortSize) ||
      (intersection > 0 && intersection < minCohortSize)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Apply the configured minimum cohort policy to a set of segments.
 *
 * This function is pure and deterministic. Pass previously released cohorts as
 * `releasedHistory` to add repeated-filter/differencing protection, or use
 * {@link PrivacyPreservingAggregator} to track history automatically.
 */
export function applyCohortPrivacy<T = Record<string, unknown>>(
  segments: readonly CohortSegment<T>[],
  configInput: AnalyticsPrivacyConfigInput = {},
  releasedHistory: readonly ReleasedCohort[] = [],
): PrivacyAggregateResult<T> {
  const config = normalizePrivacyConfig(configInput);
  validateSegments(segments);

  const totalCount = segments.reduce((sum, segment) => sum + segment.count, 0);

  if (config.mode === "coarsen") {
    const working: WorkingSegment<T>[] = segments.map((segment) => {
      const { lower, band } = coarsenCount(segment.count, config.coarsenBucketSize);
      const isSmall = segment.count > 0 && segment.count < config.minCohortSize;
      return {
        original: segment,
        status: "coarsened",
        reason: "coarsened",
        count: lower,
        values: isSmall ? null : segment.values,
        coarsened: true,
        band,
      };
    });

    const totalBand = coarsenCount(totalCount, config.coarsenBucketSize);
    return {
      segments: working.map((segment) => ({
        key: segment.original.key,
        status: segment.status,
        reason: segment.reason,
        count: segment.count,
        values: segment.values,
        coarsened: true,
        band: segment.band,
      })),
      total: {
        count: totalBand.lower,
        suppressed: false,
        coarsened: true,
        band: totalBand.band,
        reason: "coarsened",
      },
      config,
      suppressedSegmentCount: 0,
      releasedSegmentCount: 0,
      coarsenedSegmentCount: working.length,
    };
  }

  const working: WorkingSegment<T>[] = segments.map((segment) => {
    const belowThreshold =
      segment.count > 0 && segment.count < config.minCohortSize;
    return {
      original: segment,
      status: belowThreshold ? "suppressed" : "released",
      reason: belowThreshold ? "below_min_cohort" : "released",
      count: belowThreshold ? null : segment.count,
      values: belowThreshold ? null : segment.values,
      coarsened: false,
    };
  });

  // Repeated-filter / differencing checks against previously released cohorts.
  for (const segment of working) {
    if (segment.status !== "released") continue;
    if (hasReconstructionRisk(segment, releasedHistory, config.minCohortSize)) {
      segment.status = "suppressed";
      segment.reason = "reconstruction_risk";
      segment.count = null;
      segment.values = null;
    }
  }

  // Complementary suppression: whenever at least one segment is suppressed,
  // ensure at least two segments are suppressed so a single suppressed value
  // cannot be derived by subtracting released siblings from the total. If only
  // one segment exists, there is nothing to complement and the total stays
  // suppressed below.
  let suppressedCount = working.filter(
    (segment) => segment.status === "suppressed",
  ).length;
  while (suppressedCount === 1 && working.length > 1) {
    const released = working
      .filter((segment) => segment.status === "released")
      .sort((a, b) => (a.count ?? 0) - (b.count ?? 0));
    if (released.length === 0) break;
    const victim = released[0];
    victim.status = "suppressed";
    victim.reason = "complementary_suppression";
    victim.count = null;
    victim.values = null;
    suppressedCount += 1;
  }

  suppressedCount = working.filter(
    (segment) => segment.status === "suppressed",
  ).length;
  const releasedCount = working.filter(
    (segment) => segment.status === "released",
  ).length;

  let total: PrivacyAggregateTotal;
  if (totalCount === 0) {
    total = {
      count: 0,
      suppressed: false,
      coarsened: false,
      reason: "released",
    };
  } else if (suppressedCount > 0) {
    total = {
      count: null,
      suppressed: true,
      coarsened: false,
      reason: "complementary_suppression",
    };
  } else if (totalCount < config.minCohortSize) {
    total = {
      count: null,
      suppressed: true,
      coarsened: false,
      reason: "below_min_cohort",
    };
  } else {
    total = {
      count: totalCount,
      suppressed: false,
      coarsened: false,
      reason: "released",
    };
  }

  return {
    segments: working.map((segment) => ({
      key: segment.original.key,
      status: segment.status,
      reason: segment.reason,
      count: segment.count,
      values: segment.values,
      coarsened: false,
    })),
    total,
    config,
    suppressedSegmentCount: suppressedCount,
    releasedSegmentCount: releasedCount,
    coarsenedSegmentCount: 0,
  };
}

/**
 * Stateful release boundary that remembers which cohorts were released and
 * blocks adaptive combinations that would isolate a small cohort.
 */
export class PrivacyPreservingAggregator<T = Record<string, unknown>> {
  private readonly config: AnalyticsPrivacyConfig;
  private readonly released: ReleasedCohort[] = [];

  constructor(configInput: AnalyticsPrivacyConfigInput = {}) {
    this.config = normalizePrivacyConfig(configInput);
  }

  /** Release an aggregate, updating the adaptive-query history. */
  aggregate(segments: readonly CohortSegment<T>[]): PrivacyAggregateResult<T> {
    const result = applyCohortPrivacy(segments, this.config, this.released);

    for (const released of result.segments) {
      if (released.status !== "released") continue;
      const source = segments.find((segment) => segment.key === released.key);
      if (source?.members) {
        this.released.push({
          members: [...source.members],
          count: source.count,
        });
      }
    }

    return result;
  }

  /** Number of released cohort member sets retained for adaptive checks. */
  getReleasedCohortCount(): number {
    return this.released.length;
  }

  /** Clear the adaptive-query history (e.g. between campaigns/tenants). */
  reset(): void {
    this.released.length = 0;
  }
}

/** Select the member labels of cohorts that were actually released. */
export function collectReleasedCohorts<T>(
  result: PrivacyAggregateResult<T>,
  segments: readonly CohortSegment<T>[],
): ReleasedCohort[] {
  const byKey = new Map(segments.map((segment) => [segment.key, segment]));
  const released: ReleasedCohort[] = [];
  for (const segment of result.segments) {
    if (segment.status !== "released") continue;
    const source = byKey.get(segment.key);
    if (source?.members) {
      released.push({ members: [...source.members], count: source.count });
    }
  }
  return released;
}
