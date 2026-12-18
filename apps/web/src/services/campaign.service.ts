import { MILESTONE_PERCENTAGES } from "../lib/campaign-milestones";
import type { VerificationAuditEntry, VerificationEvidence } from "@/types/campaign-verification";
import { EmailService, type SendEmailOptions } from "./email.service";
import { CampaignWebhookService } from "./campaign-webhook.service";
import { pushNotificationService } from "./push-notification.service";
import { campaignImpactNftService } from "./campaign-impact-nft.service";
import type { CampaignWebhookEvent } from "@/types/webhook";
import type { CampaignLocalizedContent } from "@/lib/translation";
import {
  campaignMetricsCache,
  type CampaignMetricsCache,
} from "./campaign-metrics-cache.service";

export type CampaignStatus = "DRAFT" | "PENDING_VERIFICATION" | "ACTIVE" | "PAUSED" | "COMPLETED" | "FAILED";

export type {
  CampaignReadinessCategory,
  CampaignReadinessCheck,
  CampaignReadinessReport,
  CampaignReadinessInput,
} from "./campaign-readiness.service";
import {
  evaluateCampaignReadiness,
  assertCampaignReady,
  type CampaignReadinessReport,
  type CampaignReadinessInput,
} from "./campaign-readiness.service";

export type CampaignSortField =
  | "createdAt"
  | "updatedAt"
  | "name"
  | "status"
  | "goalAmount"
  | "raisedAmount"
  | "sponsorCount"
  | "treeCount";

export type SortDirection = "ASC" | "DESC";

export interface CampaignCoordinates {
  latitude: number;
  longitude: number;
}

export interface SponsorRecord {
  id: string;
  campaignId: string;
  address: string;
  amount: string;
  token: string;
  sponsoredAt: number;
}

export interface CampaignNonprofitPartner {
  legalName: string;
  registrationNumber: string;
  country: string;
  verificationStatus: "PENDING" | "VERIFIED" | "REJECTED";
  verifiedAt?: number;
  verifiedBy?: string;
}

export type CarbonCertificateStatus = "issued" | "listed" | "transferred" | "retired";
export type CarbonCreditStatus = CarbonCertificateStatus;

export interface CampaignCarbonCertificate {
  id: string;
  campaignId: string;
  sponsorId: string;
  ownerAddress: string;
  amount: string;
  status: CarbonCertificateStatus;
  issuedAt: number;
  updatedAt: number;
  price?: string;
  priceToken?: string;
  listedAt?: number;
}

export type CarbonCreditCertificate = CampaignCarbonCertificate;

export interface StatusHistoryEntry {
  id: string;
  campaignId: string;
  fromStatus: CampaignStatus | null;
  toStatus: CampaignStatus;
  changedBy: string;
  changedAt: number;
  reason?: string;
}

export type CampaignVerificationStatus = "verified" | "partial" | "unverified";
export type CampaignRiskLevel = "low" | "moderate" | "high" | "critical";
export type CampaignHealthLevel = "excellent" | "good" | "fair" | "poor";

export interface CampaignVerificationSummary {
  emailVerified: boolean;
  phoneVerified: boolean;
  addressVerified: boolean;
  /** Backwards-compatible aliases used by older API consumers. */
  verifiedEmail?: boolean;
  verifiedPhone?: boolean;
  verifiedAddress?: boolean;
  badges: string[];
  status: CampaignVerificationStatus;
  isVerified: boolean;
  verifiedCount: number;
  totalCount: number;
}

export interface CampaignRiskAssessment {
  score: number;
  level: CampaignRiskLevel;
  redFlags: string[];
  reasons: string[];
  flagged: boolean;
}

export interface CampaignHealthBreakdown {
  descriptionQuality: number;
  creatorHistory: number;
  responseTime: number;
  backerFeedback: number;
}

export interface CampaignHealthAssessment {
  score: number;
  level: CampaignHealthLevel;
  breakdown: CampaignHealthBreakdown;
}

export type CampaignInsuranceClaimStatus = "PENDING" | "APPROVED" | "REJECTED";

export interface CampaignInsuranceEvidence {
  type: "image" | "document" | "link";
  url: string;
  description?: string;
}

export interface CampaignInsuranceClaim {
  id: string;
  campaignId: string;
  submittedBy: string;
  submittedAt: number;
  reason: string;
  evidence: CampaignInsuranceEvidence[];
  status: CampaignInsuranceClaimStatus;
  reviewedBy?: string;
  reviewedAt?: number;
  reviewReason?: string;
  payoutAmount?: string;
}

export interface CampaignInsuranceClaimInput {
  reason: string;
  evidence: CampaignInsuranceEvidence[];
}

export interface CampaignRecord {
  id: string;
  creator: string;
  creatorEmail?: string;
  name: string;
  description?: string;
  /** Detected ISO 639-1 language code of the campaign description. */
  language?: string;
  /** Machine translations of the description keyed by ISO 639-1 language code. */
  translations?: Record<string, string>;
  /** Explicitly reviewed campaign copy, keyed by ISO 639-1 language code. */
  localizedContent?: Record<string, CampaignLocalizedContent>;
  /** Geographic location of the campaign, used for duplicate detection. */
  location?: string;
  /** Optional species identifier used for impact reporting. */
  speciesId?: string;
  /** Optional human-readable species label used for impact reporting. */
  species?: string;
  /** WGS84 coordinates; omitted when the campaign has no consented GPS data. */
  latitude?: number;
  longitude?: number;
  /** Annual CO2 sequestration represented by the campaign, in kilograms. */
  co2SequestrationKg?: string;
  /** Array of country codes or names the campaign spans, for geographic diversity. */
  countries?: string[];
  /** Tree species or ecological tags used by campaign discovery search. */
  speciesTags?: string[];
  /** Optional broad geographic region for discovery filtering. */
  region?: string;
  /** Intended campaign duration in milliseconds, used for duplicate detection. */
  durationMs?: number;
  status: CampaignStatus;
  goalAmount: string;
  raisedAmount: string;
  sponsorCount: number;
  treeCount: number;
  treeSpecies?: string;
  gpsLocations?: Array<{ latitude: number; longitude: number; capturedAt?: number }>;
  /** Underrepresented-community tags declared by the creator at campaign
   * creation, used by the platform-funded grant matching programs to qualify
   * campaigns for the first-10% match. */
  underrepresentedTags?: string[];
  co2Sequestration?: string;
  verificationEvidence?: VerificationEvidence[];
  verificationAuditTrail?: VerificationAuditEntry[];
  /** Tradeable CO2 offset certificates issued to sponsors. */
  carbonCertificates?: CampaignCarbonCertificate[];
  createdAt: number;
  updatedAt: number;
  statusChangedAt: number;
  network?: "testnet" | "mainnet";
  sponsors: SponsorRecord[];
  /** Partner details are eligible for certificates only after independent verification. */
  nonprofitPartner?: CampaignNonprofitPartner;
  /**
   * The id of the accredited issuer (from IssuerAccreditationService) whose
   * credentials were checked before the latest verified claim on this campaign
   * was accepted (issue #352). Present only on campaigns that have gone through
   * the accredited-issuer gate; older campaigns without this field retain their
   * existing verification attribution unchanged.
   */
  verifiedIssuerId?: string;
  statusHistory: StatusHistoryEntry[];
  creatorVerification?: CampaignVerificationSummary;
  verification?: CampaignVerificationSummary;
  verificationStatus?: CampaignVerificationStatus;
  verified?: boolean;
  verificationBadges?: string[];
  riskAssessment?: CampaignRiskAssessment;
  riskScore?: number;
  riskLevel?: CampaignRiskLevel;
  riskFlags?: string[];
  healthAssessment?: CampaignHealthAssessment;
  healthScore?: number;
  healthLevel?: CampaignHealthLevel;
  /** Narrative success story content (e.g., creator interview, backer testimonials). */
  successStory?: {
    creatorInterview?: string;
    backerTestimonials?: string[];
  };
  /** Whether this campaign has been featured as a success story. */
  featured?: boolean;
  /** Timestamp when the campaign was featured as a success story. */
  featuredAt?: number;
  insuranceClaim?: CampaignInsuranceClaim;
  /** Time-limited stretch goals that unlock special backer rewards. */
  stretchGoals?: import("./campaign-stretch-goals.service").StretchGoal[];
  /** Funding-percentage milestones already emailed to the creator. */
  /** Funding milestones (e.g. 25, 50, 75, 100) that have already triggered a
   * creator notification for this campaign (issue #793). */
  milestonesNotified?: number[];
  /** Impact thresholds already reached, including those without subscribers. */
  impactMilestonesReached?: ImpactMilestone[];
  impactAchieved?: boolean;
}

export const IMPACT_MILESTONES = ["1000_trees", "5000_trees", "10_tons_co2"] as const;
export type ImpactMilestone = (typeof IMPACT_MILESTONES)[number];

