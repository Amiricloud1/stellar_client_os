/**
 * Versioned event envelope shared by route handlers, background jobs,
 * webhooks, and analytics consumers.
 *
 * Compatibility: consumers MUST reject unsupported major schema versions
 * explicitly. Minor/additive changes within the same major are allowed.
 */
export const EVENT_SCHEMA_MAJOR = 1;
export const EVENT_SCHEMA_VERSION = `v${EVENT_SCHEMA_MAJOR}.0` as const;
export const SUPPORTED_EVENT_SCHEMA_MAJORS = [1] as const;

export type EventSchemaVersion = `v${number}.${number}`;

export interface EventTraceContext {
  traceId: string;
  spanId?: string;
  parentSpanId?: string;
}

export interface EventEnvelope<TPayload = Record<string, unknown>> {
  /** Stable unique event identifier (idempotency/dedupe key). */
  eventId: string;
  /** Canonical event type, e.g. `campaign.milestone_reached`. */
  eventType: string;
  /** ISO-8601 time the domain event occurred. */
  occurredAt: string;
  /** Tenant/account that owns the event. */
  tenantId: string;
  /** Network the event belongs to (e.g. mainnet/testnet). */
  network: string;
  /** Envelope schema version (major.minor). */
  schemaVersion: EventSchemaVersion;
  /** Distributed trace context for cross-system correlation. */
  trace: EventTraceContext;
  /** Event payload; schema is eventType-specific. */
  payload: TPayload;
}

export type EventEnvelopeValidationErrorCode =
  | "INVALID_ENVELOPE"
  | "UNSUPPORTED_SCHEMA_VERSION";

export class EventEnvelopeValidationError extends Error {
  readonly code: EventEnvelopeValidationErrorCode;
  readonly field?: string;

  constructor(
    code: EventEnvelopeValidationErrorCode,
    message: string,
    field?: string,
  ) {
    super(message);
    this.name = "EventEnvelopeValidationError";
    this.code = code;
    this.field = field;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(
  value: unknown,
  field: string,
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new EventEnvelopeValidationError(
      "INVALID_ENVELOPE",
      `Event envelope field \"${field}\" must be a non-empty string`,
      field,
    );
  }
  return value;
}

export function parseSchemaMajor(version: string): number | null {
  const match = /^v(\d+)\.(\d+)$/.exec(version);
  if (!match) return null;
  return Number(match[1]);
}

export function assertSupportedSchemaVersion(version: string): void {
  const major = parseSchemaMajor(version);
  if (major === null) {
    throw new EventEnvelopeValidationError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `Unsupported event schema version \"${version}\"; expected format v<major>.<minor>`,
      "schemaVersion",
    );
  }
  if (!SUPPORTED_EVENT_SCHEMA_MAJORS.includes(major as 1)) {
    throw new EventEnvelopeValidationError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `Unsupported event schema major version ${major}; supported majors: ${SUPPORTED_EVENT_SCHEMA_MAJORS.join(", ")}`,
      "schemaVersion",
    );
  }
}

export function validateEventEnvelope<TPayload = Record<string, unknown>>(
  input: unknown,
): EventEnvelope<TPayload> {
  if (!isRecord(input)) {
    throw new EventEnvelopeValidationError(
      "INVALID_ENVELOPE",
      "Event envelope must be an object",
    );
  }

  const eventId = requireNonEmptyString(input.eventId, "eventId");
  const eventType = requireNonEmptyString(input.eventType, "eventType");
  const occurredAt = requireNonEmptyString(input.occurredAt, "occurredAt");
  if (Number.isNaN(Date.parse(occurredAt))) {
    throw new EventEnvelopeValidationError(
      "INVALID_ENVELOPE",
      "Event envelope field \"occurredAt\" must be an ISO-8601 timestamp",
      "occurredAt",
    );
  }
  const tenantId = requireNonEmptyString(input.tenantId, "tenantId");
  const network = requireNonEmptyString(input.network, "network");
  const schemaVersion = requireNonEmptyString(input.schemaVersion, "schemaVersion");
  assertSupportedSchemaVersion(schemaVersion);

  if (!isRecord(input.trace)) {
    throw new EventEnvelopeValidationError(
      "INVALID_ENVELOPE",
      "Event envelope field \"trace\" must be an object",
      "trace",
    );
  }
  const traceId = requireNonEmptyString(input.trace.traceId, "trace.traceId");
  const spanId =
    input.trace.spanId === undefined
      ? undefined
      : requireNonEmptyString(input.trace.spanId, "trace.spanId");
  const parentSpanId =
    input.trace.parentSpanId === undefined
      ? undefined
      : requireNonEmptyString(input.trace.parentSpanId, "trace.parentSpanId");

  if (!isRecord(input.payload)) {
    throw new EventEnvelopeValidationError(
      "INVALID_ENVELOPE",
      "Event envelope field \"payload\" must be an object",
      "payload",
    );
  }

  return {
    eventId,
    eventType,
    occurredAt,
    tenantId,
    network,
    schemaVersion: schemaVersion as EventSchemaVersion,
    trace: { traceId, ...(spanId ? { spanId } : {}), ...(parentSpanId ? { parentSpanId } : {}) },
    payload: input.payload as TPayload,
  };
}

export function createEventEnvelope<TPayload extends Record<string, unknown>>(params: {
  eventType: string;
  tenantId: string;
  network: string;
  payload: TPayload;
  eventId?: string;
  occurredAt?: string | number | Date;
  trace?: Partial<EventTraceContext>;
  schemaVersion?: EventSchemaVersion;
}): EventEnvelope<TPayload> {
  const occurredAtDate =
    params.occurredAt instanceof Date
      ? params.occurredAt
      : params.occurredAt === undefined
        ? new Date()
        : new Date(params.occurredAt);
  const envelope: EventEnvelope<TPayload> = {
    eventId: params.eventId ?? randomUUID(),
    eventType: params.eventType,
    occurredAt: occurredAtDate.toISOString(),
    tenantId: params.tenantId,
    network: params.network,
    schemaVersion: params.schemaVersion ?? EVENT_SCHEMA_VERSION,
    trace: {
      traceId: params.trace?.traceId ?? randomUUID().replace(/-/g, ""),
      ...(params.trace?.spanId ? { spanId: params.trace.spanId } : {}),
      ...(params.trace?.parentSpanId ? { parentSpanId: params.trace.parentSpanId } : {}),
    },
    payload: params.payload,
  };
  return validateEventEnvelope<TPayload>(envelope);
}
