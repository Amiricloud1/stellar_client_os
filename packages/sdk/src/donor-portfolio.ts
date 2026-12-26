/**
 * Donor portfolio performance reports with exact valuation timestamps (issue #369).
 *
 * Provides an auditable, reproducible portfolio view that strictly separates
 * confirmed donation principal, current token valuations (with price source,
 * valuation timestamp, and staleness tracking), historical donation-time
 * estimates, and ecological outcomes.
 */

import { createHash } from "node:crypto";

export const DONOR_PORTFOLIO_SCHEMA_VERSION = "1.0.0" as const;

export type DonorPortfolioErrorCode =
  | "INVALID_INPUT"
  | "INVALID_AMOUNT"
  | "INVALID_TIMESTAMP";

export class DonorPortfolioError extends Error {
  public readonly code: DonorPortfolioErrorCode;

  constructor(code: DonorPortfolioErrorCode, message: string) {
    super(message);
    this.name = "DonorPortfolioError";
    this.code = code;
  }
}

export function isDonorPortfolioError(
  err: unknown,
): err is DonorPortfolioError {
  return err instanceof DonorPortfolioError;
}

export interface HistoricalValuationEstimate {
  readonly quoteCurrency: string;
  /** Decimal string price per 1 whole token at donation time. */
  readonly unitPrice: string;
  readonly priceSource: string;
  readonly valuationTimestamp: string;
}

export interface ConfirmedDonationRecord {
  readonly donationId: string;
  readonly campaignId: string;
  readonly assetCode: string;
  readonly decimals: number;
  /** Exact atomic integer amount as a base-10 string (e.g. stroops for XLM). */
  readonly amountAtomic: string;
  readonly confirmedAt: string;
  readonly txHash: string;
  readonly historicalEstimate?: HistoricalValuationEstimate;
}

export interface AssetPriceFeedEntry {
  readonly assetCode: string;
  readonly quoteCurrency: string;
  /** Decimal string price per 1 whole token (e.g. "0.125000"). */
  readonly unitPrice: string;
  readonly priceSource: string;
  readonly valuationTimestamp: string;
}

export interface EcologicalOutcomeRecord {
  readonly recordId: string;
  readonly campaignId: string;
  readonly metricType: string;
  readonly value: number;
  readonly unit: string;
  readonly methodologyVersion: string;
  readonly verificationState: "verified" | "pending" | "disputed";
  readonly measurementDate: string;
}

export interface BuildPortfolioReportInput {
  readonly donorId: string;
  readonly quoteCurrency: string;
  readonly reportTimestamp: string;
  /** Maximum allowed age of a price feed in seconds before marking stale (default 3600). */
  readonly maxPriceStalenessSeconds?: number;
  readonly donations: readonly ConfirmedDonationRecord[];
  readonly priceFeeds: readonly AssetPriceFeedEntry[];
  readonly ecologicalOutcomes?: readonly EcologicalOutcomeRecord[];
}

export interface ConfirmedDonationLine {
  readonly label: "confirmed_principal";
  readonly donationId: string;
  readonly campaignId: string;
  readonly assetCode: string;
  readonly decimals: number;
  readonly principalAtomic: string;
  readonly principalFormatted: string;
  readonly confirmedAt: string;
  readonly txHash: string;
}

export interface HistoricalEstimateLine {
  readonly label: "historical_estimate";
  readonly isEstimate: true;
  readonly donationId: string;
  readonly assetCode: string;
  readonly quoteCurrency: string;
  readonly estimatedValueFormatted: string;
  readonly unitPrice: string;
  readonly priceSource: string;
  readonly valuationTimestamp: string;
}

export type ValuationStatus = "fresh" | "stale" | "missing_price_feed";

export interface AssetCurrentValuation {
  readonly label: "current_token_valuation";
  readonly assetCode: string;
  readonly decimals: number;
  readonly totalPrincipalAtomic: string;
  readonly totalPrincipalFormatted: string;
  readonly quoteCurrency: string;
  readonly status: ValuationStatus;
  readonly unitPrice: string | null;
  readonly currentValueFormatted: string | null;
  readonly priceSource: string | null;
  readonly valuationTimestamp: string | null;
  readonly stalenessSeconds: number | null;
}

export interface AggregatedEcologicalOutcome {
  readonly label: "ecological_outcome";
  readonly metricType: string;
  readonly unit: string;
  readonly methodologyVersion: string;
  readonly verificationState: "verified" | "pending" | "disputed";
  readonly totalValue: number;
  readonly recordCount: number;
}

export interface DonorPortfolioReport {
  readonly schemaVersion: typeof DONOR_PORTFOLIO_SCHEMA_VERSION;
  readonly donorId: string;
  readonly quoteCurrency: string;
  readonly reportTimestamp: string;
  readonly maxPriceStalenessSeconds: number;
  readonly confirmedDonations: readonly ConfirmedDonationLine[];
  readonly historicalEstimates: readonly HistoricalEstimateLine[];
  readonly currentValuations: readonly AssetCurrentValuation[];
  readonly ecologicalOutcomes: readonly AggregatedEcologicalOutcome[];
  readonly valuationWarnings: readonly string[];
  /** Deterministic SHA-256 hex digest for report reproducibility checks. */
  readonly canonicalDigest: string;
}

