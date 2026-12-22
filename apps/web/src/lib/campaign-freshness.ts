/**
 * Campaign read-model freshness (issue #383).
 *
 * Campaign details mix two kinds of chain-derived data:
 *
 *  - `chain` fields: values that the indexer observed from confirmed ledger
 *    state (`status`, `raisedAmount`, `sponsorCount`). These can be treated as
 *    authoritative while they remain fresh.
 *  - `projection` fields: values derived by delayed off-chain projections
 *    (`treeCount`, `co2Sequestration`). They are useful but must be labelled as
 *    projections so clients do not present them as confirmed chain state.
 *
 * This module is a pure, deterministic evaluator. It takes an immutable
 * campaign identity plus the latest indexer observation state and returns a
 * per-field report with source, ledger sequence, observation time, age, lag,
 * freshness status, and any reorganization correction that invalidated the
 * observation. It performs no I/O; callers inject the clock and state.
 */

/** Chain-derived campaign fields exposed in the freshness report. */
export type CampaignFreshnessField =
  | "status"
  | "raisedAmount"
  | "sponsorCount"
  | "treeCount"
  | "co2Sequestration";

/** Stable ordering used for request/response and tests. */
export const CAMPAIGN_FRESHNESS_FIELDS: readonly CampaignFreshnessField[] = [
  "status",
  "raisedAmount",
  "sponsorCount",
  "treeCount",
  "co2Sequestration",
] as const;

/**
 * Where a field value comes from.
 *
 *  - `chain`: observed directly from confirmed ledger state.
 *  - `projection`: computed by a delayed off-chain projection.
 */
export type FreshnessSource = "chain" | "projection";

/** Authoritative source classification for every chain-derived field. */
export const CAMPAIGN_FIELD_SOURCES: Readonly<
  Record<CampaignFreshnessField, FreshnessSource>
> = {
  status: "chain",
  raisedAmount: "chain",
  sponsorCount: "chain",
  treeCount: "projection",
  co2Sequestration: "projection",
};

/**
 * Freshness state of an observation.
 *
 *  - `fresh`: within both the lag and age thresholds and not invalidated by a
 *    reorganization.
 *  - `stale`: valid observation that exceeds the lag or age threshold.
 *  - `reorg-corrected`: a reorganization invalidated the observation; clients
 *    must not treat the value as confirmed until it is re-observed.
 *  - `missing`: no indexer state or no usable observation exists.
 */
export type FreshnessStatus = "fresh" | "stale" | "reorg-corrected" | "missing";

/** Thresholds used to classify lag and age. Boundaries are inclusive. */
export interface FreshnessThresholds {
  /** Maximum lag in ledgers between the observed ledger and the network tip. */
  maxLagLedgers: number;
  /** Maximum age in milliseconds between observation time and `now`. */
  maxAgeMs: number;
}

export const DEFAULT_FRESHNESS_THRESHOLDS: Readonly<FreshnessThresholds> = {
  maxLagLedgers: 5,
  maxAgeMs: 60_000,
};

/** Observation for a single field, overriding the state-level defaults. */
export interface FieldObservation {
  /** Ledger sequence that produced this field value. */
  ledgerSequence: number;
  /** Observation time in milliseconds since epoch. */
  observedAt: number;
  /** Optional network tip at observation time. */
  networkTipLedgerSequence?: number;
}

/**
 * Reorganization correction metadata.
 *
 * Ledger sequences at or below `divergedFromLedger` were reverted. The
 * canonical chain was restored up to `correctedByLedger` at `correctedAt`.
 * Any observation that predates the correction (ledger <= divergedFromLedger,
 * ledger < correctedByLedger, or observedAt < correctedAt) is invalidated and
 * reported as `reorg-corrected`.
 */
export interface ReorgCorrection {
  /** When the reorganization was detected (ms since epoch). */
  detectedAt: number;
  /** Highest reverted ledger sequence. */
  divergedFromLedger: number;
  /** When the canonical correction was applied (ms since epoch). */
  correctedAt: number;
  /** Canonical ledger sequence after correction. */
  correctedByLedger: number;
}