function validCo2Tonnes(value: string | undefined): number | null {
  if (value === undefined || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const tonnes = Number(value);
  return Number.isFinite(tonnes) ? tonnes : null;
}

/** Return each impact threshold satisfied by the campaign's current totals. */
export function reachedImpactMilestones(campaign: CampaignRecord): ImpactMilestone[] {
  const trees = Number.isSafeInteger(campaign.treeCount) && campaign.treeCount >= 0 ? campaign.treeCount : 0;
  const co2Tonnes = validCo2Tonnes(campaign.co2Sequestration);
  return IMPACT_MILESTONES.filter((milestone) => {
    if (milestone === "1000_trees") return trees >= 1000;
    if (milestone === "5000_trees") return trees >= 5000;
    return co2Tonnes !== null && co2Tonnes >= 10;
  });
}

export interface CampaignCreatorBadge {
  name: "Campaign Starter" | "Campaign Builder" | "Campaign Champion";
  threshold: number;
  description: string;
}

export const CAMPAIGN_CREATOR_BADGES: readonly CampaignCreatorBadge[] = [
  { name: "Campaign Starter", threshold: 10, description: "Created 10 campaigns" },
  { name: "Campaign Builder", threshold: 50, description: "Created 50 campaigns" },
  { name: "Campaign Champion", threshold: 100, description: "Created 100 campaigns" },
];

export function getCampaignCreatorBadges(campaignCount: number): CampaignCreatorBadge[] {
  const safeCount = Number.isFinite(campaignCount) ? Math.max(0, Math.floor(campaignCount)) : 0;
  return CAMPAIGN_CREATOR_BADGES.filter((badge) => safeCount >= badge.threshold);
}

export function getCampaignCreatorBadge(campaignCount: number): CampaignCreatorBadge | null {
  return getCampaignCreatorBadges(campaignCount).at(-1) ?? null;
}

/**
 * Source-of-truth model
 * ---------------------
 * The campaign data source is the single durable source of truth for campaign
 * state (status, raised amounts, sponsors, certificates, insurance claims,
 * webhook-relevant milestones). Everything else — emails, push notifications,
 * webhooks, impact NFTs, grant matching — is a best-effort side effect that is
 * derived from a committed campaign record and must never be treated as
 * authoritative.
 *
 * Transaction boundaries
 * ----------------------
 * Every logical mutation (create, contribution, status transition, partner
 * review, insurance claim, certificate issuance/listing/transfer, translation)
 * is expressed as a single `transactCampaign` call. The transaction reads the
 * current record, applies the mutation, and writes the result exactly once.
 * If the write fails, nothing is persisted and the caller observes the error;
 * side effects are only dispatched after the write commits. This guarantees
 * that a crash mid-mutation can never leave a partially applied campaign.
 *
 * Idempotency
 * -----------
 * Mutations that may be retried (contributions, status transitions, claims,
 * certificate operations) derive a deterministic idempotency key from the
 * operation inputs. Replaying the same key returns the previously committed
 * record without re-applying the mutation or re-dispatching side effects.
 */
export interface CampaignDataSource {
  getCampaigns(network?: string): Promise<CampaignRecord[]>;
  saveCampaign(campaign: CampaignRecord): Promise<CampaignRecord>;
}

/** Optional capability implemented by durable data sources. */
export interface TransactionalCampaignDataSource extends CampaignDataSource {
  /**
   * Atomically read-modify-write a campaign. Implementations must either commit
   * the returned record or throw without persisting any change.
   */
  transactCampaign<T>(
    campaignId: string,
    mutate: (current: CampaignRecord | null) => { campaign: CampaignRecord; result: T },
  ): Promise<{ campaign: CampaignRecord; result: T }>;
}

export interface CampaignTransactionOptions {
  /** Deterministic key identifying this logical mutation. */
  idempotencyKey?: string;
}

const committedIdempotencyKeys = new Map<string, CampaignRecord>();

/** Reset the in-process idempotency ledger (used by tests). */
export function resetCampaignIdempotencyLedger(): void {
  committedIdempotencyKeys.clear();
}

/**
 * Run a campaign mutation inside a single transaction boundary.
 *
 * The mutation callback receives the current committed record (or `null` when
 * absent) and returns the next record plus an arbitrary result. The write is
 * performed exactly once; side effects should be dispatched by the caller only
 * after this promise resolves. When `idempotencyKey` has already been committed
 * the stored record is returned unchanged and the mutation is skipped.
 */
export async function transactCampaign<T>(
  campaignId: string,
  mutate: (current: CampaignRecord | null) => { campaign: CampaignRecord; result: T },
  dataSource: CampaignDataSource = getCampaignDataSource(),
  options: CampaignTransactionOptions = {},
): Promise<{ campaign: CampaignRecord; result: T; replayed: boolean }> {
  const key = options.idempotencyKey;
  if (key) {
    const committed = committedIdempotencyKeys.get(key);
    if (committed) {
      return { campaign: committed, result: undefined as T, replayed: true };
    }
  }

  const transactional = dataSource as Partial<TransactionalCampaignDataSource>;
  let committed: CampaignRecord;
  let result: T;
  if (typeof transactional.transactCampaign === "function") {
    const outcome = await transactional.transactCampaign(campaignId, mutate);
    committed = outcome.campaign;
    result = outcome.result;
  } else {
    const current = await getCampaign(campaignId, dataSource);
    const outcome = mutate(current);
    committed = await dataSource.saveCampaign(outcome.campaign);
    result = outcome.result;
  }

  if (key) committedIdempotencyKeys.set(key, committed);
  return { campaign: committed, result, replayed: false };
}

export interface CampaignFilter {
  status?: CampaignStatus;
  creator?: string;
  search?: string;
  minGoalAmount?: string;
  maxGoalAmount?: string;
  createdAfter?: number;
  createdBefore?: number;
}

export interface CampaignQueryInput {
  filter?: CampaignFilter;
  sort?: { field?: CampaignSortField; direction?: SortDirection };
  limit?: number;
  offset?: number;
  network?: "testnet" | "mainnet";
}

/** Shared pagination contract (issue #59). */
export const CAMPAIGN_DEFAULT_PAGE_SIZE = 20;
export const CAMPAIGN_MAX_PAGE_SIZE = 100;

export const CAMPAIGN_SORT_FIELDS: readonly CampaignSortField[] = [
  "createdAt",
  "updatedAt",
  "name",
  "status",
  "goalAmount",
  "raisedAmount",
  "sponsorCount",
  "treeCount",
];

/** Metadata returned alongside every paginated list response. */
export interface PageInfo {
  limit: number;
  offset: number;
  total: number;
  hasMore: boolean;
  sort: { field: CampaignSortField; direction: SortDirection };
}

export interface CampaignPage {
  items: CampaignRecord[];
  pageInfo: PageInfo;
}

export function isCampaignSortField(value: unknown): value is CampaignSortField {
  return typeof value === "string" && (CAMPAIGN_SORT_FIELDS as readonly string[]).includes(value);
}

/**
 * Resolve the effective page size, clamping to the shared bounds. Non-finite
 * or missing values fall back to the default; fractional values are floored.
 */
export function resolveCampaignPageSize(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return CAMPAIGN_DEFAULT_PAGE_SIZE;
  return Math.min(Math.max(Math.floor(limit), 1), CAMPAIGN_MAX_PAGE_SIZE);
}

/** Resolve the effective offset, treating negative/non-finite values as 0. */
export function resolveCampaignOffset(offset?: number): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(Math.floor(offset), 0);
}

export class InMemoryCampaignDataSource implements CampaignDataSource {
  private campaigns = new Map<string, CampaignRecord>();

  constructor(
    private readonly dispatchImpactEvent: (
      event: CampaignWebhookEvent,
      payload: Record<string, unknown>,
    ) => Promise<void> = async (event, payload) => {
      const { dispatchCampaignWebhook } = await import("./webhook.service");
      await dispatchCampaignWebhook(event, payload);
    },
  ) {}

  async getCampaigns(network?: string): Promise<CampaignRecord[]> {
    return Array.from(this.campaigns.values()).filter((campaign) => !network || campaign.network === network);
  }

  async saveCampaign(campaign: CampaignRecord): Promise<CampaignRecord> {
    const existing = this.campaigns.get(campaign.id);
    const alreadyReached = new Set<ImpactMilestone>([
      ...(existing?.impactMilestonesReached ?? []),
      ...(existing ? reachedImpactMilestones(existing) : []),
    ]);
    const currentMilestones = reachedImpactMilestones(campaign);
    const newlyReached = currentMilestones.filter((milestone) => !alreadyReached.has(milestone));
    const saved = {
      ...campaign,
      impactMilestonesReached: [...new Set([...alreadyReached, ...currentMilestones])],
    };
    // Commit first: the map write is the durable boundary. Side effects below
    // only run once the record is committed.
    this.campaigns.set(campaign.id, saved);
    invalidateCampaignMetrics(saved.id);

    if (existing && campaign.sponsorCount > 0) {
      if ((existing.treeCount ?? 0) < (campaign.treeCount ?? 0)) {
        pushNotificationService.notifyMilestone(campaign.id, campaign.name, "trees planted", campaign.creator).catch(() => {});
      }
      if (!existing.impactAchieved && campaign.impactAchieved) {
        pushNotificationService.notifyMilestone(campaign.id, campaign.name, "impact achieved", campaign.creator).catch(() => {});
      }
    }

    for (const milestone of newlyReached) {
      try {
        await this.dispatchImpactEvent("campaign_milestone_reached", {
          eventId: `${campaign.id}:impact:${milestone}`,
          campaignId: campaign.id,
          milestone,
          treeCount: campaign.treeCount,
          co2Sequestration: campaign.co2Sequestration ?? null,
        });
      } catch (error) {
        console.error(`[Impact milestone webhook] Failed to dispatch ${milestone} for ${campaign.id}:`, error);
      }
    }
    return saved;
  }

  async transactCampaign<T>(
    campaignId: string,
    mutate: (current: CampaignRecord | null) => { campaign: CampaignRecord; result: T },
  ): Promise<{ campaign: CampaignRecord; result: T }> {
    const current = this.campaigns.get(campaignId) ?? null;
    const outcome = mutate(current);
    if (outcome.campaign.id !== campaignId) {
      throw new Error(`Transaction for ${campaignId} attempted to write campaign ${outcome.campaign.id}`);
    }
    const committed = await this.saveCampaign(outcome.campaign);
    return { campaign: committed, result: outcome.result };
  }
}

let defaultDataSource: CampaignDataSource | undefined;

export function getCampaignDataSource(): CampaignDataSource {
  return (defaultDataSource ??= new InMemoryCampaignDataSource());
}

export function setCampaignDataSource(dataSource: CampaignDataSource): void {
  defaultDataSource = dataSource;
}