const PRICE_SCALE = 8;

function parsePositiveBigInt(value: string, fieldName: string): bigint {
  if (!/^\d+$/.test(value)) {
    throw new DonorPortfolioError(
      "INVALID_AMOUNT",
      `${fieldName} must be a non-negative integer string, received "${value}".`,
    );
  }
  return BigInt(value);
}

function parseDecimalToScaledBigInt(
  decimalStr: string,
  scale: number,
  fieldName: string,
): bigint {
  const trimmed = decimalStr.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new DonorPortfolioError(
      "INVALID_AMOUNT",
      `${fieldName} must be a non-negative decimal string, received "${decimalStr}".`,
    );
  }
  const [intPart, fracPart = ""] = trimmed.split(".");
  const paddedFrac = fracPart.slice(0, scale).padEnd(scale, "0");
  return BigInt(intPart + paddedFrac);
}

export function formatScaledBigInt(value: bigint, decimals: number): string {
  if (decimals === 0) {
    return value.toString();
  }
  const str = value.toString().padStart(decimals + 1, "0");
  const intPart = str.slice(0, str.length - decimals);
  const fracPart = str.slice(str.length - decimals);
  return `${intPart}.${fracPart}`;
}

function multiplyAtomicByUnitPrice(
  amountAtomic: bigint,
  assetDecimals: number,
  unitPriceStr: string,
  outputDecimals = 6,
): string {
  const scaledPrice = parseDecimalToScaledBigInt(
    unitPriceStr,
    PRICE_SCALE,
    "unitPrice",
  );
  const numerator =
    amountAtomic * scaledPrice * 10n ** BigInt(outputDecimals);
  const denominator = 10n ** BigInt(assetDecimals + PRICE_SCALE);
  // Half-up rounding
  const rounded = (numerator + denominator / 2n) / denominator;
  return formatScaledBigInt(rounded, outputDecimals);
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`)
    .join(",")}}`;
}

/**
 * Builds an auditable, deterministic donor portfolio performance report.
 */
