# Webhook Delivery Replay

Issue #386 adds safe operator replay for failed webhook deliveries. Replay is a
two-step flow so an operator reviews a redacted payload preview and issues an
explicit approval before any event is sent again.

## Authorization

Replay is a privileged action. Every request needs:

| Requirement | Where it is checked |
|-------------|---------------------|
| `Authorization: Bearer <ADMIN_API_KEY>` | Route guard (`authorizeAdminRequest`) |
| `X-Operator-Id: <operator id>` | Must exist in the server-side `WEBHOOK_REPLAY_OPERATORS` allowlist |
| Scope `webhooks:replay` (or `webhooks:replay:<accountId>`) | Replay service, for the delivery's owning account |
| Account access `accountIds` containing the delivery's account or `"*"` | Replay service |

`WEBHOOK_REPLAY_OPERATORS` is a JSON object keyed by operator id, for example:

```json
{
  "op-1": { "scopes": ["webhooks:replay"], "accountIds": ["acct-1"] }
}
```

When the allowlist is unset or the operator is not listed, the request fails
closed with `403 FORBIDDEN_SCOPE`.

## Step 1: Request replay and review the preview

```
POST /api/webhooks/replay
```

```json
{
  "action": "request",
  "subscriptionId": "sub_1",
  "deliveryId": "del_original_123",
  "reason": "operator retry after incident 42"
}
```

The response contains a redacted payload preview and a single-use approval:

```json
{
  "success": true,
  "preview": {
    "schemaVersion": 1,
    "deliveryId": "del_original_123",
    "subscriptionId": "sub_1",
    "accountId": "acct-1",
    "event": "campaign_milestone_reached",
    "destinationUrl": "https://subscriber.example.test/webhook",
    "idempotencyKey": "campaign_milestone_reached:eventId:camp_1:milestone:50",
    "payloadRetained": true,
    "retainedUntil": "2026-12-23T10:00:00.000Z",
    "redactedPayload": {
      "eventId": "camp_1:milestone:50",
      "raisedAmount": "500",
      "apiKey": "[REDACTED]"
    },
    "redactedFields": ["$.apiKey"],
    "signatureVersion": "v1",
    "signatureTimestamp": 1797933600,
    "reason": "operator retry after incident 42"
  },
  "approval": {
    "schemaVersion": 1,
    "approvalId": "apr_...",
    "deliveryId": "del_original_123",
    "subscriptionId": "sub_1",
    "accountId": "acct-1",
    "operatorId": "op-1",
    "reason": "operator retry after incident 42",
    "destinationUrl": "https://subscriber.example.test/webhook",
    "approvedAt": "2026-12-22T10:00:00.000Z",
    "expiresAt": "2026-12-22T10:15:00.000Z",
    "usedAt": null
  }
}
```

A reason of 8–500 characters is required. The preview never contains raw
secrets. Keys matching `secret`, `token`, `password`, `authorization`,
`apiKey`, `privateKey`, `signature`, `session`, `credential`, `email`, `phone`
and similar names are replaced with `[REDACTED]`, as are values that look like
Stellar secret seeds, Bearer tokens, JWTs, PEM private keys, or API secret
keys.

Approvals are single-use, last 15 minutes, and are bound to the delivery,
operator, reason and destination URL.

## Step 2: Execute the approved replay

```
POST /api/webhooks/replay
```

```json
{
  "action": "execute",
  "subscriptionId": "sub_1",
  "deliveryId": "del_original_123",
  "reason": "operator retry after incident 42",
  "approvalId": "apr_..."
}
```

On success the endpoint returns `200` with the audit record. A delivery that
fails at the destination returns `502 DELIVERY_FAILED`, and the failed attempt
is still recorded in the audit trail.

### Idempotency preservation

Replay never creates a new event identity. The original `X-Webhook-Delivery-Id`,
stable `idempotencyKey`, signature version, signature timestamp, signature and
payload are copied verbatim. Subscribers can therefore de-duplicate a replayed
event using the same delivery ID or source event identity.

### Duplicate handling

- An approval can be executed at most once. Reusing it returns
  `403 INVALID_APPROVAL`.
- While a replay for the same subscription and delivery is in flight, a second
  attempt returns `409 DUPLICATE_REPLAY`.
- A completed replay for the same approval is reported as
  `409 DUPLICATE_REPLAY`.

### Destination changes

Before dispatch the service reads the subscription's current destination URL.
If the subscription was deleted or its URL changed after the original
delivery, execution fails with `409 DESTINATION_CHANGED`. This prevents a
replayed payload from being sent to a destination that did not receive the
original event. Re-verify the destination and request a fresh approval.

### Payload retention expiry

Every stored delivery has a `retainedUntil` timestamp. Once that time is
reached, previews hide the payload and both request and execution fail with
`410 PAYLOAD_EXPIRED`.

### Rate limits

Replay is limited to 5 executions per 60 seconds per operator and subscription.
Exceeding the limit returns `429 RATE_LIMITED` with a `Retry-After` header.
Rate-limited calls do not consume the approval and are not audited as replay
attempts.

## Error reference

| Status | Code | Meaning |
|--------|------|---------|
| 400 | `MISSING_REASON` | Reason is missing, too short or too long |
| 400 | `INVALID_REQUEST` | Body is not a JSON object or is missing IDs |
| 401 | `unauthenticated` | Admin bearer token missing or wrong |
| 403 | `FORBIDDEN_SCOPE` | Operator is unknown, lacks the replay scope or lacks account access |
| 403 | `INVALID_APPROVAL` | Approval is missing, already used or malformed |
| 404 | `DELIVERY_NOT_FOUND` | Stored delivery does not exist for the subscription |
| 409 | `APPROVAL_MISMATCH` | Approval belongs to another delivery, operator or reason |
| 409 | `DESTINATION_CHANGED` | Destination changed or subscription was deleted |
| 409 | `DUPLICATE_REPLAY` | A replay for this delivery is already in progress or was already executed |
| 410 | `APPROVAL_EXPIRED` | Approval exceeded its 15-minute window |
| 410 | `PAYLOAD_EXPIRED` | Stored payload retention window expired |
| 429 | `RATE_LIMITED` | Replay rate limit exceeded |
| 502 | `DELIVERY_FAILED` | Destination rejected the replay or was unreachable |

## Audit record

Every execution attempt appends a durable audit record to
`data/webhook_replay_audit.json` (approvals and stored deliveries live in
`data/webhook_replay_approvals.json` and `data/webhook_replay_deliveries.json`).

```json
{
  "schemaVersion": 1,
  "auditId": "rpl_...",
  "approvalId": "apr_...",
  "deliveryId": "del_original_123",
  "idempotencyKey": "campaign_milestone_reached:eventId:camp_1:milestone:50",
  "subscriptionId": "sub_1",
  "accountId": "acct-1",
  "event": "campaign_milestone_reached",
  "destinationUrl": "https://subscriber.example.test/webhook",
  "operatorId": "op-1",
  "reason": "operator retry after incident 42",
  "outcome": "delivered",
  "errorCode": null,
  "errorMessage": null,
  "payloadPreview": { "eventId": "camp_1:milestone:50", "apiKey": "[REDACTED]" },
  "redactedFields": ["$.apiKey"],
  "signatureVersion": "v1",
  "signatureTimestamp": 1797933600,
  "replayedAt": "2026-12-22T10:00:05.000Z"
}
```

Audit records store only the redacted payload preview; the raw payload is never
written to an audit record.
