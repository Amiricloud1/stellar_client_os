import fs from "fs/promises";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_CWD = process.cwd();

let tempDir = "";

async function seedDataDir(): Promise<void> {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "webhook-replay-route-"));
  process.chdir(tempDir);
  const dataDir = path.join(tempDir, "data");
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(
    path.join(dataDir, "webhook_replay_deliveries.json"),
    JSON.stringify([
      {
        deliveryId: "del_original_123",
        subscriptionId: "sub_1",
        accountId: "acct-1",
        event: "campaign_milestone_reached",
        destinationUrl: "https://subscriber.example.test/webhook",
        payload: { eventId: "e1", apiKey: "should-not-leak" },
        idempotencyKey: "campaign_milestone_reached:eventId:e1",
        signatureVersion: "v1",
        signatureTimestamp: 1797933600,
        signature: "c".repeat(64),
        deliveredAt: "2026-12-22T09:59:00.000Z",
        retainedUntil: "2026-12-23T10:00:00.000Z",
      },
    ]),
    "utf-8",
  );
  await fs.writeFile(
    path.join(dataDir, "webhook_subscriptions.json"),
    JSON.stringify([{ id: "sub_1", url: "https://subscriber.example.test/webhook" }]),
    "utf-8",
  );
}

function replayRequest(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest("http://test/api/webhooks/replay", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test-admin-key",
      "X-Operator-Id": "op-1",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/webhooks/replay", () => {
  beforeEach(async () => {
    await seedDataDir();
    process.env.ADMIN_API_KEY = "test-admin-key";
    process.env.WEBHOOK_REPLAY_OPERATORS = JSON.stringify({
      "op-1": { scopes: ["webhooks:replay"], accountIds: ["acct-1"] },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    delete process.env.ADMIN_API_KEY;
    delete process.env.WEBHOOK_REPLAY_OPERATORS;
    process.chdir(ORIGINAL_CWD);
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("requires the privileged admin token", async () => {
    const { POST } = await import("./route");
    const response = await POST(
      replayRequest(
        {
          action: "request",
          subscriptionId: "sub_1",
          deliveryId: "del_original_123",
          reason: "operator retry after incident 42",
        },
        { Authorization: "" },
      ),
    );
    expect(response.status).toBe(401);
  });

  it("rejects a request from an unknown operator", async () => {
    const { POST } = await import("./route");
    const response = await POST(
      replayRequest(
        {
          action: "request",
          subscriptionId: "sub_1",
          deliveryId: "del_original_123",
          reason: "operator retry after incident 42",
        },
        { "X-Operator-Id": "unknown-operator" },
      ),
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: "FORBIDDEN_SCOPE" });
  });

  it("returns a redacted preview and issues an approval", async () => {
    const { POST } = await import("./route");
    const response = await POST(
      replayRequest({
        action: "request",
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.preview.redactedPayload).toEqual({
      eventId: "e1",
      apiKey: "[REDACTED]",
    });
    expect(body.preview.redactedFields).toEqual(["$.apiKey"]);
    expect(JSON.stringify(body)).not.toContain("should-not-leak");
    expect(body.approval.operatorId).toBe("op-1");
  });

  it("executes an approved replay and preserves the original delivery headers", async () => {
    const { POST } = await import("./route");
    const requested = await POST(
      replayRequest({
        action: "request",
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
      }),
    );
    const { approval } = await requested.json();

    const executed = await POST(
      replayRequest({
        action: "execute",
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        approvalId: approval.approvalId,
      }),
    );
    const body = await executed.json();

    expect(executed.status).toBe(200);
    expect(body.audit).toMatchObject({
      approvalId: approval.approvalId,
      deliveryId: "del_original_123",
      idempotencyKey: "campaign_milestone_reached:eventId:e1",
      outcome: "delivered",
    });
    const fetchMock = vi.mocked(global.fetch);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://subscriber.example.test/webhook");
    expect(init.headers).toMatchObject({
      "X-Webhook-Delivery-Id": "del_original_123",
      "X-Webhook-Signature": "c".repeat(64),
      "X-Webhook-Timestamp": "1797933600",
      "X-Webhook-Event": "campaign_milestone_reached",
    });
  });

  it("maps approval, destination and retention errors to HTTP statuses", async () => {
    const { POST } = await import("./route");
    const requested = await POST(
      replayRequest({
        action: "request",
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
      }),
    );
    const { approval } = await requested.json();

    // Change the destination after approval -> 409 DESTINATION_CHANGED.
    await fs.writeFile(
      path.join(tempDir, "data", "webhook_subscriptions.json"),
      JSON.stringify([{ id: "sub_1", url: "https://changed.example.test/webhook" }]),
      "utf-8",
    );
    const changed = await POST(
      replayRequest({
        action: "execute",
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "operator retry after incident 42",
        approvalId: approval.approvalId,
      }),
    );
    expect(changed.status).toBe(409);
    await expect(changed.json()).resolves.toMatchObject({ code: "DESTINATION_CHANGED" });

    // Missing reason -> 400.
    const noReason = await POST(
      replayRequest({
        action: "request",
        subscriptionId: "sub_1",
        deliveryId: "del_original_123",
        reason: "",
      }),
    );
    expect(noReason.status).toBe(400);
    await expect(noReason.json()).resolves.toMatchObject({ code: "MISSING_REASON" });
  });
});
