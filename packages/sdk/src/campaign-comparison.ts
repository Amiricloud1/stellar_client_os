/**
 * Campaign comparison with evidence and methodology alignment (issue #368).
 *
 * Ensures side-by-side comparisons annotate every metric with unit, reporting
 * period, methodology version, and verification state, and suppress misleading
 * comparisons when units, methodologies, reporting periods, or dispute states
 * are incompatible.
 */

export const CAMPAIGN_COMPARISON_SCHEMA_VERSION = "1.0.0" as const;

export type CampaignComparisonErrorCode =
  | "INVALID_INPUT"
  | "INVALID_CONVERSION_RATE";

export class CampaignComparisonError extends Error {
  public readonly code: CampaignComparisonErrorCode;

  constructor(code: CampaignComparisonErrorCode, message: string) {
    super(message);
    this.name = "CampaignComparisonError";
    this.code = code;
  }
}

export function isCampaignComparisonError(
  err: unknown,
): err is CampaignComparisonError {
  return err instanceof CampaignComparisonError;
}

export type MetricCategory = "financial" | "ecological";

export type VerificationState =
  | "verified"
  | "pending"
  | "unverified"
  | "disputed";

export type ComparisonSuppressionReason =
  | "MISSING_VALUE"
  | "UNIT_MISMATCH"
  | "METHODOLOGY_MISMATCH"
  | "REPORTING_PERIOD_MISMATCH"
  | "DISPUTED_DATA";

export interface ReportingPeriod {
  readonly start: string;
  readonly end: string;
}

export interface CampaignMetricObservation {
  readonly metricKey: string;
  readonly category: MetricCategory;
  readonly value: number | null;
  readonly unit: string;
  readonly reportingPeriod: ReportingPeriod;
  readonly methodologyId: string;
  readonly methodologyVersion: string;
  readonly verificationState: VerificationState;
  readonly evidenceRef?: string;
  readonly disputeReason?: string;
}

export interface ComparableCampaignInput {
  readonly campaignId: string;
  readonly title: string;
  readonly metrics: readonly CampaignMetricObservation[];
}

export interface CurrencyConversionRate {
  readonly from: string;
  readonly to: string;
  readonly rate: number;
  readonly asOf: string;
  readonly source: string;
}

export interface CompareCampaignsOptions {
  /** Target currency unit for financial metrics (e.g. "USD"). */
  readonly targetCurrency?: string;
  /** Explicit FX rates for converting financial metrics to targetCurrency. */
  readonly fxRates?: readonly CurrencyConversionRate[];
  /** Allow comparing metrics with different methodology versions (default false). */
  readonly allowMethodologyVersionMismatch?: boolean;
  /** Allow comparing metrics with different reporting periods (default false). */
  readonly allowReportingPeriodMismatch?: boolean;
}

export interface AppliedConversionMetadata {
  readonly fromUnit: string;
  readonly toUnit: string;
  readonly rate: number;
  readonly asOf: string;
  readonly source: string;
}

export interface ComparedMetricCell {
  readonly campaignId: string;
  readonly missing: boolean;
  readonly rawValue: number | null;
  readonly normalizedValue: number | null;
  readonly unit: string | null;
  readonly normalizedUnit: string | null;
  readonly reportingPeriod: ReportingPeriod | null;
  readonly methodologyId: string | null;
  readonly methodologyVersion: string | null;
  readonly verificationState: VerificationState | null;
  readonly evidenceRef?: string;
  readonly disputeReason?: string;
  readonly conversionApplied?: AppliedConversionMetadata;
}

export interface ComparableMetricSummary {
  readonly unit: string;
  readonly min: number;
  readonly max: number;
  readonly spread: number;
  readonly leaderCampaignId: string;
}

export interface ComparedMetricRow {
  readonly metricKey: string;
  readonly category: MetricCategory;
  readonly comparable: boolean;
  readonly suppressionReasons: readonly ComparisonSuppressionReason[];
  readonly cells: readonly ComparedMetricCell[];
  /** Null whenever comparable === false to prevent misleading side-by-side summaries. */
  readonly summary: ComparableMetricSummary | null;
}

