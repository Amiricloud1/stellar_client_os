import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import {
  assertReplayApprovalValid,
  buildReplayDispatch,
  buildReplayPreview,
  createReplayApproval,
  createReplayAuditRecord,
  WebhookReplayError,
  WebhookReplayRateLimiter,
  type ReplayApproval,
  type ReplayDispatch,
  type ReplayOperator,
  type ReplayPreview,
  type WebhookReplayAuditRecord,
  type WebhookReplayDelivery,
} from "@/lib/webhook-replay";

/**
 * Webhook delivery replay service (issue #386).
 *
 * Orchestrates the approval gate, redacted preview, rate limiting, idempotent
 * dispatch and audit trail on top of a durable {@link WebhookReplayStore}.
 * The service is the authoritative boundary: callers cannot bypass the reason,
 * scope, retention, destination-change or single-use approval checks.
 */

export interface WebhookReplayStore {
  getDelivery(subscriptionId: string, deliveryId: string): Promise<WebhookReplayDelivery | null>;
  /** Current destination URL for the subscription, or null when it no longer exists. */
  getSubscriptionDestination(subscriptionId: string): Promise<string | null>;
  saveApproval(approval: ReplayApproval): Promise<void>;
  getApproval(approvalId: string): Promise<ReplayApproval | null>;
  markApprovalUsed(approvalId: string, usedAt: string): Promise<void>;
  appendAudit(record: WebhookReplayAuditRecord): Promise<void>;
  getAuditRecords(): Promise<WebhookReplayAuditRecord[]>;
  findAuditByApproval(approvalId: string): Promise<WebhookReplayAuditRecord | null>;
}

export interface InMemoryWebhookReplayStoreSeed {
  deliveries?: WebhookReplayDelivery[];
  destinations?: Record<string, string | null>;
  approvals?: ReplayApproval[];
  audit?: WebhookReplayAuditRecord[];
}

/** Deterministic in-memory store for tests and local tooling. */
export class InMemoryWebhookReplayStore implements WebhookReplayStore {
  private readonly deliveries: WebhookReplayDelivery[];
  private readonly destinations = new Map<string, string | null>();
  private readonly approvals = new Map<string, ReplayApproval>();
  private readonly audit: WebhookReplayAuditRecord[] = [];

  constructor(seed: InMemoryWebhookReplayStoreSeed = {}) {
    this.deliveries = [...(seed.deliveries ?? [])];
    for (const [subscriptionId, url] of Object.entries(seed.destinations ?? {})) {
      this.destinations.set(subscriptionId, url);
    }
    for (const approval of seed.approvals ?? []) {
      this.approvals.set(approval.approvalId, { ...approval });
    }
    if (seed.audit) {
      this.audit.push(...seed.audit.map((record) => ({ ...record })));
    }
  }

  async getDelivery(
    subscriptionId: string,
    deliveryId: string,
  ): Promise<WebhookReplayDelivery | null> {
    return (
      this.deliveries.find(
        (delivery) =>
          delivery.subscriptionId === subscriptionId && delivery.deliveryId === deliveryId,
      ) ?? null
    );
  }

  async getSubscriptionDestination(subscriptionId: string): Promise<string | null> {
    return this.destinations.has(subscriptionId)
      ? this.destinations.get(subscriptionId) ?? null
      : null;
  }

  /** Test helper: mutate the current destination for a subscription. */
  setSubscriptionDestination(subscriptionId: string, url: string | null): void {
    this.destinations.set(subscriptionId, url);
  }

  async saveApproval(approval: ReplayApproval): Promise<void> {
    this.approvals.set(approval.approvalId, { ...approval });
  }

  async getApproval(approvalId: string): Promise<ReplayApproval | null> {
    const approval = this.approvals.get(approvalId);
    return approval ? { ...approval } : null;
  }

  async markApprovalUsed(approvalId: string, usedAt: string): Promise<void> {
    const approval = this.approvals.get(approvalId);
    if (approval) {
      this.approvals.set(approvalId, { ...approval, usedAt });
    }
  }

  async appendAudit(record: WebhookReplayAuditRecord): Promise<void> {
    this.audit.push({ ...record });
  }

  async getAuditRecords(): Promise<WebhookReplayAuditRecord[]> {
    return this.audit.map((record) => ({ ...record }));
  }

  async findAuditByApproval(approvalId: string): Promise<WebhookReplayAuditRecord | null> {
    return this.audit.find((record) => record.approvalId === approvalId) ?? null;
  }
}

export interface FileWebhookReplayStoreOptions {
  deliveriesPath?: string;
  approvalsPath?: string;
  auditPath?: string;
  /** Existing webhook subscription store read to detect destination changes. */
  subscriptionsPath?: string;
}

