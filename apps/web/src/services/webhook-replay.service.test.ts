import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WebhookReplayRateLimiter,
  type ReplayDispatch,
  type ReplayOperator,
  type WebhookReplayDelivery,
} from "@/lib/webhook-replay";
import {
  FileWebhookReplayStore,
  InMemoryWebhookReplayStore,
  WebhookReplayService,
} from "./webhook-replay.service";

const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const OPERATOR: ReplayOperator = {
  operatorId: "op-1",
  scopes: ["webhooks:replay"],
  accountIds: ["acct-1"],
};

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeDelivery(overrides: Partial<WebhookReplayDelivery> = {}): WebhookReplayDelivery {
  return {
    deliveryId: "del_original_123",
    subscriptionId: "sub_1",
    accountId: "acct-1",
    event: "campaign_milestone_reached",
    destinationUrl: "https://subscriber.example.test/webhook",
    payload: {
      eventId: "camp_1:milestone:50",
      raisedAmount: "500",
      apiKey: "should-not-leak",
    },
    idempotencyKey: "campaign_milestone_reached:eventId:camp_1:milestone:50",
    signatureVersion: "v1",
    signatureTimestamp: Math.floor(NOW / 1000),
    signature: "b".repeat(64),
    deliveredAt: new Date(NOW - 60_000).toISOString(),
    retainedUntil: new Date(NOW + 24 * 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

function makeStore(delivery = makeDelivery()) {
  return new InMemoryWebhookReplayStore({
    deliveries: [delivery],
    destinations: { [delivery.subscriptionId]: delivery.destinationUrl },
  });
}

describe("WebhookReplayService request gate", () => {
  it("returns a redacted preview and issues a single-use approval", async () => {
    const store = makeStore();
    const service = new WebhookReplayService({ store, now: () => NOW });

    const result = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });

    expect(result.preview.redactedPayload).toEqual({
      eventId: "camp_1:milestone:50",
      raisedAmount: "500",
      apiKey: "[REDACTED]",
    });
    expect(result.preview.redactedFields).toEqual(["$.apiKey"]);
    expect(JSON.stringify(result.preview)).not.toContain("should-not-leak");
    expect(result.approval).toMatchObject({
      operatorId: "op-1",
      reason: "operator retry after incident 42",
      deliveryId: "del_original_123",
      usedAt: null,
    });
    expect(await store.getApproval(result.approval.approvalId)).toEqual(result.approval);
  });

  it("denies missing deliveries, missing reasons and out-of-scope operators", async () => {
    const store = makeStore();
    const service = new WebhookReplayService({ store, now: () => NOW });

    await expect(
      service.requestReplay({
        subscriptionId: "sub_1",
        deliveryId: "missing",
        reason: "operator retry after incident 42",
        operator: OPERATOR,
      }),
    ).rejects.toMatchObject({ code: "DELIVERY_NOT_FOUND" });

    await expect(
      service.requestReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "",
        operator: OPERATOR,
      }),
    ).rejects.toMatchObject({ code: "MISSING_REASON" });

    await expect(
      service.requestReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        operator: { ...OPERATOR, accountIds: ["acct-2"] },
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
  });
});