function compareValues(a: CampaignRecord, b: CampaignRecord, field: CampaignSortField): number {
  if (field === "name" || field === "status") return String(a[field]).localeCompare(String(b[field]));
  if (field === "goalAmount" || field === "raisedAmount") return BigInt(a[field]) < BigInt(b[field]) ? -1 : BigInt(a[field]) > BigInt(b[field]) ? 1 : 0;
  return Number(a[field]) - Number(b[field]);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function getCampaignVerificationSummary(campaign: Partial<CampaignRecord> = {}): CampaignVerificationSummary {
  const explicit = campaign.creatorVerification ?? campaign.verification ?? {};
  const emailVerified = Boolean((explicit as Partial<CampaignVerificationSummary>).emailVerified ?? false);
  const phoneVerified = Boolean((explicit as Partial<CampaignVerificationSummary>).phoneVerified ?? false);
  const addressVerified = Boolean((explicit as Partial<CampaignVerificationSummary>).addressVerified ?? false);
  const badges = [
    emailVerified ? "email" : null,
    phoneVerified ? "phone" : null,
    addressVerified ? "address" : null,
  ].filter((badge): badge is string => Boolean(badge));
  const verifiedCount = [emailVerified, phoneVerified, addressVerified].filter(Boolean).length;
  const status: CampaignVerificationStatus = verifiedCount === 3 ? "verified" : verifiedCount > 0 ? "partial" : "unverified";

  return {
    emailVerified,
    phoneVerified,
    addressVerified,
    verifiedEmail: emailVerified,
    verifiedPhone: phoneVerified,
    verifiedAddress: addressVerified,
    badges,
    status,
    isVerified: verifiedCount === 3,
    verifiedCount,
    totalCount: 3,
  };
}

export function getCampaignRiskAssessment(campaign: Partial<CampaignRecord> = {}): CampaignRiskAssessment {
  const reasons: string[] = [];
  let score = 0;

  if (!campaign.description || campaign.description.trim().length < 40) {
    reasons.push("Vague campaign goals");
    score += 25;
  }

  if (campaign.creator && campaign.createdAt && Date.now() - campaign.createdAt < 7 * 24 * 60 * 60 * 1000) {
    reasons.push("New creator");
    score += 20;
  }

  if (campaign.goalAmount && campaign.raisedAmount) {
    const goal = BigInt(campaign.goalAmount);
    const raised = BigInt(campaign.raisedAmount ?? "0");
    if (goal > 0n && raised === 0n) {
      reasons.push("Campaign timeline may be unrealistic");
      score += 25;
    }
  }

  const explicit = campaign.riskAssessment ?? {} as Partial<CampaignRiskAssessment>;
  if (explicit.score !== undefined) {
    score = explicit.score;
  }
  if (explicit.redFlags?.length) {
    reasons.push(...explicit.redFlags);
  }

  const uniqueReasons = Array.from(new Set(reasons.filter(Boolean)));
  const finalScore = clamp(score, 0, 100);
  let level: CampaignRiskLevel = "low";
  if (finalScore >= 80) level = "critical";
  else if (finalScore >= 60) level = "high";
  else if (finalScore >= 30) level = "moderate";

  return {
    score: finalScore,
    level,
    redFlags: uniqueReasons,
    reasons: uniqueReasons,
    flagged: uniqueReasons.length > 0,
  };
}

export function getCampaignHealthAssessment(campaign: Partial<CampaignRecord> = {}): CampaignHealthAssessment {
  const descriptionLength = campaign.description?.trim().length ?? 0;
  const descriptionQuality = clamp(Math.round((descriptionLength / 220) * 30), 0, 30);
  const creatorHistory = clamp(Math.round(Math.min(25, (campaign.statusHistory?.length ?? 0) * 5 + (campaign.sponsorCount ?? 0) * 2)), 0, 25);
  const responseWindowMs = campaign.statusChangedAt && campaign.createdAt ? campaign.statusChangedAt - campaign.createdAt : 0;
  const responseTime = clamp(Math.round(20 - Math.min(20, responseWindowMs / (1000 * 60 * 60 * 24 * 5))), 0, 20);
  const backerFeedback = clamp(Math.round(Math.min(25, (campaign.sponsorCount ?? 0) * 8 + (campaign.status === "COMPLETED" ? 5 : 0))), 0, 25);
  const score = clamp(descriptionQuality + creatorHistory + responseTime + backerFeedback, 1, 100);

  let level: CampaignHealthLevel = "poor";
  if (score >= 80) level = "excellent";
  else if (score >= 60) level = "good";
  else if (score >= 40) level = "fair";

  return {
    score,
    level,
    breakdown: {
      descriptionQuality,
      creatorHistory,
      responseTime,
      backerFeedback,
    },
  };
}

export const calculateCampaignVerification = getCampaignVerificationSummary;
export const getCreatorVerificationStatus = getCampaignVerificationSummary;
export const calculateCampaignRisk = getCampaignRiskAssessment;
export const assessCampaignRisk = getCampaignRiskAssessment;
export const calculateCampaignHealthScore = getCampaignHealthAssessment;
export const evaluateCampaignHealth = getCampaignHealthAssessment;

export interface CampaignSuccessStory {
  campaignId: string;
  title: string;
  summary: string;
  featured: boolean;
  successDate: number;
  creatorInterview?: string;
  backerTestimonials: string[];
}

export function isCampaignSuccessStory(campaign: CampaignRecord): boolean {
  return campaign.status === "COMPLETED" && BigInt(campaign.raisedAmount) >= BigInt(campaign.goalAmount);
}

export function getCampaignSuccessStory(campaign: CampaignRecord): CampaignSuccessStory | null {
  if (!isCampaignSuccessStory(campaign)) return null;
  const story = campaign.successStory ?? {};
  return {
    campaignId: campaign.id,
    title: campaign.name,
    summary: campaign.description?.trim() || "This campaign successfully shipped.",
    featured: Boolean(campaign.featured),
    successDate: campaign.statusChangedAt,
    creatorInterview: story.creatorInterview,
    backerTestimonials: story.backerTestimonials ?? [],
  };
}

export function getSuccessStoryCampaigns(campaigns: CampaignRecord[]): CampaignRecord[] {
  return campaigns.filter(isCampaignSuccessStory);
}

export function getFeaturedSuccessStories(campaigns: CampaignRecord[]): CampaignSuccessStory[] {
  return getSuccessStoryCampaigns(campaigns)
    .filter((campaign) => campaign.featured)
    .map(getCampaignSuccessStory)
    .filter((story): story is CampaignSuccessStory => story !== null);
}

export async function getCampaign(campaignId: string, dataSource = getCampaignDataSource()): Promise<CampaignRecord | null> {
  return (await dataSource.getCampaigns()).find((campaign) => campaign.id === campaignId) ?? null;
}

/**
 * Funding milestones (fractions of the goal) crossed when a campaign's raised
 * amount moves from `previousRaised` to `newRaised`.
 *
 * Returns the ascending milestone percentages reached by the new total but not
 * by the previous total. Arithmetic uses integers so large amounts never lose
 * precision; a non-positive goal yields no milestones. (Issue #793.)
 */
export function crossedCampaignMilestones(
  previousRaised: string,
  newRaised: string,
  goalAmount: string,
): number[] {
  const goal = BigInt(goalAmount || "0");
  if (goal <= 0n) return [];
  const previous = BigInt(previousRaised || "0");
  const next = BigInt(newRaised || "0");
  return MILESTONE_PERCENTAGES.filter((percentage) => {
    const threshold = BigInt(percentage) * goal;
    return previous * 100n < threshold && next * 100n >= threshold;
  });
}

export interface CampaignContributionResult {
  campaign: CampaignRecord;
  /** Funding milestones newly crossed by this contribution. */
  milestones: number[];
}

export interface CampaignEmailer {
  sendEmail(options: SendEmailOptions): Promise<boolean>;
}

function parseContributionAmount(amount: string): bigint {
  if (!/^\d+$/.test(amount.trim())) {
    throw new Error("amount must be a non-negative integer string");
  }
  return BigInt(amount.trim());
}

export interface MilestoneEmailImpactMetrics {
  treeCount: number;
  /** Number of trees that have been independently verified on-chain. */
  verifiedTreeCount?: number;
  co2OffsetKg: number;
  sponsorCount: number;
  raisedAmount: string;
  goalAmount: string;
  location?: string;
}

/**
 * Converts a numeric funding percentage to the stable milestone key used by
 * the notification schedule and dispatch layer (e.g. 50 → "50_percent",
 * 100 → "goal_reached"). Returns `null` for non-standard values.
 */
export function percentageToMilestoneKey(percentage: number): string | null {
  if (percentage === 25) return "25_percent";
  if (percentage === 50) return "50_percent";
  if (percentage === 75) return "75_percent";
  if (percentage === 100) return "goal_reached";
  return null;
}

/**
 * Builds the HTML body for a milestone notification email.
 * When `metrics` is supplied the email includes an impact summary card showing
 * trees planted (and verified trees if available), estimated CO2 sequestered,
 * number of sponsors, and the current raised/goal amounts. (#983, #915)
 *
 * @param audience  "creator" (default) renders creator-specific copy;
 *                  "sponsor" renders backer-facing copy.
 */
export function milestoneEmailHtml(
  campaignName: string,
  percentage: number,
  metrics?: MilestoneEmailImpactMetrics,
  audience: "creator" | "sponsor" = "creator",
): string {
  const isFullyFunded = percentage === 100;

  const headline =
    audience === "sponsor"
      ? isFullyFunded
        ? `A campaign you back is fully funded!`
        : `A campaign you back has reached ${percentage}% of its funding goal.`
      : isFullyFunded
        ? `Your campaign is fully funded!`
        : `Your campaign has reached ${percentage}% of its funding goal.`;

  const ctaHref = audience === "sponsor" ? `/campaigns` : `/campaigns`;
  const ctaLabel = audience === "sponsor" ? `View campaign` : `View your campaign`;

  const treeLabel =
    metrics && metrics.verifiedTreeCount !== undefined && metrics.verifiedTreeCount > 0
      ? `${metrics.treeCount.toLocaleString()} <span style="font-size:12px;color:#1a7248;">(${metrics.verifiedTreeCount.toLocaleString()} verified ✓)</span>`
      : metrics
        ? `${metrics.treeCount.toLocaleString()}`
        : "0";

  const impactBlock = metrics
    ? [
        `<table style="width:100%;border-collapse:collapse;margin:16px 0;background:#f6f4fb;border-radius:8px;">`,
        `  <tr>`,
        `    <td style="padding:12px 16px;border-right:1px solid #d9d4ee;">`,
        `      <div style="font-size:11px;color:#6b6b80;text-transform:uppercase;letter-spacing:.05em;">Trees planted</div>`,
        `      <div style="font-size:22px;font-weight:700;color:#4f2d99;">${treeLabel}</div>`,
        `    </td>`,
        `    <td style="padding:12px 16px;border-right:1px solid #d9d4ee;">`,
        `      <div style="font-size:11px;color:#6b6b80;text-transform:uppercase;letter-spacing:.05em;">CO&#8322; sequestered / yr</div>`,
        `      <div style="font-size:22px;font-weight:700;color:#1a7248;">${metrics.co2OffsetKg.toFixed(1)} kg</div>`,
        `    </td>`,
        `    <td style="padding:12px 16px;border-right:1px solid #d9d4ee;">`,
        `      <div style="font-size:11px;color:#6b6b80;text-transform:uppercase;letter-spacing:.05em;">Sponsors</div>`,
        `      <div style="font-size:22px;font-weight:700;color:#4f2d99;">${metrics.sponsorCount.toLocaleString()}</div>`,
        `    </td>`,
        `    <td style="padding:12px 16px;">`,
        `      <div style="font-size:11px;color:#6b6b80;text-transform:uppercase;letter-spacing:.05em;">Raised / Goal</div>`,
        `      <div style="font-size:14px;font-weight:700;color:#1a1a28;">${metrics.raisedAmount} / ${metrics.goalAmount}</div>`,
        `    </td>`,
        `  </tr>`,
        `</table>`,
        metrics.location
          ? `<p style="font-size:12px;color:#6b6b80;">&#128205; ${metrics.location}</p>`
          : "",
      ].join("\n")
    : "";

  return [
    `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;">`,
    `  <h2 style="color:#4f2d99;">${campaignName}</h2>`,
    `  <p style="font-size:16px;">${headline}</p>`,
    impactBlock,
    `  <p><a href="${ctaHref}" style="color:#4f2d99;">${ctaLabel}</a></p>`,
    `  <p style="color:#6b6b80;font-size:12px;">— Fundable Protocol</p>`,
    `</div>`,
  ].join("\n");
}

/**
 * Record a contribution toward a campaign and alert the creator when it crosses
 * a funding milestone (25%, 50%, 75%, 100% of goal).
 *
 * Each milestone prompts an email to the campaign creator exactly once — the
 * reached thresholds are tracked on `CampaignRecord.milestonesNotified` so a
 * later contribution never re-sends an alert. Returns the updated campaign
 * together with the newly reached milestones, or `null` when the campaign is
 * unknown. (Issue #793.)
 */
export async function recordCampaignContribution(
  campaignId: string,
  amount: string,
  dataSource: CampaignDataSource = getCampaignDataSource(),
  emailService: CampaignEmailer = new EmailService(),
  now: number = Date.now(),
): Promise<CampaignContributionResult | null> {
  const campaign = await getCampaign(campaignId, dataSource);
  if (!campaign) return null;

  const contribution = parseContributionAmount(amount);
  const idempotencyKey = `contribution:${campaignId}:${amount}:${now}`;

  // Single transaction: read the committed record, compute the new raised
  // amount and milestone bookkeeping, and write once. A failure here leaves
  // the campaign untouched.
  const { campaign: updated, result: newlyReached, replayed } = await transactCampaign(
    campaignId,
    (current) => {
      if (!current) throw new Error(`Campaign ${campaignId} not found`);
      const previousRaised = /^\d+$/.test(current.raisedAmount) ? BigInt(current.raisedAmount) : 0n;
      const newRaised = previousRaised + contribution;
      const reached = crossedCampaignMilestones(
        previousRaised.toString(),
        newRaised.toString(),
        current.goalAmount,
      );
      const notified = current.milestonesNotified ?? [];
      const milestones = reached.filter((percentage) => !notified.includes(percentage));
      return {
        campaign: {
          ...current,
          raisedAmount: newRaised.toString(),
          milestonesNotified: [...notified, ...milestones],
          updatedAt: now,
        },
        result: milestones,
      };
    },
    dataSource,
    { idempotencyKey },
  );

  if (replayed) {
    return { campaign: updated, milestones: [] };
  }

  if (newlyReached.length > 0 && updated.creatorEmail) {
    // Build impact metrics to include in every milestone email (#983).
    // CO2 estimate: use a conservative average of 20 kg CO2/tree/year.
    const CO2_KG_PER_TREE_PER_YEAR = 20;
    const impactMetrics: MilestoneEmailImpactMetrics = {
      treeCount: updated.treeCount,
      co2OffsetKg: updated.treeCount * CO2_KG_PER_TREE_PER_YEAR,
      sponsorCount: updated.sponsorCount,
      raisedAmount: updated.raisedAmount,
      goalAmount: updated.goalAmount,
      location: updated.location,
    };
    for (const percentage of newlyReached) {
      await emailService.sendEmail({
        to: updated.creatorEmail,
        subject: `${updated.name} reached ${percentage}% of its goal`,
        html: milestoneEmailHtml(updated.name, percentage, impactMetrics),
      });
    }
  }

  // Platform-funded creator grant matching: campaigns from underrepresented
  // communities get their first `matchPercentage`% of funds matched
  // automatically as contributions land. Best-effort — a matching hiccup
  // (broken pool, closed program) must never block the contribution itself.
  try {
    const { applyAutomaticGrantMatches } = await import("./grant-program.service");
    await applyAutomaticGrantMatches(campaignId, contribution.toString(), "platform", dataSource);
  } catch {
    // Ignore — contribution recording is the source of truth.
  }

  return { campaign: updated, milestones: newlyReached };
}

export interface CreateCampaignInput {
  id?: string;
  creator: string;
  creatorEmail?: string;
  name: string;
  description?: string;
  language?: string;
  translations?: Record<string, string>;
  localizedContent?: Record<string, CampaignLocalizedContent>;
  location?: string;
  countries?: string[];
  speciesTags?: string[];
  region?: string;
  treeSpecies?: string;
/** GPS coordinates of the campaign's planting site(s), stored for the global
   * planting map (campaign geolocation, v1). */
  gpsLocations?: Array<{ latitude: number; longitude: number; capturedAt?: number }>;
  /** Underrepresented-community tags used by the platform's grant matching
   * programs to qualify the campaign for the first-10% match. */
  underrepresentedTags?: string[];
  species?: string;
  treeCount?: number;
  co2SequestrationKg?: string;
  durationMs?: number;
  deadline?: number;
  goalAmount: string;
  raisedAmount?: string;
  sponsorCount?: number;
  sponsors?: SponsorRecord[];
  network?: "testnet" | "mainnet";
  nonprofitPartner?: Omit<CampaignNonprofitPartner, "verificationStatus" | "verifiedAt" | "verifiedBy">;
  /** Optional payout terms validated by the pre-launch readiness checklist. */
  payoutTerms?: CampaignReadinessInput["payoutTerms"];
  /** Optional milestone plan validated by the pre-launch readiness checklist. */
  milestones?: CampaignReadinessInput["milestones"];
  /** Optional asset support declaration validated by the readiness checklist. */
  assetSupport?: CampaignReadinessInput["assetSupport"];
  /** When true, creation fails if the readiness checklist has blocking issues. */
  enforceReadiness?: boolean;
}

/**
 * Evaluate the pre-launch readiness checklist for a campaign record.
 *
 * The checklist validates required metadata, network, asset support,
 * milestones, and payout terms. It is a pure read: it never mutates the
 * campaign and is safe to call from UI, API, and deployment paths.
 */
export function getCampaignReadiness(
  campaign: Partial<CampaignRecord> & Partial<CampaignReadinessInput>,
): CampaignReadinessReport {
  return evaluateCampaignReadiness(campaign);
}

export async function createCampaign(input: CreateCampaignInput, dataSource = getCampaignDataSource(), now = Date.now()): Promise<CampaignRecord> {
  if (input.coordinates !== undefined) {
    const { latitude, longitude } = input.coordinates;
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
      throw new Error("coordinates.latitude must be between -90 and 90");
    }
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      throw new Error("coordinates.longitude must be between -180 and 180");
    }
  }
  const campaign: CampaignRecord = {
    id: input.id ?? crypto.randomUUID(),
    creator: input.creator,
    creatorEmail: input.creatorEmail,
    name: input.name,
    description: input.description,
    language: input.language ?? detectCampaignLanguage(input.description),
    translations: input.translations ?? {},
    localizedContent: input.localizedContent ?? {},
    location: input.location,
    countries: input.countries,
    speciesTags: input.speciesTags ?? [],
    region: input.region,
    treeSpecies: input.treeSpecies,
gpsLocations: input.gpsLocations,
    underrepresentedTags: input.underrepresentedTags,
    species: input.species,
    treeCount: input.treeCount ?? 0,
    durationMs: input.deadline !== undefined ? input.deadline - now : input.durationMs,
    status: "DRAFT",
    goalAmount: input.goalAmount,
    raisedAmount: input.raisedAmount ?? "0",
    sponsorCount: input.sponsorCount ?? (input.sponsors ? input.sponsors.length : 0),
    co2SequestrationKg: input.co2SequestrationKg,
    createdAt: now,
    updatedAt: now,
    statusChangedAt: now,
    network: input.network,
    sponsors: input.sponsors ?? [],
    nonprofitPartner: input.nonprofitPartner
      ? { ...input.nonprofitPartner, verificationStatus: "PENDING" }
      : undefined,
    milestonesNotified: [],
    statusHistory: [{
      id: `${input.id ?? "campaign"}:${now}:0`,
      campaignId: input.id ?? "",
      fromStatus: null,
      toStatus: "DRAFT",
      changedBy: input.creator,
      changedAt: now,
      reason: "Initial campaign status",
    }],
  };
  campaign.statusHistory[0].campaignId = campaign.id;
  campaign.statusHistory[0].id = `${campaign.id}:${now}:0`;

  // Surface readiness failures at the authoritative creation boundary. When
  // enforcement is requested, blocking issues abort the write with an explicit
  // error so operators can recover by fixing the metadata and retrying.
  if (input.enforceReadiness) {
    assertCampaignReady({
      ...campaign,
      payoutTerms: input.payoutTerms,
      milestones: input.milestones,
      assetSupport: input.assetSupport,
    });
  }

  return persistCampaign(dataSource, campaign);
}