interface StoredSubscriptionRecord {
  id: string;
  url: string;
}

/** Durable JSON-file store used by the replay API route. */
export class FileWebhookReplayStore implements WebhookReplayStore {
  private readonly deliveriesPath: string;
  private readonly approvalsPath: string;
  private readonly auditPath: string;
  private readonly subscriptionsPath: string;

  constructor(options: FileWebhookReplayStoreOptions = {}) {
    const dataDir = path.join(process.cwd(), "data");
    this.deliveriesPath =
      options.deliveriesPath ?? path.join(dataDir, "webhook_replay_deliveries.json");
    this.approvalsPath =
      options.approvalsPath ?? path.join(dataDir, "webhook_replay_approvals.json");
    this.auditPath = options.auditPath ?? path.join(dataDir, "webhook_replay_audit.json");
    this.subscriptionsPath =
      options.subscriptionsPath ?? path.join(dataDir, "webhook_subscriptions.json");
  }

  private async readArray<T>(filePath: string): Promise<T[]> {
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch (error: unknown) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      throw error;
    }
  }

  private async writeArray(filePath: string, items: unknown[]): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tempPath, JSON.stringify(items, null, 2), "utf-8");
      await fs.rename(tempPath, filePath);
    } catch (error) {
      try {
        await fs.unlink(tempPath);
      } catch {}
      throw error;
    }
  }

  async getDelivery(
    subscriptionId: string,
    deliveryId: string,
  ): Promise<WebhookReplayDelivery | null> {
    const deliveries = await this.readArray<WebhookReplayDelivery>(this.deliveriesPath);
    return (
      deliveries.find(
        (delivery) =>
          delivery.subscriptionId === subscriptionId && delivery.deliveryId === deliveryId,
      ) ?? null
    );
  }

  async getSubscriptionDestination(subscriptionId: string): Promise<string | null> {
    const subscriptions = await this.readArray<StoredSubscriptionRecord>(this.subscriptionsPath);
    return subscriptions.find((subscription) => subscription.id === subscriptionId)?.url ?? null;
  }

  async saveApproval(approval: ReplayApproval): Promise<void> {
    const approvals = await this.readArray<ReplayApproval>(this.approvalsPath);
    const index = approvals.findIndex((existing) => existing.approvalId === approval.approvalId);
    if (index === -1) approvals.push(approval);
    else approvals[index] = approval;
    await this.writeArray(this.approvalsPath, approvals);
  }

  async getApproval(approvalId: string): Promise<ReplayApproval | null> {
    const approvals = await this.readArray<ReplayApproval>(this.approvalsPath);
    return approvals.find((approval) => approval.approvalId === approvalId) ?? null;
  }

  async markApprovalUsed(approvalId: string, usedAt: string): Promise<void> {
    const approvals = await this.readArray<ReplayApproval>(this.approvalsPath);
    const updated = approvals.map((approval) =>
      approval.approvalId === approvalId ? { ...approval, usedAt } : approval,
    );
    await this.writeArray(this.approvalsPath, updated);
  }

  async appendAudit(record: WebhookReplayAuditRecord): Promise<void> {
    const audit = await this.readArray<WebhookReplayAuditRecord>(this.auditPath);
    audit.push(record);
    await this.writeArray(this.auditPath, audit);
  }

  async getAuditRecords(): Promise<WebhookReplayAuditRecord[]> {
    return this.readArray<WebhookReplayAuditRecord>(this.auditPath);
  }

  async findAuditByApproval(approvalId: string): Promise<WebhookReplayAuditRecord | null> {
    const audit = await this.readArray<WebhookReplayAuditRecord>(this.auditPath);
    return audit.find((record) => record.approvalId === approvalId) ?? null;
  }
}

export type WebhookReplayDispatcher = (dispatch: ReplayDispatch) => Promise<void>;

/** Default dispatcher: POSTs the preserved signed payload to the destination. */
export async function defaultWebhookReplayDispatcher(dispatch: ReplayDispatch): Promise<void> {
  const body = JSON.stringify({
    id: dispatch.deliveryId,
    event: dispatch.event,
    timestamp: dispatch.signatureTimestamp,
    payload: dispatch.payload,
  });
  const response = await fetch(dispatch.destinationUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Webhook-Timestamp": String(dispatch.signatureTimestamp),
      "X-Webhook-Signature": dispatch.signature,
      "X-Webhook-Signature-Version": dispatch.signatureVersion,
      "X-Webhook-Event": dispatch.event,
      "X-Webhook-Delivery-Id": dispatch.deliveryId,
    },
    body,
  });
  if (!response.ok) {
    throw new Error(`Webhook destination responded with HTTP ${response.status}`);
  }
}

