import { describe, expect, it } from "vitest";
import {
  assertPayloadRetained,
  assertReplayApprovalValid,
  assertReplayAuthorization,
  assertReplayReason,
  buildReplayDispatch,
  buildReplayPreview,
  createReplayApproval,
  createReplayAuditRecord,
  isWebhookReplayError,
  redactWebhookPayload,
  REDACTED_VALUE,
  REPLAY_APPROVAL_TTL_MS,
  WebhookReplayError,
  WebhookReplayRateLimiter,
  type ReplayOperator,
  type WebhookReplayDelivery,
} from "../webhook-replay";

const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const STELLAR_SECRET = "SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN";
const JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvcGVyYXRvciJ9.c2lnbmF0dXJlX3ZhbHVl";

const OPERATOR: ReplayOperator = {
  operatorId: "op-1",
  scopes: ["webhooks:replay"],
  accountIds: ["acct-1"],
};

function makeDelivery(overrides: Partial<WebhookReplayDelivery> = {}): WebhookReplayDelivery {
  return {
    deliveryId: "del_original_123",
    subscriptionId: "sub_1",
    accountId: "acct-1",
    event: "campaign_milestone_reached",
    destinationUrl: "https://subscriber.example.test/webhook",
    payload: {
      eventId: "camp_1:milestone:50",
      campaignId: "camp_1",
      raisedAmount: "500",
      apiKey: "should-not-leak",
      authorization: `Bearer ${STELLAR_SECRET}`,
      nested: { secret: "hidden", note: "visible" },
    },
    idempotencyKey: "campaign_milestone_reached:eventId:camp_1:milestone:50",
    signatureVersion: "v1",
    signatureTimestamp: Math.floor(NOW / 1000),
    signature: "a".repeat(64),
    deliveredAt: new Date(NOW - 60_000).toISOString(),
    retainedUntil: new Date(NOW + 24 * 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

describe("payload redaction", () => {
  it("redacts sensitive keys and secret-looking values without mutating the input", () => {
    const delivery = makeDelivery({
      payload: {
        eventId: "e1",
        apiKey: "plain-key",
        nested: {
          secret: "top-secret",
          token: "tok",
          note: "visible",
          authHeader: `Bearer ${STELLAR_SECRET}`,
          email: "donor@example.test",
          jwtField: JWT,
          seedValue: STELLAR_SECRET,
        },
      },
    });
    const original = JSON.parse(JSON.stringify(delivery.payload));

    const redacted = redactWebhookPayload(delivery.payload);

    expect(delivery.payload).toEqual(original);
    expect(redacted.payload).toEqual({
      eventId: "e1",
      apiKey: REDACTED_VALUE,
      nested: {
        secret: REDACTED_VALUE,
        token: REDACTED_VALUE,
        note: "visible",
        authHeader: REDACTED_VALUE,
        email: REDACTED_VALUE,
        jwtField: REDACTED_VALUE,
        seedValue: REDACTED_VALUE,
      },
    });
    expect(redacted.redactedPaths).toEqual([
      "$.apiKey",
      "$.nested.authHeader",
      "$.nested.email",
      "$.nested.jwtField",
      "$.nested.secret",
      "$.nested.seedValue",
      "$.nested.token",
    ]);
    expect(redacted.redactedCount).toBe(7);
    expect(JSON.stringify(redacted.payload)).not.toContain(STELLAR_SECRET);
    expect(JSON.stringify(redacted.payload)).not.toContain(JWT);
  });

  it("redacts secrets inside arrays and keeps array shape", () => {
    const redacted = redactWebhookPayload({
      items: [{ token: "one" }, "safe", { nested: { privateKey: "key" } }],
    });

    expect(redacted.payload).toEqual({
      items: [{ token: REDACTED_VALUE }, "safe", { nested: { privateKey: REDACTED_VALUE } }],
    });
    expect(redacted.redactedPaths).toEqual([
      "$.items[0].token",
      "$.items[2].nested.privateKey",
    ]);
  });
});

describe("reason and scoped authorization", () => {
  it("requires a non-empty reason within bounds", () => {
    expect(assertReplayReason("  Operator retry for incident 42  ")).toBe(
      "Operator retry for incident 42",
    );
    for (const bad of [undefined, "", "   ", "short", "x".repeat(501)]) {
      expect(() => assertReplayReason(bad)).toThrowError(WebhookReplayError);
    }
    try {
      assertReplayReason("short");
    } catch (error) {
      expect(isWebhookReplayError(error) && error.code).toBe("MISSING_REASON");
    }
  });

  it("enforces replay scope and account scope", () => {
    const delivery = makeDelivery();
    expect(assertReplayAuthorization(OPERATOR, delivery, "manual retry reason")).toBe(
      "manual retry reason",
    );

    const noScope = { ...OPERATOR, scopes: ["webhooks:read"] };
    expect(() => assertReplayAuthorization(noScope, delivery, "manual retry reason")).toThrowError(
      /not authorized/i,
    );

    const wrongAccount = { ...OPERATOR, accountIds: ["acct-2"] };
    expect(() =>
      assertReplayAuthorization(wrongAccount, delivery, "manual retry reason"),
    ).toThrowError(/not authorized/i);

    const wildcard = { ...OPERATOR, accountIds: ["*"] };
    expect(() =>
      assertReplayAuthorization(wildcard, delivery, "manual retry reason"),
    ).not.toThrow();

    const scopedScope = {
      ...OPERATOR,
      scopes: ["webhooks:replay:acct-1"],
    };
    expect(() =>
      assertReplayAuthorization(scopedScope, delivery, "manual retry reason"),
    ).not.toThrow();
  });
});

describe("redacted preview and retention", () => {
  it("builds a redacted preview that never contains secrets", () => {
    const preview = buildReplayPreview(makeDelivery(), "operator retry reason", NOW);

    expect(preview.payloadRetained).toBe(true);
    expect(preview.deliveryId).toBe("del_original_123");
    expect(preview.idempotencyKey).toBe("campaign_milestone_reached:eventId:camp_1:milestone:50");
    expect(preview.redactedPayload).toMatchObject({
      eventId: "camp_1:milestone:50",
      raisedAmount: "500",
      apiKey: REDACTED_VALUE,
      authorization: REDACTED_VALUE,
      nested: { secret: REDACTED_VALUE, note: "visible" },
    });
    expect(preview.redactedFields).toEqual([
      "$.apiKey",
      "$.authorization",
      "$.nested.secret",
    ]);
    expect(JSON.stringify(preview)).not.toContain("should-not-leak");
    expect(JSON.stringify(preview)).not.toContain(STELLAR_SECRET);
  });

  it("hides the payload and refuses replay once retention expires", () => {
    const delivery = makeDelivery({ retainedUntil: new Date(NOW + 1000).toISOString() });

    const previewBefore = buildReplayPreview(delivery, "operator retry reason", NOW);
    expect(previewBefore.payloadRetained).toBe(true);

    const expiredAt = NOW + 1000;
    const previewAfter = buildReplayPreview(delivery, "operator retry reason", expiredAt);
    expect(previewAfter.payloadRetained).toBe(false);
    expect(previewAfter.redactedPayload).toEqual({});

    expect(() => assertPayloadRetained(delivery, expiredAt)).toThrowError(WebhookReplayError);
    try {
      assertPayloadRetained(delivery, expiredAt);
    } catch (error) {
      expect(isWebhookReplayError(error) && error.code).toBe("PAYLOAD_EXPIRED");
    }

    // Invalid retention timestamps fail closed.
    expect(() =>
      assertPayloadRetained(makeDelivery({ retainedUntil: "not-a-date" }), NOW),
    ).toThrowError(WebhookReplayError);
  });
});

describe("approval gates", () => {
  it("issues a single-use time-bound approval bound to delivery and operator", () => {
    const delivery = makeDelivery();
    const approval = createReplayApproval({
      delivery,
      operator: OPERATOR,
      reason: "operator retry reason",
      now: NOW,
      approvalId: "apr_test",
    });

    expect(approval).toEqual({
      schemaVersion: 1,
      approvalId: "apr_test",
      deliveryId: delivery.deliveryId,
      subscriptionId: delivery.subscriptionId,
      accountId: delivery.accountId,
      operatorId: "op-1",
      reason: "operator retry reason",
      destinationUrl: delivery.destinationUrl,
      approvedAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + REPLAY_APPROVAL_TTL_MS).toISOString(),
      usedAt: null,
    });
  });

  it("accepts a valid approval", () => {
    const delivery = makeDelivery();
    const approval = createReplayApproval({
      delivery,
      operator: OPERATOR,
      reason: "operator retry reason",
      now: NOW,
      approvalId: "apr_test",
    });

    expect(() =>
      assertReplayApprovalValid({
        approval,
        delivery,
        operator: OPERATOR,
        reason: "operator retry reason",
        currentDestinationUrl: delivery.destinationUrl,
        now: NOW + 1000,
      }),
    ).not.toThrow();
  });

  it.each([
    ["missing approval", null, "INVALID_APPROVAL"],
    [
      "used approval",
      { usedAt: new Date(NOW).toISOString() },
      "INVALID_APPROVAL",
    ],
    ["expired approval", null, "APPROVAL_EXPIRED"],
    ["reason mismatch", null, "APPROVAL_MISMATCH"],
    ["operator mismatch", null, "APPROVAL_MISMATCH"],
  ])("rejects %s", (_label, mutation, expectedCode) => {
    const delivery = makeDelivery();
    const base = createReplayApproval({
      delivery,
      operator: OPERATOR,
      reason: "operator retry reason",
      now: NOW,
      approvalId: "apr_test",
    });
    let approval = mutation ? { ...base, ...(mutation as object) } : base;
    let operator = OPERATOR;
    let reason = "operator retry reason";
    let now = NOW + 1000;

    if (_label === "missing approval") approval = null as never;
    if (_label === "expired approval") now = NOW + REPLAY_APPROVAL_TTL_MS;
    if (_label === "reason mismatch") reason = "a different reason";
    if (_label === "operator mismatch") operator = { ...OPERATOR, operatorId: "op-2" };

    try {
      assertReplayApprovalValid({
        approval,
        delivery,
        operator,
        reason,
        currentDestinationUrl: delivery.destinationUrl,
        now,
      });
      throw new Error("expected approval rejection");
    } catch (error) {
      expect(isWebhookReplayError(error)).toBe(true);
      if (isWebhookReplayError(error)) {
        expect(error.code).toBe(expectedCode);
      }
    }
  });

  it("rejects approvals when the destination changed or was deleted", () => {
    const delivery = makeDelivery();
    const approval = createReplayApproval({
      delivery,
      operator: OPERATOR,
      reason: "operator retry reason",
      now: NOW,
    });

    for (const currentDestinationUrl of ["https://new.example.test/hook", null]) {
      try {
        assertReplayApprovalValid({
          approval,
          delivery,
          operator: OPERATOR,
          reason: "operator retry reason",
          currentDestinationUrl,
          now: NOW + 1000,
        });
        throw new Error("expected destination rejection");
      } catch (error) {
        expect(isWebhookReplayError(error)).toBe(true);
        if (isWebhookReplayError(error)) {
          expect(error.code).toBe("DESTINATION_CHANGED");
        }
      }
    }
  });

  it("rejects approval creation when payload retention already expired", () => {
    const delivery = makeDelivery({ retainedUntil: new Date(NOW - 1).toISOString() });
    expect(() =>
      createReplayApproval({
        delivery,
        operator: OPERATOR,
        reason: "operator retry reason",
        now: NOW,
      }),
    ).toThrowError(WebhookReplayError);
  });
});

describe("idempotency preservation and audit", () => {
  it("preserves original identity, signature and payload on replay", () => {
    const delivery = makeDelivery();
    const dispatch = buildReplayDispatch(delivery);

    expect(dispatch.deliveryId).toBe(delivery.deliveryId);
    expect(dispatch.idempotencyKey).toBe(delivery.idempotencyKey);
    expect(dispatch.signature).toBe(delivery.signature);
    expect(dispatch.signatureTimestamp).toBe(delivery.signatureTimestamp);
    expect(dispatch.signatureVersion).toBe(delivery.signatureVersion);
    expect(dispatch.payload).toEqual(delivery.payload);

    // Dispatch payload is a copy; mutating it does not mutate stored state.
    dispatch.payload.campaignId = "tampered";
    expect(delivery.payload.campaignId).toBe("camp_1");
  });

  it("builds redacted audit records for success and failure", () => {
    const delivery = makeDelivery();
    const approval = createReplayApproval({
      delivery,
      operator: OPERATOR,
      reason: "operator retry reason",
      now: NOW,
      approvalId: "apr_test",
    });

    const delivered = createReplayAuditRecord({
      approval,
      delivery,
      operator: OPERATOR,
      outcome: "delivered",
      now: NOW,
      auditId: "rpl_test",
    });
    expect(delivered).toMatchObject({
      schemaVersion: 1,
      auditId: "rpl_test",
      approvalId: "apr_test",
      deliveryId: delivery.deliveryId,
      idempotencyKey: delivery.idempotencyKey,
      operatorId: "op-1",
      reason: "operator retry reason",
      outcome: "delivered",
      errorCode: null,
      errorMessage: null,
      redactedFields: ["$.apiKey", "$.authorization", "$.nested.secret"],
    });
    expect(JSON.stringify(delivered)).not.toContain("should-not-leak");
    expect(JSON.stringify(delivered)).not.toContain(STELLAR_SECRET);

    const failed = createReplayAuditRecord({
      approval,
      delivery,
      operator: OPERATOR,
      outcome: "failed",
      error: new WebhookReplayError("DELIVERY_FAILED", "HTTP 500 from destination"),
      now: NOW,
    });
    expect(failed.outcome).toBe("failed");
    expect(failed.errorCode).toBe("DELIVERY_FAILED");
    expect(failed.errorMessage).toBe("HTTP 500 from destination");
  });
});

describe("rate limiting", () => {
  it("allows the configured number of replays per sliding window", () => {
    const limiter = new WebhookReplayRateLimiter({ maxReplays: 2, windowMs: 10_000 });
    const key = "op-1:sub_1";

    limiter.consume(key, NOW);
    limiter.consume(key, NOW + 1000);

    try {
      limiter.consume(key, NOW + 2000);
      throw new Error("expected rate limit");
    } catch (error) {
      expect(isWebhookReplayError(error)).toBe(true);
      if (isWebhookReplayError(error)) {
        expect(error.code).toBe("RATE_LIMITED");
        // Oldest hit expires at NOW + 10_000; retry delay is remaining window.
        expect(error.retryAfterMs).toBe(8000);
      }
    }

    // After the window slides past the first hit, a slot is available.
    expect(() => limiter.consume(key, NOW + 10_000)).not.toThrow();
  });

  it("tracks limits independently per operator and subscription key", () => {
    const limiter = new WebhookReplayRateLimiter({ maxReplays: 1, windowMs: 10_000 });
    limiter.consume("op-1:sub_1", NOW);
    expect(() => limiter.consume("op-1:sub_2", NOW)).not.toThrow();
    expect(() => limiter.consume("op-2:sub_1", NOW)).not.toThrow();
  });
});