export async function reviewCampaignNonprofitPartner(
  campaignId: string,
  verificationStatus: "VERIFIED" | "REJECTED",
  reviewer: string,
  dataSource: CampaignDataSource = getCampaignDataSource(),
  now = Date.now(),
): Promise<CampaignRecord | null> {
  if (!reviewer.trim()) throw new Error("reviewer is required");
  const campaign = await getCampaign(campaignId, dataSource);
  if (!campaign) return null;
  if (!campaign.nonprofitPartner) throw new Error("Campaign has no nonprofit partner");

  const partner = {
    ...campaign.nonprofitPartner,
    verificationStatus,
    verifiedAt: verificationStatus === "VERIFIED" ? now : undefined,
    verifiedBy: verificationStatus === "VERIFIED" ? reviewer.trim() : undefined,
  };
  const { campaign: saved } = await transactCampaign(
    campaign.id,
    (current) => {
      if (!current) throw new Error(`Campaign ${campaign.id} not found`);
      return {
        campaign: { ...current, nonprofitPartner: partner, updatedAt: now },
        result: undefined,
      };
    },
    dataSource,
    { idempotencyKey: `partner-review:${campaign.id}:${verificationStatus}:${now}` },
  );
  return saved;
}

/**
 * Normalise a free-text attribute for duplicate comparison: trimmed and
 * case-insensitive so accidental near-duplicates are caught (issue #729).
 */