export function buildDonorPortfolioReport(
  input: BuildPortfolioReportInput,
): DonorPortfolioReport {
  if (!input.donorId || input.donorId.trim().length === 0) {
    throw new DonorPortfolioError("INVALID_INPUT", "donorId is required.");
  }
  const reportMs = Date.parse(input.reportTimestamp);
  if (Number.isNaN(reportMs)) {
    throw new DonorPortfolioError(
      "INVALID_TIMESTAMP",
      `Invalid reportTimestamp "${input.reportTimestamp}".`,
    );
  }
  const maxStaleness = input.maxPriceStalenessSeconds ?? 3600;
  if (!Number.isFinite(maxStaleness) || maxStaleness < 0) {
    throw new DonorPortfolioError(
      "INVALID_INPUT",
      "maxPriceStalenessSeconds must be a non-negative finite number.",
    );
  }

  const quoteCurrency = input.quoteCurrency.trim().toUpperCase();

  // Sort donations deterministically by confirmedAt ASC, donationId ASC
  const sortedDonations = [...input.donations].sort((a, b) => {
    const tDiff = Date.parse(a.confirmedAt) - Date.parse(b.confirmedAt);
    if (tDiff !== 0) return tDiff;
    return a.donationId.localeCompare(b.donationId);
  });

  const confirmedDonations: ConfirmedDonationLine[] = [];
  const historicalEstimates: HistoricalEstimateLine[] = [];
  const totalsByAsset = new Map<
    string,
    { decimals: number; totalAtomic: bigint }
  >();

  for (const d of sortedDonations) {
    if (!Number.isInteger(d.decimals) || d.decimals < 0 || d.decimals > 18) {
      throw new DonorPortfolioError(
        "INVALID_INPUT",
        `Asset decimals for ${d.assetCode} must be an integer in [0, 18].`,
      );
    }
    const atomic = parsePositiveBigInt(d.amountAtomic, "amountAtomic");
    const assetCode = d.assetCode.trim().toUpperCase();

    confirmedDonations.push({
      label: "confirmed_principal",
      donationId: d.donationId,
      campaignId: d.campaignId,
      assetCode,
      decimals: d.decimals,
      principalAtomic: atomic.toString(),
      principalFormatted: formatScaledBigInt(atomic, d.decimals),
      confirmedAt: d.confirmedAt,
      txHash: d.txHash,
    });

    const existing = totalsByAsset.get(assetCode);
    if (existing) {
      if (existing.decimals !== d.decimals) {
        throw new DonorPortfolioError(
          "INVALID_INPUT",
          `Conflicting decimals for asset ${assetCode}: ${existing.decimals} vs ${d.decimals}.`,
        );
      }
      existing.totalAtomic += atomic;
    } else {
      totalsByAsset.set(assetCode, {
        decimals: d.decimals,
        totalAtomic: atomic,
      });
    }

    if (d.historicalEstimate) {
      const est = d.historicalEstimate;
      if (Number.isNaN(Date.parse(est.valuationTimestamp))) {
        throw new DonorPortfolioError(
          "INVALID_TIMESTAMP",
          `Invalid historical valuationTimestamp "${est.valuationTimestamp}".`,
        );
      }
      historicalEstimates.push({
        label: "historical_estimate",
        isEstimate: true,
        donationId: d.donationId,
        assetCode,
        quoteCurrency: est.quoteCurrency.trim().toUpperCase(),
        estimatedValueFormatted: multiplyAtomicByUnitPrice(
          atomic,
          d.decimals,
          est.unitPrice,
        ),
        unitPrice: est.unitPrice,
        priceSource: est.priceSource,
        valuationTimestamp: est.valuationTimestamp,
      });
    }
  }

  const feedMap = new Map<string, AssetPriceFeedEntry>();
  for (const feed of input.priceFeeds) {
    if (feed.quoteCurrency.trim().toUpperCase() === quoteCurrency) {
      feedMap.set(feed.assetCode.trim().toUpperCase(), feed);
    }
  }

  const valuationWarnings: string[] = [];
  const currentValuations: AssetCurrentValuation[] = [];

  for (const assetCode of [...totalsByAsset.keys()].sort((a, b) =>
    a.localeCompare(b),
  )) {
    const { decimals, totalAtomic } = totalsByAsset.get(assetCode)!;
    const principalFormatted = formatScaledBigInt(totalAtomic, decimals);
    const feed = feedMap.get(assetCode);

    if (!feed) {
      valuationWarnings.push(
        `Missing price feed for ${assetCode}/${quoteCurrency}; current valuation omitted.`,
      );
      currentValuations.push({
        label: "current_token_valuation",
        assetCode,
        decimals,
        totalPrincipalAtomic: totalAtomic.toString(),
        totalPrincipalFormatted: principalFormatted,
        quoteCurrency,
        status: "missing_price_feed",
        unitPrice: null,
        currentValueFormatted: null,
        priceSource: null,
        valuationTimestamp: null,
        stalenessSeconds: null,
      });
      continue;
    }

    const feedMs = Date.parse(feed.valuationTimestamp);
    if (Number.isNaN(feedMs)) {
      throw new DonorPortfolioError(
        "INVALID_TIMESTAMP",
        `Invalid price feed valuationTimestamp "${feed.valuationTimestamp}".`,
      );
    }

    const stalenessSeconds = Math.max(0, Math.floor((reportMs - feedMs) / 1000));
    const status: ValuationStatus =
      stalenessSeconds > maxStaleness ? "stale" : "fresh";

    if (status === "stale") {
      valuationWarnings.push(
        `Price feed for ${assetCode}/${quoteCurrency} from ${feed.priceSource} is stale (${stalenessSeconds}s old, max ${maxStaleness}s).`,
      );
    }

    currentValuations.push({
      label: "current_token_valuation",
      assetCode,
      decimals,
      totalPrincipalAtomic: totalAtomic.toString(),
      totalPrincipalFormatted: principalFormatted,
      quoteCurrency,
      status,
      unitPrice: feed.unitPrice,
      currentValueFormatted: multiplyAtomicByUnitPrice(
        totalAtomic,
        decimals,
        feed.unitPrice,
      ),
      priceSource: feed.priceSource,
      valuationTimestamp: feed.valuationTimestamp,
      stalenessSeconds,
    });
  }

  // Aggregate ecological outcomes separately from financial principal/valuation
  const outcomeGroups = new Map<string, AggregatedEcologicalOutcome>();
  for (const outcome of input.ecologicalOutcomes ?? []) {
    const key = [
      outcome.metricType,
      outcome.unit,
      outcome.methodologyVersion,
      outcome.verificationState,
    ].join("|");
    const prev = outcomeGroups.get(key);
    if (prev) {
      outcomeGroups.set(key, {
        ...prev,
        totalValue:
          Math.round((prev.totalValue + outcome.value) * 1_000_000) / 1_000_000,
        recordCount: prev.recordCount + 1,
      });
    } else {
      outcomeGroups.set(key, {
        label: "ecological_outcome",
        metricType: outcome.metricType,
        unit: outcome.unit,
        methodologyVersion: outcome.methodologyVersion,
        verificationState: outcome.verificationState,
        totalValue: Math.round(outcome.value * 1_000_000) / 1_000_000,
        recordCount: 1,
      });
    }
  }

  const ecologicalOutcomes = [...outcomeGroups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, v]) => v);

  const body = {
    schemaVersion: DONOR_PORTFOLIO_SCHEMA_VERSION,
    donorId: input.donorId.trim(),
    quoteCurrency,
    reportTimestamp: input.reportTimestamp,
    maxPriceStalenessSeconds: maxStaleness,
    confirmedDonations,
    historicalEstimates,
    currentValuations,
    ecologicalOutcomes,
    valuationWarnings,
  };

  const canonicalDigest = createHash("sha256")
    .update(canonicalStringify(body))
    .digest("hex");

  return {
    ...body,
    canonicalDigest,
  };
}
