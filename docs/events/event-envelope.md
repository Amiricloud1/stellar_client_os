# Event Envelope (v1)

All producer/consumer boundaries (routes, jobs, webhooks, analytics) use a versioned envelope:

- `eventId` (string, required): stable idempotency key
- `eventType` (string, required)
- `occurredAt` (ISO-8601 string, required)
- `tenantId` (string, required)
- `network` (string, required)
- `schemaVersion` (`v<major>.<minor>`, required)
- `trace` (`{ traceId, spanId?, parentSpanId? }`, required)
- `payload` (object, required)

Compatibility:
- Consumers accept supported major versions only.
- Unsupported major versions are rejected explicitly with `UNSUPPORTED_SCHEMA_VERSION`.
- Additive fields may be added within a major version.

See `apps/web/src/lib/events/event-envelope.ts` and `event-envelope.fixture.json`.