export function normalizeCampaignField(value: string): string {
  return value.trim().toLowerCase();
}

export function detectCampaignLanguage(description?: string): string {
  const text = (description ?? "").trim().toLowerCase();
  if (!text) return "en";
  const markers: Record<string, RegExp> = {
    en: /\b(the|and|for|with|are|this|that)\b/g,
    es: /\b(para|con|una|los|las|del|por)\b/g,
    fr: /\b(avec|pour|dans|une|des|les|est)\b/g,
    de: /\b(und|der|die|das|ist|mit|auf)\b/g,
  };
  let detected = "en"; let detectedScore = 0;
  for (const [language, pattern] of Object.entries(markers)) {
    const score = (text.match(pattern) ?? []).length;
    if (score > detectedScore) { detected = language; detectedScore = score; }
  }
  return detected;
}

export async function autoTranslateCampaignDescription(
  campaign: CampaignRecord,
  targetLanguage: string,
  translator?: (text: string, targetLanguage: string, sourceLanguage?: string) => Promise<string>,
  dataSource = getCampaignDataSource(),
): Promise<CampaignRecord> {
  const sourceLanguage = campaign.language ?? detectCampaignLanguage(campaign.description);
  if (targetLanguage === sourceLanguage) return campaign;
  if (campaign.translations?.[targetLanguage]) return campaign;
  if (!translator) throw new Error("No campaign translator configured");
  const translated = await translator(campaign.description ?? "", targetLanguage, sourceLanguage);
  const { campaign: saved } = await transactCampaign(
    campaign.id,
    (current) => {
      if (!current) throw new Error(`Campaign ${campaign.id} not found`);
      return {
        campaign: {
          ...current,
          language: sourceLanguage,
          translations: {
            ...current.translations,
            [targetLanguage]: translated,
          },
        },
        result: undefined,
      };
    },
    dataSource,
    { idempotencyKey: `translate:${campaign.id}:${targetLanguage}` },
  );
  return saved;
}

export interface CampaignDuplicateLookup {
  creator: string;
  name: string;
  location?: string;
  durationMs?: number;
}

/**
 * Find previously saved campaigns that would be indistinguishable from a new
 * one being created by the same creator (issue #729).
 *
 * A candidate is a duplicate when it shares the creator and a normalised name.
 * `location` only contributes when provided by BOTH the new input and the
 * candidate (an explicit value never matches an absent one). `durationMs`
 * matches only when both sides carry an exact, equal value. Fields absent on
 * both sides are treated as equal, so a bare name match still surfaces
 * accidental double-submissions.
 */
export async function findDuplicateCampaigns(
  input: CampaignDuplicateLookup,
  dataSource = getCampaignDataSource(),
): Promise<CampaignRecord[]> {
  const normalizedName = normalizeCampaignField(input.name);
  const normalizedLocation = input.location !== undefined ? normalizeCampaignField(input.location) : undefined;
  const campaigns = await dataSource.getCampaigns();
  return campaigns.filter((campaign) => {
    if (campaign.creator !== input.creator) return false;
    if (normalizeCampaignField(campaign.name) !== normalizedName) return false;
    if (normalizedLocation !== undefined) {
      if (campaign.location === undefined) return false;
      if (normalizeCampaignField(campaign.location) !== normalizedLocation) return false;
    }
    if (input.durationMs !== undefined) {
      if (campaign.durationMs === undefined) return false;
      if (campaign.durationMs !== input.durationMs) return false;
    }
    return true;
  });
}

/**
 * Paginate and sort campaigns using the shared list contract (issue #59):
 * - page size is clamped to [1, CAMPAIGN_MAX_PAGE_SIZE] (default 20)
 * - ordering is stable: the requested field, then `id` ascending as a
 *   deterministic tie-breaker so pages never overlap or skip records
 * - unknown sort fields fall back to `createdAt` DESC
 */
export async function queryCampaignsPage(
  input: CampaignQueryInput = {},
  dataSource = getCampaignDataSource(),
): Promise<CampaignPage> {
  const filter = input.filter ?? {};
  let campaigns = await dataSource.getCampaigns(input.network);
  campaigns = campaigns.filter((campaign) => {
    if (filter.status && campaign.status !== filter.status) return false;
    if (filter.creator && campaign.creator !== filter.creator) return false;
    if (filter.createdAfter !== undefined && campaign.createdAt < filter.createdAfter) return false;
    if (filter.createdBefore !== undefined && campaign.createdAt > filter.createdBefore) return false;
    if (filter.minGoalAmount && BigInt(campaign.goalAmount) < BigInt(filter.minGoalAmount)) return false;
    if (filter.maxGoalAmount && BigInt(campaign.goalAmount) > BigInt(filter.maxGoalAmount)) return false;
    if (filter.search) {
      const haystack = `${campaign.id} ${campaign.name} ${campaign.description ?? ""} ${campaign.creator} ${campaign.language ?? ""} ${campaign.translations ? Object.values(campaign.translations).join(" ") : ""}`.toLowerCase();
      if (!haystack.includes(filter.search.toLowerCase())) return false;
    }
    return true;
  });

  const field: CampaignSortField = isCampaignSortField(input.sort?.field)
    ? input.sort!.field!
    : "createdAt";
  const sortDirection: SortDirection = input.sort?.direction === "ASC" ? "ASC" : "DESC";
  const direction = sortDirection === "ASC" ? 1 : -1;
  campaigns.sort((a, b) => compareValues(a, b, field) * direction || a.id.localeCompare(b.id));

  const total = campaigns.length;
  const offset = resolveCampaignOffset(input.offset);
  const limit = resolveCampaignPageSize(input.limit);
  const items = campaigns.slice(offset, offset + limit);

  return {
    items,
    pageInfo: {
      limit,
      offset,
      total,
      hasMore: offset + items.length < total,
      sort: { field, direction: sortDirection },
    },
  };
}

/** Backwards-compatible wrapper returning only the page items. */
export async function queryCampaigns(input: CampaignQueryInput = {}, dataSource = getCampaignDataSource()): Promise<CampaignRecord[]> {
  return (await queryCampaignsPage(input, dataSource)).items;
}

const allowedTransitions: Record<CampaignStatus, CampaignStatus[]> = {
  DRAFT: ["PENDING_VERIFICATION", "FAILED"],
  PENDING_VERIFICATION: ["ACTIVE", "FAILED"],
  ACTIVE: ["PAUSED", "COMPLETED", "FAILED"],
  PAUSED: ["ACTIVE", "FAILED"],
  COMPLETED: [],
  FAILED: [],
};

export async function transitionCampaignStatus(
  campaign: CampaignRecord,
  toStatus: CampaignStatus,
  changedBy: string,
  reason: string | undefined,
  dataSource = getCampaignDataSource(),
  now = Date.now(),
): Promise<CampaignRecord> {
  if (campaign.status === toStatus) return campaign;
  if (!allowedTransitions[campaign.status].includes(toStatus)) {
    throw new Error(`Invalid campaign status transition: ${campaign.status} -> ${toStatus}`);
  }

  // Launching a campaign (DRAFT -> PENDING_VERIFICATION) requires the
  // pre-launch readiness checklist to pass. Failures are surfaced explicitly
  // so the creator/operator can fix the metadata and retry.
  if (campaign.status === "DRAFT" && toStatus === "PENDING_VERIFICATION") {
    assertCampaignReady(campaign);
  }

  // The status change and its history entry are committed atomically.
  const { campaign: saved } = await transactCampaign(
    campaign.id,
    (current) => {
      if (!current) throw new Error(`Campaign ${campaign.id} not found`);
      if (current.status === toStatus) return { campaign: current, result: undefined };
      if (!allowedTransitions[current.status].includes(toStatus)) {
        throw new Error(`Invalid campaign status transition: ${current.status} -> ${toStatus}`);
      }
      return {
        campaign: {
          ...current,
          updatedAt: now,
          status: toStatus,
          statusChangedAt: now,
          statusHistory: [...current.statusHistory, {
            id: `${current.id}:${now}:${current.statusHistory.length}`,
            campaignId: current.id,
            fromStatus: current.status,
            toStatus,
            changedBy,
            changedAt: now,
            reason,
          }],
        },
        result: undefined,
      };
    },
    dataSource,
    { idempotencyKey: `status:${campaign.id}:${toStatus}:${now}` },
  );

  if (toStatus === "COMPLETED") {
    void new CampaignWebhookService().campaignCompleted({
      completionId: `${campaign.id}:completed:${now}`,
      campaignId: campaign.id,
      completedAt: new Date(now).toISOString(),
      treeCount: saved.treeCount,
      raisedAmount: saved.raisedAmount,
      goalAmount: saved.goalAmount,
    }).catch((error) => {
      console.error(`[Campaign webhook] Failed to dispatch completion for ${campaign.id}:`, error);
    });

    void campaignImpactNftService.mintCampaignCompletionNFT(campaign.id, { dataSource }).catch((error) => {
      console.error(`[Impact NFT] Failed to auto-mint completion NFT for ${campaign.id}:`, error);
    });
  }

  if (campaign.sponsorCount > 0) {
    if (campaign.status === "PENDING_VERIFICATION" && toStatus === "ACTIVE") {
      pushNotificationService.notifyMilestone(campaign.id, campaign.name, "verification complete", campaign.creator).catch(() => {});
    } else if (toStatus === "COMPLETED") {
      pushNotificationService.notifyMilestone(campaign.id, campaign.name, "campaign finished", campaign.creator).catch(() => {});
    }
  }

  return saved;
}

