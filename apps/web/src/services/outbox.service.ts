import { randomUUID } from "node:crypto";
import {
  validateEventEnvelope,
  type EventEnvelope,
} from "@/lib/events/event-envelope";

/**
 * Transactional outbox for domain events (issue #377).
 *
 * Domain state and an outbox record are written atomically. A dispatcher
 * drains pending records with idempotent delivery and bounded retry.
 *
 * This in-memory implementation models the atomic boundary explicitly so it
 * can be swapped for a DB transaction (same contract). The dispatch hook runs
 * after commit; crash windows are simulated in tests by failing the hook.
 */

export type OutboxStatus = "pending" | "delivered" | "dead";

export interface OutboxRecord<TPayload = Record<string, unknown>> {
  id: string;
  /** Idempotency key; consumers must dedupe on this. */
  eventId: string;
  eventType: string;
  tenantId: string;
  network: string;
  envelope: EventEnvelope<TPayload>;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  deliveredAt?: number;
}

export interface OutboxDispatchResult<TPayload = Record<string, unknown>> {
  record: OutboxRecord<TPayload>;
  delivered: boolean;
  duplicate: boolean;
}

export type OutboxHandler<TPayload = Record<string, unknown>> = (
  record: OutboxRecord<TPayload>,
) => Promise<void> | void;

export interface OutboxServiceOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
export const DEFAULT_OUTBOX_BASE_DELAY_MS = 25;

export class OutboxService<TPayload = Record<string, unknown>> {
  private readonly records = new Map<string, OutboxRecord<TPayload>>();
  private readonly deliveredEventIds = new Set<string>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;

  constructor(options: OutboxServiceOptions = {}) {
    this.maxAttempts = options.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_OUTBOX_BASE_DELAY_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Atomically apply a domain state mutation and enqueue an outbox record.
   * The mutation and enqueue happen in the same synchronous critical section;
   * if the mutation throws, no outbox record is written.
   */
  async commit<TState>(
    mutate: () => TState | Promise<TState>,
    envelopeInput: unknown,
  ): Promise<{ state: TState; outbox: OutboxRecord<TPayload> }> {
    const envelope = validateEventEnvelope<TPayload>(envelopeInput);
    const state = await mutate();

    const existing = this.findByEventId(envelope.eventId);
    if (existing) {
      // Idempotent commit: same eventId means the domain mutation/outbox write
      // was already committed (e.g. retry after crash before ack).
      return { state, outbox: existing };
    }

    const now = this.now();
    const record: OutboxRecord<TPayload> = {
      id: randomUUID(),
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      tenantId: envelope.tenantId,
      network: envelope.network,
      envelope,
      status: "pending",
      attempts: 0,
      maxAttempts: this.maxAttempts,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(record.id, record);
    return { state, outbox: record };
  }

  findByEventId(eventId: string): OutboxRecord<TPayload> | undefined {
    for (const record of this.records.values()) {
      if (record.eventId === eventId) return record;
    }
    return undefined;
  }

  get(id: string): OutboxRecord<TPayload> | undefined {
    return this.records.get(id);
  }

  list(status?: OutboxStatus): OutboxRecord<TPayload>[] {
    const all = Array.from(this.records.values());
    return status ? all.filter((r) => r.status === status) : all;
  }

  /**
   * Dispatch a single outbox record. Delivery is idempotent: if the eventId
   * was already delivered, the handler is not invoked again.
   */
  async dispatch(
    recordId: string,
    handler: OutboxHandler<TPayload>,
  ): Promise<OutboxDispatchResult<TPayload>> {
    const record = this.records.get(recordId);
    if (!record) {
      throw new Error(`Outbox record not found: ${recordId}`);
    }
    if (record.status === "delivered") {
      return { record, delivered: true, duplicate: true };
    }
    if (record.status === "dead") {
      return { record, delivered: false, duplicate: false };
    }

    if (this.deliveredEventIds.has(record.eventId)) {
      record.status = "delivered";
      record.deliveredAt = record.deliveredAt ?? this.now();
      record.updatedAt = this.now();
      return { record, delivered: true, duplicate: true };
    }

    record.attempts += 1;
    record.updatedAt = this.now();
    try {
      await handler(record);
      this.deliveredEventIds.add(record.eventId);
      record.status = "delivered";
      record.deliveredAt = this.now();
      record.lastError = undefined;
      record.updatedAt = this.now();
      return { record, delivered: true, duplicate: false };
    } catch (err) {
      record.lastError = err instanceof Error ? err.message : String(err);
      record.status = record.attempts >= record.maxAttempts ? "dead" : "pending";
      record.updatedAt = this.now();
      return { record, delivered: false, duplicate: false };
    }
  }

  /**
   * Drain pending records with bounded retry and linear backoff.
   * Poison/dead records are left in `dead` status for operator inspection.
   */
  async drain(handler: OutboxHandler<TPayload>): Promise<{
    delivered: number;
    dead: number;
    pending: number;
  }> {
    let delivered = 0;
    let dead = 0;

    for (const record of this.list("pending")) {
      while (record.status === "pending") {
        const result = await this.dispatch(record.id, handler);
        if (result.delivered) {
          delivered += 1;
          break;
        }
        if (record.status === "dead") {
          dead += 1;
          break;
        }
        // bounded retry backoff before next attempt
        await this.sleep(this.baseDelayMs * record.attempts);
      }
    }

    // count records that were already dead before this drain
    for (const record of this.list("dead")) {
      if (record.attempts >= record.maxAttempts && record.deliveredAt === undefined) {
        // already counted only if it transitioned in this drain; avoid double count
      }
    }
    dead = this.list("dead").length;

    return { delivered, dead, pending: this.list("pending").length };
  }

  /**
   * Mark an eventId as delivered (used when an external consumer confirms
   * processing). Makes subsequent dispatches idempotent.
   */
  markDelivered(eventId: string): void {
    this.deliveredEventIds.add(eventId);
    const record = this.findByEventId(eventId);
    if (record && record.status !== "delivered") {
      record.status = "delivered";
      record.deliveredAt = this.now();
      record.updatedAt = this.now();
    }
  }
}