describe("WebhookReplayService execution", () => {
  it("preserves identity and payload on success and audits the replay", async () => {
    const delivery = makeDelivery();
    const store = makeStore(delivery);
    const dispatches: ReplayDispatch[] = [];
    const service = new WebhookReplayService({
      store,
      now: () => NOW,
      dispatcher: async (dispatch) => {
        dispatches.push(dispatch);
      },
    });

    const { approval } = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });
    const audit = await service.executeReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
      approvalId: approval.approvalId,
    });

    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      deliveryId: "del_original_123",
      idempotencyKey: delivery.idempotencyKey,
      signature: delivery.signature,
      signatureTimestamp: delivery.signatureTimestamp,
      destinationUrl: delivery.destinationUrl,
      payload: delivery.payload,
    });

    expect(audit).toMatchObject({
      approvalId: approval.approvalId,
      deliveryId: "del_original_123",
      idempotencyKey: delivery.idempotencyKey,
      operatorId: "op-1",
      reason: "operator retry after incident 42",
      outcome: "delivered",
      errorCode: null,
      redactedFields: ["$.apiKey"],
    });
    expect(JSON.stringify(audit)).not.toContain("should-not-leak");
    expect(await store.getAuditRecords()).toHaveLength(1);
    expect((await store.getApproval(approval.approvalId))?.usedAt).not.toBeNull();
  });

  it("audits failed deliveries and consumes the approval", async () => {
    const store = makeStore();
    const service = new WebhookReplayService({
      store,
      now: () => NOW,
      dispatcher: async () => {
        throw new Error("HTTP 503 from destination");
      },
    });

    const { approval } = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });

    await expect(
      service.executeReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        operator: OPERATOR,
        approvalId: approval.approvalId,
      }),
    ).rejects.toMatchObject({ code: "DELIVERY_FAILED" });

    const records = await store.getAuditRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      outcome: "failed",
      errorCode: "DELIVERY_FAILED",
      errorMessage: "HTTP 503 from destination",
    });

    // Approval is single-use even after a failure; a new approval is required.
    await expect(
      service.executeReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        operator: OPERATOR,
        approvalId: approval.approvalId,
      }),
    ).rejects.toMatchObject({ code: "INVALID_APPROVAL" });
  });

  it("rejects a duplicate concurrent replay of the same delivery", async () => {
    const store = makeStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let dispatches = 0;
    const service = new WebhookReplayService({
      store,
      now: () => NOW,
      dispatcher: async () => {
        dispatches += 1;
        await gate;
      },
    });

    const first = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });
    const second = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });

    const firstExecution = service.executeReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
      approvalId: first.approval.approvalId,
    });
    const secondExecution = service.executeReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
      approvalId: second.approval.approvalId,
    });

    await expect(secondExecution).rejects.toMatchObject({ code: "DUPLICATE_REPLAY" });
    release();
    await expect(firstExecution).resolves.toMatchObject({ outcome: "delivered" });
    expect(dispatches).toBe(1);
    expect(await store.getAuditRecords()).toHaveLength(1);
  });

  it("enforces the replay rate limit", async () => {
    const store = makeStore();
    const service = new WebhookReplayService({
      store,
      now: () => NOW,
      dispatcher: async () => {},
      rateLimiter: new WebhookReplayRateLimiter({ maxReplays: 1, windowMs: 60_000 }),
    });

    const first = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });
    await service.executeReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
      approvalId: first.approval.approvalId,
    });

    const second = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 43",
      operator: OPERATOR,
    });
    await expect(
      service.executeReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 43",
        operator: OPERATOR,
        approvalId: second.approval.approvalId,
      }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(await store.getAuditRecords()).toHaveLength(1);
  });

  it("fails closed when the destination changes after approval", async () => {
    const delivery = makeDelivery();
    const store = makeStore(delivery);
    const dispatcher = vi.fn(async () => {});
    const service = new WebhookReplayService({ store, now: () => NOW, dispatcher });

    const { approval } = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });
    store.setSubscriptionDestination("sub_1", "https://new-destination.example.test/webhook");

    await expect(
      service.executeReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        operator: OPERATOR,
        approvalId: approval.approvalId,
      }),
    ).rejects.toMatchObject({ code: "DESTINATION_CHANGED" });
    expect(dispatcher).not.toHaveBeenCalled();
    expect(await store.getAuditRecords()).toHaveLength(0);
  });

  it("fails closed when payload retention expires before execution", async () => {
    let now = NOW;
    const delivery = makeDelivery({
      retainedUntil: new Date(NOW + 5 * 60 * 1000).toISOString(),
    });
    const store = makeStore(delivery);
    const dispatcher = vi.fn(async () => {});
    const service = new WebhookReplayService({ store, now: () => now, dispatcher });

    const { approval } = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });

    now = NOW + 5 * 60 * 1000;
    await expect(
      service.executeReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        operator: OPERATOR,
        approvalId: approval.approvalId,
      }),
    ).rejects.toMatchObject({ code: "PAYLOAD_EXPIRED" });
    expect(dispatcher).not.toHaveBeenCalled();

    await expect(
      service.requestReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        operator: OPERATOR,
      }),
    ).rejects.toMatchObject({ code: "PAYLOAD_EXPIRED" });
  });

  it("rejects approvals bound to another operator or reason", async () => {
    const store = makeStore();
    const service = new WebhookReplayService({ store, now: () => NOW });

    const { approval } = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });

    await expect(
      service.executeReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "different replay reason",
        operator: OPERATOR,
        approvalId: approval.approvalId,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });

    await expect(
      service.executeReplay({
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        operator: { ...OPERATOR, operatorId: "op-2" },
        approvalId: approval.approvalId,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
  });
});

describe("FileWebhookReplayStore", () => {
  it("persists approvals, audit records and destination lookups durably", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "webhook-replay-"));
    tempDirs.push(dir);
    const delivery = makeDelivery();
    const store = new FileWebhookReplayStore({
      deliveriesPath: path.join(dir, "deliveries.json"),
      approvalsPath: path.join(dir, "approvals.json"),
      auditPath: path.join(dir, "audit.json"),
      subscriptionsPath: path.join(dir, "subscriptions.json"),
    });
    await fs.writeFile(
      store["deliveriesPath"],
      JSON.stringify([delivery]),
      "utf-8",
    );
    await fs.writeFile(
      store["subscriptionsPath"],
      JSON.stringify([{ id: "sub_1", url: delivery.destinationUrl }]),
      "utf-8",
    );

    const service = new WebhookReplayService({
      store,
      now: () => NOW,
      dispatcher: async () => {},
    });
    const { approval } = await service.requestReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
    });
    await service.executeReplay({
      subscriptionId: "sub_1",
      deliveryId: "del_original_123",
      reason: "operator retry after incident 42",
      operator: OPERATOR,
      approvalId: approval.approvalId,
    });

    // A fresh store instance observes the persisted state.
    const reopened = new FileWebhookReplayStore({
      deliveriesPath: store["deliveriesPath"],
      approvalsPath: store["approvalsPath"],
      auditPath: store["auditPath"],
      subscriptionsPath: store["subscriptionsPath"],
    });
    expect(await reopened.getSubscriptionDestination("sub_1")).toBe(delivery.destinationUrl);
    expect((await reopened.getApproval(approval.approvalId))?.usedAt).not.toBeNull();
    expect(await reopened.getAuditRecords()).toHaveLength(1);
    expect(await reopened.findAuditByApproval(approval.approvalId)).not.toBeNull();
  });
});