export async function submitCampaignInsuranceClaim(
  campaignId: string,
  input: CampaignInsuranceClaimInput,
  submittedBy: string,
  dataSource = getCampaignDataSource(),
  now = Date.now(),
): Promise<CampaignRecord> {
  const campaign = await getCampaign(campaignId, dataSource);
  if (!campaign) throw new Error("Campaign not found");
  if (campaign.status !== "FAILED") throw new Error("Only failed campaigns can submit insurance claims");
  if (campaign.creator !== submittedBy) throw new Error("Only the campaign creator can submit an insurance claim");
  if (campaign.insuranceClaim) throw new Error("Insurance claim already submitted for this campaign");
  if (!input.reason || !input.reason.trim()) throw new Error("Insurance claim reason is required");
  if (!input.evidence?.length) throw new Error("At least one proof of failure is required");
  if (!input.evidence.every((evidence) => evidence.url?.trim())) throw new Error("Each proof of failure must include a URL");

  const claim: CampaignInsuranceClaim = {
    id: `${campaign.id}:claim:${now}`,
    campaignId: campaign.id,
    submittedBy,
    submittedAt: now,
    reason: input.reason.trim(),
    evidence: input.evidence.map((evidence) => ({ ...evidence })),
    status: "PENDING",
  };

  // Claim creation is a single transaction so a failed write cannot leave a
  // half-recorded claim behind.
  const { campaign: saved } = await transactCampaign(
    campaign.id,
    (current) => {
      if (!current) throw new Error("Campaign not found");
      if (current.insuranceClaim) throw new Error("Insurance claim already submitted for this campaign");
      return {
        campaign: { ...current, insuranceClaim: claim, updatedAt: now },
        result: undefined,
      };
    },
    dataSource,
    { idempotencyKey: `insurance-claim:${campaign.id}:${now}` },
  );
  return saved;
}

export const requestCampaignInsurancePayout = submitCampaignInsuranceClaim;
export const submitProofOfFailure = submitCampaignInsuranceClaim;