/** State reported by the indexer/projection layer for one campaign. */
export interface CampaignIndexerState {
  campaignId: string;
  network: string;
  /** Latest ledger sequence indexed for this campaign. */
  ledgerSequence: number;
  /** When the projection observed `ledgerSequence` (ms since epoch). */
  observedAt: number;
  /** Optional current network tip; defaults to `ledgerSequence`. */
  networkTipLedgerSequence?: number;
  /** Optional per-field observations; missing fields use state defaults. */
  fields?: Partial<Record<CampaignFreshnessField, FieldObservation>>;
  /** Latest reorganization correction affecting this campaign, if any. */
  reorg?: ReorgCorrection | null;
}

/** Freshness metadata for one field. */
export interface FieldFreshness {
  field: CampaignFreshnessField;
  source: FreshnessSource;
  /** True only when the field is chain-sourced and currently fresh. */
  confirmed: boolean;
  freshness: FreshnessStatus;
  ledgerSequence: number | null;
  /** ISO-8601 observation time, or null when unavailable. */
  observationTime: string | null;
  ageMs: number | null;
  lagLedgers: number | null;
  /** Machine-readable reason for non-fresh states. */
  reason: string | null;
}

/** Reorganization metadata surfaced in the report. */
export interface ReorgFreshnessInfo {
  detectedAt: string;
  divergedFromLedger: number;
  correctedAt: string | null;
  correctedByLedger: number | null;
  /** True when at least one field was invalidated by this correction. */
  affectsObservation: boolean;
}

/** Full freshness report for campaign details. */
export interface CampaignFreshnessReport {
  campaignId: string;
  network: string | null;
  generatedAt: string;
  thresholds: FreshnessThresholds;
  overallStatus: FreshnessStatus;
  fields: Record<CampaignFreshnessField, FieldFreshness>;
  reorg: ReorgFreshnessInfo | null;
}

export interface CampaignFreshnessInput {
  id: string;
  network?: string | null;
}

export interface EvaluateCampaignFreshnessOptions {
  /** Injected clock (ms since epoch). Defaults to `Date.now`. */
  now?: number;
  /** Optional threshold overrides; invalid values fall back to defaults. */
  thresholds?: Partial<FreshnessThresholds>;
  /** Indexer state override. When omitted, every field is `missing`. */
  state?: CampaignIndexerState | null;
}

const STATUS_SEVERITY: Readonly<Record<FreshnessStatus, number>> = {
  fresh: 1,
  "reorg-corrected": 2,
  stale: 3,
  missing: 4,
};

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}

/** Resolve thresholds, replacing missing/invalid values with defaults. */
export function resolveFreshnessThresholds(
  overrides: Partial<FreshnessThresholds> = {},
): FreshnessThresholds {
  return {
    maxLagLedgers: positiveInteger(
      overrides.maxLagLedgers,
      DEFAULT_FRESHNESS_THRESHOLDS.maxLagLedgers,
    ),
    maxAgeMs: positiveInteger(
      overrides.maxAgeMs,
      DEFAULT_FRESHNESS_THRESHOLDS.maxAgeMs,
    ),
  };
}