export interface WebhookReplayServiceOptions {
  store: WebhookReplayStore;
  dispatcher?: WebhookReplayDispatcher;
  rateLimiter?: WebhookReplayRateLimiter;
  now?: () => number;
  approvalTtlMs?: number;
}

export interface RequestReplayInput {
  subscriptionId: string;
  deliveryId: string;
  reason: string;
  operator: ReplayOperator;
}

export interface ExecuteReplayInput extends RequestReplayInput {
  approvalId: string;
}

export interface ReplayRequestResult {
  preview: ReplayPreview;
  approval: ReplayApproval;
}

export class WebhookReplayService {
  private readonly store: WebhookReplayStore;
  private readonly dispatcher: WebhookReplayDispatcher;
  private readonly rateLimiter: WebhookReplayRateLimiter;
  private readonly now: () => number;
  private readonly approvalTtlMs?: number;
  private readonly inFlightReplays = new Set<string>();

  constructor(options: WebhookReplayServiceOptions) {
    this.store = options.store;
    this.dispatcher = options.dispatcher ?? defaultWebhookReplayDispatcher;
    this.rateLimiter = options.rateLimiter ?? new WebhookReplayRateLimiter();
    this.now = options.now ?? Date.now;
    this.approvalTtlMs = options.approvalTtlMs;
  }

  /**
   * Validate the request and create a single-use approval plus the redacted
   * payload preview the operator must review before executing the replay.
   */
  async requestReplay(input: RequestReplayInput): Promise<ReplayRequestResult> {
    const now = this.now();
    const delivery = await this.store.getDelivery(input.subscriptionId, input.deliveryId);
    if (!delivery) {
      throw new WebhookReplayError(
        "DELIVERY_NOT_FOUND",
        `No stored delivery ${input.deliveryId} for subscription ${input.subscriptionId}`,
      );
    }

    const approval = createReplayApproval({
      delivery,
      operator: input.operator,
      reason: input.reason,
      now,
      ttlMs: this.approvalTtlMs,
    });
    const preview = buildReplayPreview(delivery, approval.reason, now);
    await this.store.saveApproval(approval);
    return { preview, approval };
  }

  /**
   * Execute an approved replay. Preserves the original delivery identity,
   * payload signature and idempotency key, enforces rate limits, and appends
   * exactly one audit record per attempt (including failures).
   */
  async executeReplay(input: ExecuteReplayInput): Promise<WebhookReplayAuditRecord> {
    const now = this.now();
    const delivery = await this.store.getDelivery(input.subscriptionId, input.deliveryId);
    if (!delivery) {
      throw new WebhookReplayError(
        "DELIVERY_NOT_FOUND",
        `No stored delivery ${input.deliveryId} for subscription ${input.subscriptionId}`,
      );
    }

    const approval = await this.store.getApproval(input.approvalId);
    const currentDestination = await this.store.getSubscriptionDestination(
      delivery.subscriptionId,
    );
    assertReplayApprovalValid({
      approval,
      delivery,
      operator: input.operator,
      reason: input.reason,
      currentDestinationUrl: currentDestination,
      now,
    });

    const inFlightKey = `${delivery.subscriptionId}:${delivery.deliveryId}`;
    if (this.inFlightReplays.has(inFlightKey)) {
      throw new WebhookReplayError(
        "DUPLICATE_REPLAY",
        "A replay for this delivery is already in progress",
      );
    }
    this.inFlightReplays.add(inFlightKey);

    try {
      const existing = await this.store.findAuditByApproval(approval!.approvalId);
      if (existing) {
        throw new WebhookReplayError(
          "DUPLICATE_REPLAY",
          "This replay approval has already been executed",
        );
      }

      this.rateLimiter.consume(
        `${input.operator.operatorId.trim()}:${delivery.subscriptionId}`,
        now,
      );

      const usedAt = new Date(now).toISOString();
      await this.store.markApprovalUsed(approval!.approvalId, usedAt);

      let outcome: "delivered" | "failed" = "delivered";
      let error: unknown;
      try {
        await this.dispatcher(buildReplayDispatch(delivery));
      } catch (dispatchError) {
        outcome = "failed";
        error = dispatchError;
      }

      const record = createReplayAuditRecord({
        approval: { ...approval!, usedAt },
        delivery,
        operator: input.operator,
        outcome,
        error,
        now: this.now(),
      });
      await this.store.appendAudit(record);

      if (outcome === "failed") {
        throw new WebhookReplayError(
          "DELIVERY_FAILED",
          `Replay delivery failed: ${record.errorMessage ?? "unknown error"}`,
          { details: { auditId: record.auditId } },
        );
      }
      return record;
    } finally {
      this.inFlightReplays.delete(inFlightKey);
    }
  }

  async getAuditRecords(): Promise<WebhookReplayAuditRecord[]> {
    return this.store.getAuditRecords();
  }
}