export function csvEscape(value: unknown): string {
  const stringValue = String(value ?? "");
  return /[",\n\r]/.test(stringValue) ? `"${stringValue.replace(/"/g, '""')}"` : stringValue;
}

export function sponsorsToCsv(campaign: CampaignRecord): string {
  const rows = [["sponsor_id", "campaign_id", "address", "amount", "token", "sponsored_at"], ...campaign.sponsors.map((sponsor) => [sponsor.id, sponsor.campaignId, sponsor.address, sponsor.amount, sponsor.token, new Date(sponsor.sponsoredAt).toISOString()])];
  return rows.map((row) => row.map(csvEscape).join(",")).join("\n") + "\n";
}

export function impactReportToCsv(campaign: CampaignRecord): string {
  const rows = [
    ["campaign_id", "campaign_name", "status", "goal_amount", "raised_amount", "sponsor_count", "tree_count", "tree_species", "co2_sequestration", "gps_locations", "created_at", "updated_at"],
    [campaign.id, campaign.name, campaign.status, campaign.goalAmount, campaign.raisedAmount, campaign.sponsorCount, campaign.treeCount, campaign.treeSpecies ?? "", campaign.co2Sequestration ?? "", JSON.stringify(campaign.gpsLocations ?? []), new Date(campaign.createdAt).toISOString(), new Date(campaign.updatedAt).toISOString()],
  ];
  return rows.map((row) => row.map(csvEscape).join(",")).join("\n") + "\n";
}
export function timelineToCsv(campaign: CampaignRecord): string {
  const rows = [["event_id", "from_status", "to_status", "changed_by", "changed_at", "reason"], ...(campaign.statusHistory ?? []).map((entry) => [entry.id, entry.fromStatus ?? "", entry.toStatus, entry.changedBy, new Date(entry.changedAt).toISOString(), entry.reason ?? ""])];
  return rows.map((row) => row.map(csvEscape).join(",")).join("\n") + "\n";
}
export function campaignExportJson(campaign: CampaignRecord): Record<string, unknown> {
  return {
    campaign: { id: campaign.id, name: campaign.name, creator: campaign.creator, status: campaign.status, goalAmount: campaign.goalAmount, raisedAmount: campaign.raisedAmount, treeCount: campaign.treeCount, treeSpecies: campaign.treeSpecies ?? null, co2Sequestration: campaign.co2Sequestration ?? null, gpsLocations: campaign.gpsLocations ?? [], countries: campaign.countries ?? [] },
    sponsors: campaign.sponsors ?? [],
    timeline: campaign.statusHistory ?? [],
    verificationAuditTrail: campaign.verificationAuditTrail ?? [],
    verificationEvidence: campaign.verificationEvidence ?? [],
    exportedAt: new Date().toISOString(),
  };
}
export async function exportCampaignCsv(campaignId: string, report: "sponsors" | "impact" | "timeline" | "full", dataSource = getCampaignDataSource()): Promise<string | null> {
  const campaign = await getCampaign(campaignId, dataSource);
  if (!campaign) return null;
  if (report === "sponsors") return sponsorsToCsv(campaign);
  if (report === "timeline") return timelineToCsv(campaign);
  if (report === "full") return [impactReportToCsv(campaign), sponsorsToCsv(campaign), timelineToCsv(campaign)].join("\n");
  return impactReportToCsv(campaign);
}
export async function exportCampaignJson(campaignId: string, dataSource = getCampaignDataSource()): Promise<Record<string, unknown> | null> {
  const campaign = await getCampaign(campaignId, dataSource);
  return campaign ? campaignExportJson(campaign) : null;
}

export interface CampaignExportDocument {
  campaign: {
    id: string;
    name: string;
    status: CampaignStatus;
    creator: string;
    goalAmount: string;
    raisedAmount: string;
    sponsorCount: number;
    treeCount: number;
    speciesId?: string;
    species?: string;
    location?: string;
    coordinates?: { latitude: number; longitude: number };
    co2SequestrationKg?: string;
    createdAt: string;
    updatedAt: string;
  };
  sponsors: Array<Omit<SponsorRecord, "sponsoredAt"> & { sponsoredAt: string }>;
  timeline: Array<Omit<StatusHistoryEntry, "changedAt"> & { changedAt: string }>;
}

export function campaignToExportDocument(campaign: CampaignRecord): CampaignExportDocument {
  const coordinates = Number.isFinite(campaign.latitude) && Number.isFinite(campaign.longitude)
    ? { latitude: campaign.latitude as number, longitude: campaign.longitude as number }
    : undefined;
  return {
    campaign: {
      id: campaign.id,
      name: campaign.name,
      status: campaign.status,
      creator: campaign.creator,
      goalAmount: campaign.goalAmount,
      raisedAmount: campaign.raisedAmount,
      sponsorCount: campaign.sponsorCount,
      treeCount: campaign.treeCount,
      speciesId: campaign.speciesId,
      species: campaign.species,
      location: campaign.location,
      coordinates,
      co2SequestrationKg: campaign.co2SequestrationKg,
      createdAt: new Date(campaign.createdAt).toISOString(),
      updatedAt: new Date(campaign.updatedAt).toISOString(),
    },
    sponsors: campaign.sponsors.map((sponsor) => ({
      id: sponsor.id,
      campaignId: sponsor.campaignId,
      address: sponsor.address,
      amount: sponsor.amount,
      token: sponsor.token,
      sponsoredAt: new Date(sponsor.sponsoredAt).toISOString(),
    })),
    timeline: campaign.statusHistory.map((entry) => ({
      id: entry.id,
      campaignId: entry.campaignId,
      fromStatus: entry.fromStatus,
      toStatus: entry.toStatus,
      changedBy: entry.changedBy,
      changedAt: new Date(entry.changedAt).toISOString(),
      reason: entry.reason,
    })),
  };
}

export function campaignExportToCsv(document: CampaignExportDocument): string {
  const rows: unknown[][] = [
    ["record_type", "campaign_id", "name", "status", "creator", "goal_amount", "raised_amount", "sponsor_count", "tree_count", "species_id", "species", "location", "latitude", "longitude", "co2_sequestration_kg", "sponsor_id", "sponsor_address", "sponsor_amount", "sponsor_token", "sponsored_at", "timeline_id", "from_status", "to_status", "changed_by", "changed_at", "reason"],
    ["campaign", document.campaign.id, document.campaign.name, document.campaign.status, document.campaign.creator, document.campaign.goalAmount, document.campaign.raisedAmount, document.campaign.sponsorCount, document.campaign.treeCount, document.campaign.speciesId, document.campaign.species, document.campaign.location, document.campaign.coordinates?.latitude, document.campaign.coordinates?.longitude, document.campaign.co2SequestrationKg],
    ...document.sponsors.map((sponsor) => ["sponsor", document.campaign.id, "", "", "", "", "", "", "", "", "", "", "", "", "", sponsor.id, sponsor.address, sponsor.amount, sponsor.token, sponsor.sponsoredAt]),
    ...document.timeline.map((entry) => ["timeline", document.campaign.id, "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", entry.id, entry.fromStatus, entry.toStatus, entry.changedBy, entry.changedAt, entry.reason]),
  ];
  return rows.map((row) => row.map(csvEscape).join(",")).join("\n") + "\n";
}

export async function exportCampaign(campaignId: string, format: "csv" | "json", dataSource = getCampaignDataSource()): Promise<{ document: CampaignExportDocument; body: string } | null> {
  const campaign = await getCampaign(campaignId, dataSource);
  if (!campaign) return null;
  const document = campaignToExportDocument(campaign);
  return { document, body: format === "json" ? JSON.stringify(document, null, 2) : campaignExportToCsv(document) };
}

/* ------------------------------------------------------------------------- *
 * Asynchronous campaign export jobs (issue #228)
 *
 * Large exports are processed as bounded background jobs so a request never
 * blocks on an unbounded read. The job record is the authoritative state:
 * status, progress, attempts and expiry are all enforced at this service
 * boundary. Artifacts are only handed out to the requester (or an admin) and
 * only while the job is SUCCEEDED and unexpired.
 * ------------------------------------------------------------------------- */

export type CampaignExportFormat = "csv" | "json";

export type CampaignExportJobStatus = "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "EXPIRED";

export interface CampaignExportPayloadV1 {
  campaignId: string;
  format: CampaignExportFormat;
}

export interface CampaignExportJob {
  id: string;
  /**
   * Optional for legacy jobs. The top-level campaignId and format remain
   * readable by older workers during rolling deploys and rollback.
   */
  payloadVersion?: number;
  payload?: CampaignExportPayloadV1;
  campaignId: string;
  requesterId: string;
  format: CampaignExportFormat;
  status: CampaignExportJobStatus;
  /** Completion percentage in the inclusive range [0, 100]. */
  progress: number;
  /** Number of processing attempts started so far. */
  attempts: number;
  /** Number of sponsors processed across bounded work units. */
  processedSponsors?: number;
  maxAttempts: number;
  createdAt: number;
  updatedAt: number;
  /** Absolute timestamp after which the artifact is no longer retrievable. */
  expiresAt: number;
  /** Key identifying the stored artifact once the job succeeds. */
  artifactKey?: string;
  /** Explicit failure reason when `status` is FAILED. */
  error?: string;
}

export interface CampaignExportJobStore {
  save(job: CampaignExportJob): Promise<CampaignExportJob>;
  get(jobId: string): Promise<CampaignExportJob | null>;
  saveArtifact(artifactKey: string, body: string): Promise<void>;
  getArtifact(artifactKey: string): Promise<string | null>;
}

export class InMemoryCampaignExportJobStore implements CampaignExportJobStore {
  private jobs = new Map<string, CampaignExportJob>();
  private artifacts = new Map<string, string>();

  async save(job: CampaignExportJob): Promise<CampaignExportJob> {
    const stored = { ...job };
    this.jobs.set(job.id, stored);
    return { ...stored };
  }

  async get(jobId: string): Promise<CampaignExportJob | null> {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : null;
  }

  async saveArtifact(artifactKey: string, body: string): Promise<void> {
    this.artifacts.set(artifactKey, body);
  }

  async getArtifact(artifactKey: string): Promise<string | null> {
    return this.artifacts.get(artifactKey) ?? null;
  }
}

export interface CampaignExportJobOptions {
  /** Lifetime of the artifact after the job is created. */
  ttlMs?: number;
  /** Maximum processing attempts before the job is marked FAILED. */
  maxAttempts?: number;
  /** Maximum number of sponsors processed per bounded work unit. */
  batchSize?: number;
}

export const CAMPAIGN_EXPORT_DEFAULT_TTL_MS = 60 * 60 * 1000;
export const CAMPAIGN_EXPORT_DEFAULT_MAX_ATTEMPTS = 3;
export const CAMPAIGN_EXPORT_DEFAULT_BATCH_SIZE = 100;

let defaultExportJobStore: CampaignExportJobStore | undefined;

export function getCampaignExportJobStore(): CampaignExportJobStore {
  return (defaultExportJobStore ??= new InMemoryCampaignExportJobStore());
}

export function setCampaignExportJobStore(store: CampaignExportJobStore): void {
  defaultExportJobStore = store;
}

export class CampaignExportJobError extends Error {
  constructor(
    message: string,
    readonly code:
      | "NOT_FOUND"
      | "FORBIDDEN"
      | "EXPIRED"
      | "NOT_READY"
      | "FAILED"
      | "ATTEMPTS_EXHAUSTED"
      | "INCOMPATIBLE_PAYLOAD"
      | "INVALID_STATE",
  ) {
    super(message);
    this.name = "CampaignExportJobError";
  }
}

/**
 * Reads both legacy flattened job records and the versioned payload envelope.
 * New fields are additive so pre-existing workers can keep consuming v1 jobs.
 */
export function decodeCampaignExportPayload(
  job: CampaignExportJob
): CampaignExportPayloadV1 {
  if (job.payloadVersion === undefined) {
    if (
      typeof job.campaignId !== "string" ||
      !job.campaignId.trim() ||
      (job.format !== "csv" && job.format !== "json")
    ) {
      throw new CampaignExportJobError(
        "Legacy export job payload is invalid",
        "INVALID_STATE"
      );
    }
    return { campaignId: job.campaignId, format: job.format };
  }
  if (job.payloadVersion !== 1) {
    throw new CampaignExportJobError(
      `Unsupported export payload version ${job.payloadVersion}`,
      "INCOMPATIBLE_PAYLOAD"
    );
  }

  const payload = job.payload;
  if (
    !payload ||
    typeof payload.campaignId !== "string" ||
    !payload.campaignId.trim() ||
    (payload.format !== "csv" && payload.format !== "json") ||
    payload.campaignId !== job.campaignId ||
    payload.format !== job.format
  ) {
    throw new CampaignExportJobError(
      "Export job v1 payload is invalid or conflicts with legacy fields",
      "INVALID_STATE"
    );
  }
  return payload;
}

function isExportJobExpired(job: CampaignExportJob, now: number): boolean {
  return now >= job.expiresAt;
}

/** Mark a job EXPIRED once its artifact lifetime has elapsed. */
function expireIfNeeded(job: CampaignExportJob, now: number): CampaignExportJob {
  if (job.status === "EXPIRED") return job;
  if (job.status !== "SUCCEEDED" && job.status !== "FAILED") return job;
  if (!isExportJobExpired(job, now)) return job;
  return { ...job, status: "EXPIRED", updatedAt: now };
}

/** Enqueue a bounded asynchronous export job for a campaign. */
export async function enqueueExport(
  campaignId: string,
  requesterId: string,
  format: CampaignExportFormat = "csv",
  options: CampaignExportJobOptions = {},
  store: CampaignExportJobStore = getCampaignExportJobStore(),
  now = Date.now(),
): Promise<CampaignExportJob> {
  if (!requesterId.trim()) throw new CampaignExportJobError("requesterId is required", "FORBIDDEN");
  const ttlMs = options.ttlMs ?? CAMPAIGN_EXPORT_DEFAULT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new CampaignExportJobError("ttlMs must be a positive number", "INVALID_STATE");
  }
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? CAMPAIGN_EXPORT_DEFAULT_MAX_ATTEMPTS));
  const job: CampaignExportJob = {
    id: crypto.randomUUID(),
    payloadVersion: 1,
    payload: { campaignId, format },
    campaignId,
    requesterId,
    format,
    status: "QUEUED",
    progress: 0,
    attempts: 0,
    maxAttempts,
    createdAt: now,
    updatedAt: now,
    expiresAt: now + ttlMs,
  };
  return store.save(job);
}

/** Read a job's status. Only the requester (or an admin) may observe it. */
export async function getExportJob(
  jobId: string,
  requesterId: string,
  store: CampaignExportJobStore = getCampaignExportJobStore(),
  now = Date.now(),
  isAdmin = false,
): Promise<CampaignExportJob> {
  const job = await store.get(jobId);
  if (!job) throw new CampaignExportJobError(`Export job ${jobId} not found`, "NOT_FOUND");
  if (!isAdmin && job.requesterId !== requesterId) {
    throw new CampaignExportJobError("Not authorized to view this export job", "FORBIDDEN");
  }
  const effective = expireIfNeeded(job, now);
  if (effective !== job) return store.save(effective);
  return effective;
}

/**
 * Process one bounded unit of work for an export job.
 *
 * Each call starts (or resumes) an attempt, advances progress by at most
 * `batchSize` sponsors, and commits the artifact once complete. Attempts are
 * capped at `maxAttempts`; once exhausted the job is marked FAILED with an
 * explicit error. Expired jobs are never processed.
 */
export async function runExportJob(
  jobId: string,
  dataSource: CampaignDataSource = getCampaignDataSource(),
  store: CampaignExportJobStore = getCampaignExportJobStore(),
  options: CampaignExportJobOptions = {},
  now = Date.now(),
): Promise<CampaignExportJob> {
  const job = await store.get(jobId);
  if (!job) throw new CampaignExportJobError(`Export job ${jobId} not found`, "NOT_FOUND");

  const payload = decodeCampaignExportPayload(job);
  const effective = expireIfNeeded(job, now);
  if (effective.status === "EXPIRED") {
    if (effective !== job) await store.save(effective);
    throw new CampaignExportJobError(`Export job ${jobId} has expired`, "EXPIRED");
  }
  if (effective.status === "SUCCEEDED") return effective;
  if (effective.status === "FAILED") {
    throw new CampaignExportJobError(effective.error ?? `Export job ${jobId} failed`, "FAILED");
  }
  if (effective.status === "QUEUED" && effective.attempts >= effective.maxAttempts) {
    const failed: CampaignExportJob = {
      ...effective,
      status: "FAILED",
      error: `Export job exceeded ${effective.maxAttempts} attempts`,
      updatedAt: now,
    };
    await store.save(failed);
    throw new CampaignExportJobError(failed.error!, "ATTEMPTS_EXHAUSTED");
  }

  const batchSize = Math.max(1, Math.floor(options.batchSize ?? CAMPAIGN_EXPORT_DEFAULT_BATCH_SIZE));
  const attempts = effective.status === "RUNNING"
    ? effective.attempts
    : effective.attempts + 1;
  const running: CampaignExportJob = {
    ...effective,
    status: "RUNNING",
    attempts,
    updatedAt: now,
  };
  await store.save(running);

  try {
    const campaign = await getCampaign(payload.campaignId, dataSource);
    if (!campaign) {
      const failed: CampaignExportJob = {
        ...running,
        status: "FAILED",
        error: `Campaign ${payload.campaignId} not found`,
        updatedAt: now,
      };
      await store.save(failed);
      throw new CampaignExportJobError(failed.error!, "FAILED");
    }

    const document = campaignToExportDocument(campaign);
    const total = Math.max(1, document.sponsors.length);
    const processed = Math.min(
      total,
      (running.processedSponsors ?? 0) + batchSize
    );
    const progress = Math.min(100, Math.round((processed / total) * 100));

    if (processed < total) {
      // Bounded work: persist partial progress and let the caller resume.
      return store.save({
        ...running,
        processedSponsors: processed,
        progress,
        updatedAt: now,
      });
    }

    const body = payload.format === "json"
      ? JSON.stringify(document, null, 2)
      : campaignExportToCsv(document);
    const artifactKey = `campaign-export:${running.id}`;
    await store.saveArtifact(artifactKey, body);
    return store.save({
      ...running,
      status: "SUCCEEDED",
      processedSponsors: processed,
      progress: 100,
      artifactKey,
      updatedAt: now,
    });
  } catch (error) {
    if (error instanceof CampaignExportJobError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const failed: CampaignExportJob = {
      ...running,
      status: running.attempts >= running.maxAttempts ? "FAILED" : "QUEUED",
      error: message,
      updatedAt: now,
    };
    await store.save(failed);
    throw new CampaignExportJobError(message, "FAILED");
  }
}

/**
 * Drains a fixed snapshot of job IDs before deployment shutdown. Jobs added
 * after the snapshot remain queued for the next worker; incompatible payloads
 * are left untouched so rollback does not destroy pending work.
 */
export async function drainExportJobs(
  jobIds: readonly string[],
  dataSource: CampaignDataSource = getCampaignDataSource(),
  store: CampaignExportJobStore = getCampaignExportJobStore(),
  options: CampaignExportJobOptions = {},
  now = Date.now(),
): Promise<CampaignExportJob[]> {
  const drained: CampaignExportJob[] = [];
  for (const jobId of jobIds) {
    let job = await store.get(jobId);
    if (!job) throw new CampaignExportJobError(`Export job ${jobId} not found`, "NOT_FOUND");
    while (job.status === "QUEUED" || job.status === "RUNNING") {
      job = await runExportJob(jobId, dataSource, store, options, now);
    }
    drained.push(job);
  }
  return drained;
}

/**
 * Retrieve the artifact for a completed export job.
 *
 * Enforces ownership (requester or admin), expiry, and readiness at the
 * authoritative boundary before returning the stored body.
 */
export async function getExportArtifact(
  jobId: string,
  requesterId: string,
  store: CampaignExportJobStore = getCampaignExportJobStore(),
  now = Date.now(),
  isAdmin = false,
): Promise<string> {
  const job = await getExportJob(jobId, requesterId, store, now, isAdmin);
  if (job.status === "EXPIRED") {
    throw new CampaignExportJobError(`Export job ${jobId} has expired`, "EXPIRED");
  }
  if (job.status === "FAILED") {
    throw new CampaignExportJobError(job.error ?? `Export job ${jobId} failed`, "FAILED");
  }
  if (job.status !== "SUCCEEDED" || !job.artifactKey) {
    throw new CampaignExportJobError(`Export job ${jobId} is not ready`, "NOT_READY");
  }
  const body = await store.getArtifact(job.artifactKey);
  if (body === null) {
    throw new CampaignExportJobError(`Export artifact for ${jobId} is unavailable`, "NOT_FOUND");
  }
  return body;
}

export function calculateCampaignCarbonCredits(campaign: Partial<CampaignRecord> = {}): bigint {
  const baseCredits = BigInt(campaign.treeCount ?? 0);
  const uniqueCountries = new Set(campaign.countries ?? []);
  if (uniqueCountries.size > 1) {
    return (baseCredits * 12n) / 10n;
  }
  return baseCredits;
}

export async function getCampaignCarbonCertificates(campaignId: string, dataSource = getCampaignDataSource()): Promise<CampaignCarbonCertificate[]> {
  const campaign = await getCampaign(campaignId, dataSource);
  return campaign?.carbonCertificates ?? [];
}

export async function getCarbonCreditCertificate(certificateId: string, dataSource = getCampaignDataSource()): Promise<CampaignCarbonCertificate | null> {
  const campaigns = await dataSource.getCampaigns();
  for (const campaign of campaigns) {
    const certificate = campaign.carbonCertificates?.find((item) => item.id === certificateId);
    if (certificate) return certificate;
  }
  return null;
}

export async function issueCampaignCarbonCertificates(
  campaign: CampaignRecord,
  dataSource = getCampaignDataSource(),
  now = Date.now(),
): Promise<CampaignRecord> {
  const existingCertificates = campaign.carbonCertificates ?? [];
  const existingSponsorIds = new Set(existingCertificates.map((certificate) => certificate.sponsorId));
  const newSponsors = (campaign.sponsors ?? []).filter((sponsor) => !existingSponsorIds.has(sponsor.id));
  const totalCredits = calculateCampaignCarbonCredits(campaign);
  const issuedCredits = existingCertificates.reduce((total, certificate) => total + BigInt(certificate.amount), 0n);
  const remainingCredits = totalCredits - issuedCredits;
  if (remainingCredits <= 0n || newSponsors.length === 0) return campaign;
  const totalFunded = newSponsors.reduce((total, sponsor) => total + BigInt(sponsor.amount), 0n);
  let allocated = 0n;
  const certificates: CampaignCarbonCertificate[] = newSponsors.map((sponsor, index) => {
    const amount = index === newSponsors.length - 1
      ? remainingCredits - allocated
      : totalFunded > 0n
        ? (remainingCredits * BigInt(sponsor.amount)) / totalFunded
        : 0n;
    allocated += amount;
    return {
      id: `${campaign.id}:credit:${sponsor.id}:${now}`,
      campaignId: campaign.id,
      sponsorId: sponsor.id,
      ownerAddress: sponsor.address,
      amount: amount.toString(),
      status: "issued",
      issuedAt: now,
      updatedAt: now,
    };
  });
  const { campaign: saved } = await transactCampaign(
    campaign.id,
    (current) => {
      if (!current) throw new Error(`Campaign ${campaign.id} not found`);
      return {
        campaign: {
          ...current,
          carbonCertificates: [...(current.carbonCertificates ?? []), ...certificates],
          updatedAt: now,
        },
        result: undefined,
      };
    },
    dataSource,
    { idempotencyKey: `issue-credits:${campaign.id}:${now}` },
  );
  return saved;
}

export async function listCarbonCreditCertificate(
  certificateId: string,
  price: string,
  priceToken = "USDC",
  dataSource = getCampaignDataSource(),
  now = Date.now(),
): Promise<CampaignCarbonCertificate | null> {
  const campaigns = await dataSource.getCampaigns();
  for (const campaign of campaigns) {
    const certificates = campaign.carbonCertificates ?? [];
    const certificate = certificates.find((item) => item.id === certificateId && item.status !== "retired");
    if (!certificate) continue;
    const updatedCertificate: CampaignCarbonCertificate = {
      ...certificate,
      status: "listed",
      price,
      priceToken,
      listedAt: now,
      updatedAt: now,
    };
    await transactCampaign(
      campaign.id,
      (current) => {
        if (!current) throw new Error(`Campaign ${campaign.id} not found`);
        return {
          campaign: {
            ...current,
            carbonCertificates: (current.carbonCertificates ?? []).map((item) =>
              item.id === certificateId ? updatedCertificate : item,
            ),
            updatedAt: now,
          },
          result: undefined,
        };
      },
      dataSource,
      { idempotencyKey: `list-credit:${certificateId}:${now}` },
    );
    return updatedCertificate;
  }
  return null;
}

export async function transferCarbonCreditCertificate(
  certificateId: string,
  toAddress: string,
  dataSource = getCampaignDataSource(),
  now = Date.now(),
): Promise<CampaignCarbonCertificate | null> {
  const campaigns = await dataSource.getCampaigns();
  for (const campaign of campaigns) {
    const certificates = campaign.carbonCertificates ?? [];
    const certificate = certificates.find((item) => item.id === certificateId);
    if (!certificate) continue;
    if (certificate.status === "retired") throw new Error("Retired carbon credit certificates cannot be transferred");
    const updatedCertificate: CampaignCarbonCertificate = {
      ...certificate,
      ownerAddress: toAddress,
      status: "transferred",
      updatedAt: now,
    };
    await transactCampaign(
      campaign.id,
      (current) => {
        if (!current) throw new Error(`Campaign ${campaign.id} not found`);
        return {
          campaign: {
            ...current,
            carbonCertificates: (current.carbonCertificates ?? []).map((item) =>
              item.id === certificateId ? updatedCertificate : item,
            ),
            updatedAt: now,
          },
          result: undefined,
        };
      },
      dataSource,
      { idempotencyKey: `transfer-credit:${certificateId}:${toAddress}:${now}` },
    );
    return updatedCertificate;
  }
  return null;
}

/**
 * Apply an authoritative chain correction to a campaign's totals.
 *
 * Chain reorgs and reconciliation jobs can revise the on-chain raised amount,
 * sponsor count, or tree count after the fact. Any such correction must
 * invalidate the cached metrics so subsequent reads observe the corrected
 * totals rather than a stale snapshot. Returns the updated campaign, or
 * `null` when the campaign is unknown.
 */
export async function applyCampaignChainCorrection(
  campaignId: string,
  correction: {
    raisedAmount?: string;
    sponsorCount?: number;
    treeCount?: number;
    co2Sequestration?: string;
  },
  dataSource: CampaignDataSource = getCampaignDataSource(),
  now = Date.now(),
): Promise<CampaignRecord | null> {
  const campaign = await getCampaign(campaignId, dataSource);
  if (!campaign) return null;
  const corrected: CampaignRecord = {
    ...campaign,
    raisedAmount: correction.raisedAmount ?? campaign.raisedAmount,
    sponsorCount: correction.sponsorCount ?? campaign.sponsorCount,
    treeCount: correction.treeCount ?? campaign.treeCount,
    co2Sequestration: correction.co2Sequestration ?? campaign.co2Sequestration,
    updatedAt: now,
  };
  return persistCampaign(dataSource, corrected);
}

/**
 * Update mutable campaign metadata and re-run the readiness checklist.
 *
 * When `enforceReadiness` is set, blocking readiness issues abort the update
 * before any write occurs, leaving the committed record untouched so the
 * caller can correct the input and retry. Returns `null` when the campaign is
 * unknown.
 */
export async function updateCampaignMetadata(
  campaignId: string,
  patch: Partial<CreateCampaignInput>,
  dataSource: CampaignDataSource = getCampaignDataSource(),
  now = Date.now(),
): Promise<{ campaign: CampaignRecord; readiness: CampaignReadinessReport } | null> {
  const campaign = await getCampaign(campaignId, dataSource);
  if (!campaign) return null;
  const next: CampaignRecord = {
    ...campaign,
    name: patch.name ?? campaign.name,
    description: patch.description ?? campaign.description,
    location: patch.location ?? campaign.location,
    countries: patch.countries ?? campaign.countries,
    speciesTags: patch.speciesTags ?? campaign.speciesTags,
    region: patch.region ?? campaign.region,
    treeSpecies: patch.treeSpecies ?? campaign.treeSpecies,
    species: patch.species ?? campaign.species,
    treeCount: patch.treeCount ?? campaign.treeCount,
    co2SequestrationKg: patch.co2SequestrationKg ?? campaign.co2SequestrationKg,
    goalAmount: patch.goalAmount ?? campaign.goalAmount,
    network: patch.network ?? campaign.network,
    updatedAt: now,
  };
  const readiness = evaluateCampaignReadiness({
    ...next,
    payoutTerms: patch.payoutTerms,
    milestones: patch.milestones,
    assetSupport: patch.assetSupport,
  });
  if (patch.enforceReadiness && !readiness.ready) {
    assertCampaignReady({
      ...next,
      payoutTerms: patch.payoutTerms,
      milestones: patch.milestones,
      assetSupport: patch.assetSupport,
    });
  }
  const saved = await persistCampaign(dataSource, next);
  return { campaign: saved, readiness };
}