function isoOrNull(ms: number): string | null {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function isUsableObservation(
  observation: FieldObservation | undefined,
): observation is FieldObservation {
  return (
    observation !== undefined &&
    Number.isInteger(observation.ledgerSequence) &&
    observation.ledgerSequence > 0 &&
    Number.isFinite(observation.observedAt) &&
    observation.observedAt > 0
  );
}

function isUsableReorg(reorg: ReorgCorrection | null | undefined): reorg is ReorgCorrection {
  return (
    reorg !== null &&
    reorg !== undefined &&
    Number.isFinite(reorg.detectedAt) &&
    Number.isInteger(reorg.divergedFromLedger) &&
    reorg.divergedFromLedger >= 0 &&
    Number.isFinite(reorg.correctedAt) &&
    Number.isInteger(reorg.correctedByLedger) &&
    reorg.correctedByLedger >= reorg.divergedFromLedger
  );
}

function missingField(
  field: CampaignFreshnessField,
  reason: string,
): FieldFreshness {
  return {
    field,
    source: CAMPAIGN_FIELD_SOURCES[field],
    confirmed: false,
    freshness: "missing",
    ledgerSequence: null,
    observationTime: null,
    ageMs: null,
    lagLedgers: null,
    reason,
  };
}

function evaluateField(
  field: CampaignFreshnessField,
  state: CampaignIndexerState | null | undefined,
  thresholds: FreshnessThresholds,
  now: number,
): FieldFreshness {
  const source = CAMPAIGN_FIELD_SOURCES[field];
  if (!state) {
    return missingField(field, "missing_indexer_state");
  }

  const observation = state.fields?.[field] ?? {
    ledgerSequence: state.ledgerSequence,
    observedAt: state.observedAt,
    networkTipLedgerSequence: state.networkTipLedgerSequence,
  };

  if (!isUsableObservation(observation)) {
    return missingField(field, "invalid_observation");
  }

  const tipLedger =
    typeof observation.networkTipLedgerSequence === "number" &&
    Number.isInteger(observation.networkTipLedgerSequence) &&
    observation.networkTipLedgerSequence > 0
      ? observation.networkTipLedgerSequence
      : typeof state.networkTipLedgerSequence === "number" &&
          Number.isInteger(state.networkTipLedgerSequence) &&
          state.networkTipLedgerSequence > 0
        ? state.networkTipLedgerSequence
        : state.ledgerSequence;

  const ageMs = Math.max(0, now - observation.observedAt);
  const lagLedgers = Math.max(0, tipLedger - observation.ledgerSequence);
  const ledgerSequence = observation.ledgerSequence;
  const observationTime = isoOrNull(observation.observedAt);

  if (isUsableReorg(state.reorg)) {
    const reorg = state.reorg;
    const superseded =
      ledgerSequence <= reorg.divergedFromLedger ||
      ledgerSequence < reorg.correctedByLedger ||
      observation.observedAt < reorg.correctedAt;
    if (superseded) {
      return {
        field,
        source,
        confirmed: false,
        freshness: "reorg-corrected",
        ledgerSequence,
        observationTime,
        ageMs,
        lagLedgers,
        reason: "reorg_observation_superseded",
      };
    }
  }

  const ageExceeded = ageMs > thresholds.maxAgeMs;
  const lagExceeded = lagLedgers > thresholds.maxLagLedgers;
  if (ageExceeded || lagExceeded) {
    return {
      field,
      source,
      confirmed: false,
      freshness: "stale",
      ledgerSequence,
      observationTime,
      ageMs,
      lagLedgers,
      reason: ageExceeded && lagExceeded ? "age_and_lag" : ageExceeded ? "age" : "lag",
    };
  }

  return {
    field,
    source,
    confirmed: source === "chain",
    freshness: "fresh",
    ledgerSequence,
    observationTime,
    ageMs,
    lagLedgers,
    reason: null,
  };
}

export function worstFreshnessStatus(
  statuses: readonly FreshnessStatus[],
): FreshnessStatus {
  let worst: FreshnessStatus = "fresh";
  for (const status of statuses) {
    if (STATUS_SEVERITY[status] > STATUS_SEVERITY[worst]) {
      worst = status;
    }
  }
  return worst;
}

/**
 * Build a deterministic per-field freshness report for campaign details.
 *
 * When `state` is absent every field is reported as `missing` with the field's
 * authoritative source, so clients can always distinguish "no indexer data"
 * from "fresh chain state".
 */
export function buildCampaignFreshnessReport(
  campaign: CampaignFreshnessInput,
  options: EvaluateCampaignFreshnessOptions = {},
): CampaignFreshnessReport {
  const now = Number.isFinite(options.now) ? (options.now as number) : Date.now();
  const thresholds = resolveFreshnessThresholds(options.thresholds);
  const state = options.state ?? null;

  const entries = CAMPAIGN_FRESHNESS_FIELDS.map(
    (field) =>
      [field, evaluateField(field, state, thresholds, now)] as const,
  );
  const fields = Object.fromEntries(entries) as Record<
    CampaignFreshnessField,
    FieldFreshness
  >;

  const reorg = isUsableReorg(state?.reorg)
    ? {
        detectedAt: new Date(state.reorg.detectedAt).toISOString(),
        divergedFromLedger: state.reorg.divergedFromLedger,
        correctedAt: isoOrNull(state.reorg.correctedAt),
        correctedByLedger: state.reorg.correctedByLedger,
        affectsObservation: entries.some(
          ([, entry]) => entry.freshness === "reorg-corrected",
        ),
      }
    : null;

  return {
    campaignId: campaign.id,
    network: campaign.network ?? state?.network ?? null,
    generatedAt: new Date(now).toISOString(),
    thresholds,
    overallStatus: worstFreshnessStatus(
      entries.map(([, entry]) => entry.freshness),
    ),
    fields,
    reorg,
  };
}
