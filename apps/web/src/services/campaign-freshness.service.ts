/**
 * Campaign freshness service (issue #383).
 *
 * Bridges the pure freshness evaluator in `@/lib/campaign-freshness` with a
 * pluggable indexer-state provider. The in-memory provider is deterministic
 * and used by route handlers/tests until a durable projection store
 * (`projection_ledger_state`, see migrations/007) is wired in behind the same
 * interface.
 */

import {
  buildCampaignFreshnessReport,
  type CampaignFreshnessInput,
  type CampaignFreshnessReport,
  type CampaignIndexerState,
  type FreshnessThresholds,
  type ReorgCorrection,
} from "@/lib/campaign-freshness";

export interface CampaignFreshnessProvider {
  getIndexerState(
    campaignId: string,
    network?: string,
  ): CampaignIndexerState | null | Promise<CampaignIndexerState | null>;
}

export interface RecordCampaignReorgInput {
  campaignId: string;
  network: string;
  divergedFromLedger: number;
  correctedByLedger: number;
  detectedAt: number;
  correctedAt: number;
}

function stateKey(campaignId: string, network: string): string {
  return `${network}:${campaignId}`;
}

/**
 * Deterministic in-memory provider.
 *
 * Stores one latest state per (campaign, network). `recordReorg` attaches a
 * correction to the existing state without discarding its observation, so the
 * evaluator reports every affected field as `reorg-corrected` until a newer
 * observation at or after the corrected ledger is recorded.
 */
export class InMemoryCampaignFreshnessProvider implements CampaignFreshnessProvider {
  private readonly states = new Map<string, CampaignIndexerState>();

  setState(state: CampaignIndexerState): void {
    this.states.set(stateKey(state.campaignId, state.network), {
      ...state,
      fields: state.fields ? { ...state.fields } : undefined,
      reorg: state.reorg ? { ...state.reorg } : state.reorg,
    });
  }

  getIndexerState(
    campaignId: string,
    network?: string,
  ): CampaignIndexerState | null {
    if (network) {
      const direct = this.states.get(stateKey(campaignId, network));
      return direct ? { ...direct } : null;
    }
    for (const state of this.states.values()) {
      if (state.campaignId === campaignId) {
        return { ...state };
      }
    }
    return null;
  }

  recordReorg(input: RecordCampaignReorgInput): CampaignIndexerState | null {
    const key = stateKey(input.campaignId, input.network);
    const existing = this.states.get(key);
    if (!existing) return null;
    const reorg: ReorgCorrection = {
      detectedAt: input.detectedAt,
      divergedFromLedger: input.divergedFromLedger,
      correctedAt: input.correctedAt,
      correctedByLedger: input.correctedByLedger,
    };
    const updated: CampaignIndexerState = { ...existing, reorg };
    this.states.set(key, updated);
    return { ...updated };
  }

  /** Record a fresh observation after a correction, clearing invalidation. */
  recordObservation(
    state: CampaignIndexerState,
    options: { keepReorg?: boolean } = {},
  ): CampaignIndexerState {
    const previous = this.states.get(stateKey(state.campaignId, state.network));
    const reorg = options.keepReorg === false ? null : state.reorg ?? previous?.reorg ?? null;
    const next: CampaignIndexerState = { ...state, reorg };
    this.states.set(stateKey(state.campaignId, state.network), next);
    return { ...next };
  }

  clear(): void {
    this.states.clear();
  }
}

let activeProvider: CampaignFreshnessProvider = new InMemoryCampaignFreshnessProvider();

export function setCampaignFreshnessProvider(provider: CampaignFreshnessProvider): void {
  activeProvider = provider;
}

export function getCampaignFreshnessProvider(): CampaignFreshnessProvider {
  return activeProvider;
}

export function resetCampaignFreshnessProvider(): void {
  activeProvider = new InMemoryCampaignFreshnessProvider();
}

export interface CampaignFreshnessReportOptions {
  network?: string | null;
  now?: number;
  thresholds?: Partial<FreshnessThresholds>;
  provider?: CampaignFreshnessProvider;
}

/**
 * Resolve the indexer state for a campaign and build its freshness report.
 */
export async function getCampaignFreshnessReport(
  campaign: CampaignFreshnessInput,
  options: CampaignFreshnessReportOptions = {},
): Promise<CampaignFreshnessReport> {
  const provider = options.provider ?? activeProvider;
  const network = options.network ?? campaign.network ?? undefined;
  let state: CampaignIndexerState | null = null;
  try {
    state = await provider.getIndexerState(campaign.id, network);
  } catch {
    // A failing state provider degrades to `missing` rather than dropping the
    // campaign response; clients see explicit missing freshness metadata.
    state = null;
  }

  return buildCampaignFreshnessReport(
    { ...campaign, network: network ?? campaign.network ?? null },
    {
      state,
      now: options.now,
      thresholds: options.thresholds,
    },
  );
}