export interface CampaignComparisonReport {
  readonly schemaVersion: typeof CAMPAIGN_COMPARISON_SCHEMA_VERSION;
  readonly campaignIds: readonly string[];
  readonly targetCurrency?: string;
  readonly rows: readonly ComparedMetricRow[];
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function buildRateMap(
  fxRates?: readonly CurrencyConversionRate[],
): Map<string, CurrencyConversionRate> {
  const map = new Map<string, CurrencyConversionRate>();
  for (const r of fxRates ?? []) {
    if (!Number.isFinite(r.rate) || r.rate <= 0) {
      throw new CampaignComparisonError(
        "INVALID_CONVERSION_RATE",
        `FX rate from ${r.from} to ${r.to} must be a positive finite number.`,
      );
    }
    const key = `${r.from.trim().toUpperCase()}->${r.to.trim().toUpperCase()}`;
    map.set(key, r);
  }
  return map;
}

/**
 * Compares campaigns side-by-side with full metric provenance annotations and
 * strict suppression of incompatible or disputed comparisons.
 */
export function compareCampaigns(
  campaigns: readonly ComparableCampaignInput[],
  options: CompareCampaignsOptions = {},
): CampaignComparisonReport {
  if (campaigns.length < 2) {
    throw new CampaignComparisonError(
      "INVALID_INPUT",
      "At least two campaigns are required for comparison.",
    );
  }

  const targetCurrency = options.targetCurrency?.trim().toUpperCase();
  const rateMap = buildRateMap(options.fxRates);
  const allowMethodologyMismatch =
    options.allowMethodologyVersionMismatch ?? false;
  const allowPeriodMismatch = options.allowReportingPeriodMismatch ?? false;

  // Collect all unique metric keys in deterministic alphabetical order
  const metricCategories = new Map<string, MetricCategory>();
  const campaignMetricMaps = campaigns.map((campaign) => {
    const map = new Map<string, CampaignMetricObservation>();
    for (const metric of campaign.metrics) {
      map.set(metric.metricKey, metric);
      if (!metricCategories.has(metric.metricKey)) {
        metricCategories.set(metric.metricKey, metric.category);
      }
    }
    return map;
  });

  const sortedMetricKeys = [...metricCategories.keys()].sort((a, b) =>
    a.localeCompare(b),
  );

  const rows: ComparedMetricRow[] = sortedMetricKeys.map((metricKey) => {
    const category = metricCategories.get(metricKey)!;
    const suppressionSet = new Set<ComparisonSuppressionReason>();

    const cells: ComparedMetricCell[] = campaigns.map((campaign, idx) => {
      const obs = campaignMetricMaps[idx].get(metricKey);
      if (!obs || obs.value === null || !Number.isFinite(obs.value)) {
        suppressionSet.add("MISSING_VALUE");
        return {
          campaignId: campaign.campaignId,
          missing: true,
          rawValue: null,
          normalizedValue: null,
          unit: obs?.unit ?? null,
          normalizedUnit: null,
          reportingPeriod: obs?.reportingPeriod ?? null,
          methodologyId: obs?.methodologyId ?? null,
          methodologyVersion: obs?.methodologyVersion ?? null,
          verificationState: obs?.verificationState ?? null,
          ...(obs?.evidenceRef ? { evidenceRef: obs.evidenceRef } : {}),
          ...(obs?.disputeReason ? { disputeReason: obs.disputeReason } : {}),
        };
      }

      if (obs.verificationState === "disputed") {
        suppressionSet.add("DISPUTED_DATA");
      }

      let normalizedValue = round6(obs.value);
      let normalizedUnit = obs.unit.trim();
      let conversionApplied: AppliedConversionMetadata | undefined;

      if (category === "financial" && targetCurrency) {
        const sourceUnit = obs.unit.trim().toUpperCase();
        if (sourceUnit === targetCurrency) {
          normalizedUnit = targetCurrency;
        } else {
          const rate = rateMap.get(`${sourceUnit}->${targetCurrency}`);
          if (rate) {
            normalizedValue = round6(obs.value * rate.rate);
            normalizedUnit = targetCurrency;
            conversionApplied = {
              fromUnit: sourceUnit,
              toUnit: targetCurrency,
              rate: rate.rate,
              asOf: rate.asOf,
              source: rate.source,
            };
          } else {
            normalizedUnit = sourceUnit;
          }
        }
      }

      return {
        campaignId: campaign.campaignId,
        missing: false,
        rawValue: obs.value,
        normalizedValue,
        unit: obs.unit,
        normalizedUnit,
        reportingPeriod: obs.reportingPeriod,
        methodologyId: obs.methodologyId,
        methodologyVersion: obs.methodologyVersion,
        verificationState: obs.verificationState,
        ...(obs.evidenceRef ? { evidenceRef: obs.evidenceRef } : {}),
        ...(obs.disputeReason ? { disputeReason: obs.disputeReason } : {}),
        ...(conversionApplied ? { conversionApplied } : {}),
      };
    });

    const presentCells = cells.filter((c) => !c.missing);
    if (presentCells.length >= 2) {
      const uniqueUnits = new Set(presentCells.map((c) => c.normalizedUnit));
      if (uniqueUnits.size > 1) {
        suppressionSet.add("UNIT_MISMATCH");
      }

      if (!allowMethodologyMismatch) {
        const uniqueMethodologies = new Set(
          presentCells.map((c) => `${c.methodologyId}@${c.methodologyVersion}`),
        );
        if (uniqueMethodologies.size > 1) {
          suppressionSet.add("METHODOLOGY_MISMATCH");
        }
      }

      if (!allowPeriodMismatch) {
        const uniquePeriods = new Set(
          presentCells.map(
            (c) => `${c.reportingPeriod?.start}..${c.reportingPeriod?.end}`,
          ),
        );
        if (uniquePeriods.size > 1) {
          suppressionSet.add("REPORTING_PERIOD_MISMATCH");
        }
      }
    }

    const suppressionReasons = [...suppressionSet].sort((a, b) =>
      a.localeCompare(b),
    );
    const comparable = suppressionReasons.length === 0;

    let summary: ComparableMetricSummary | null = null;
    if (comparable && presentCells.length >= 2) {
      let min = Infinity;
      let max = -Infinity;
      let leaderCampaignId = presentCells[0].campaignId;

      for (const cell of presentCells) {
        const val = cell.normalizedValue!;
        if (val < min) min = val;
        if (
          val > max ||
          (val === max && cell.campaignId.localeCompare(leaderCampaignId) < 0)
        ) {
          max = val;
          leaderCampaignId = cell.campaignId;
        }
      }

      summary = {
        unit: presentCells[0].normalizedUnit!,
        min: round6(min),
        max: round6(max),
        spread: round6(max - min),
        leaderCampaignId,
      };
    }

    return {
      metricKey,
      category,
      comparable,
      suppressionReasons,
      cells,
      summary,
    };
  });

  return {
    schemaVersion: CAMPAIGN_COMPARISON_SCHEMA_VERSION,
    campaignIds: campaigns.map((c) => c.campaignId),
    ...(targetCurrency ? { targetCurrency } : {}),
    rows,
  };
}
