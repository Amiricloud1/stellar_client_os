import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  validateContractEvent,
  validateContractEventVersioned,
  assertBackwardCompatibility,
  getEventSchema,
  registerEventSchema,
  registerDeployment,
  isKnownDeployment,
  clearDeployments,
  registerDeploymentEventSchema,
  unregisterDeploymentEventSchema,
  listDeploymentEventSchemas,
  clearDeploymentEventSchemas,
  EventSchemaDefinition,
  EventPartition,
} from "../utils/event-validator.js";

describe("Event Validator and Schema Versioning", () => {
  beforeEach(() => {
    clearDeployments();
    clearDeploymentEventSchemas();
  });

  afterEach(() => {
    clearDeployments();
    clearDeploymentEventSchemas();
  });

  describe("validateContractEvent", () => {
    it("validates conforming FeeCollected event", () => {
      const schema = getEventSchema("payment-stream", "FeeCollected", 1)!;
      expect(schema).toBeDefined();

      const validEvent = {
        topic: ["FeeCollected"],
        value: {
          streamId: 42n,
          recipient: "GBXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
          amount: 5000000n,
        },
      };

      const result = validateContractEvent(validEvent, schema);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
      expect(result.parsedPayload?.streamId).toBe(42n);
    });

    it("rejects event with missing required payload field", () => {
      const schema = getEventSchema("payment-stream", "FeeCollected", 1)!;

      const invalidEvent = {
        topic: ["FeeCollected"],
        value: {
          streamId: 42n,
          // recipient is missing
          amount: 5000000n,
        },
      };

      const result = validateContractEvent(invalidEvent, schema);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain(
        'Missing required payload field "recipient"'
      );
    });

    it("rejects event with mismatched topic", () => {
      const schema = getEventSchema("timelock", "ActionProposed", 1)!;

      const invalidTopicEvent = {
        topic: [12345], // number instead of string topic name
        value: {
          admin: "GBXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
          actionHash:
            "0101010101010101010101010101010101010101010101010101010101010101",
          description: "upgrade",
        },
      };

      const result = validateContractEvent(invalidTopicEvent, schema);
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toMatch(
        /Topic "eventName" expected type string/
      );
    });

    it("rejects payload values outside enumValues", () => {
      const schema: EventSchemaDefinition = {
        contract: "payment-stream",
        eventName: "StreamPaused",
        version: 1,
        topics: [{ name: "eventName", type: "string", required: true }],
        payload: [
          { name: "streamId", type: "bigint", required: true },
          {
            name: "pausedBy",
            type: "address",
            required: true,
            enumValues: [
              "GADMINXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
            ],
          },
        ],
      };

      const result = validateContractEvent(
        {
          topic: ["StreamPaused"],
          value: {
            streamId: 1n,
            pausedBy:
              "GBXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
          },
        },
        schema
      );
      expect(result.valid).toBe(false);
      expect(result.errors.join(" ")).toContain("unsupported enum value");
    });
  });

  describe("validateContractEventVersioned with deployment partitions", () => {
    const partition: EventPartition = {
      network: "testnet",
      deploymentId: "dep-381",
    };
    const raw = {
      topic: ["StreamPaused"],
      value: {
        streamId: 42n,
        pausedBy: "GBXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
      },
    };
    const deploymentV2: EventSchemaDefinition = {
      contract: "payment-stream",
      eventName: "StreamPaused",
      version: 2,
      topics: [{ name: "eventName", type: "string", required: true }],
      payload: [
        { name: "streamId", type: "bigint", required: true },
        {
          name: "pausedBy",
          type: "address",
          required: true,
          enumValues: [
            "GADMINXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
          ],
        },
      ],
    };

    it("fails a v1 payload under an override deployment v2 schema", () => {
      const globalResult = validateContractEventVersioned(
        raw,
        "payment-stream",
        "StreamPaused",
        1
      );
      expect(globalResult.valid).toBe(true);

      registerDeployment(partition);
      registerDeploymentEventSchema(partition, "StreamPaused", 2, deploymentV2);

      const result = validateContractEventVersioned(
        raw,
        "payment-stream",
        "StreamPaused",
        undefined,
        partition
      );
      expect(result.valid).toBe(false);
      expect(result.errors.join(" ")).toContain("unsupported enum value");
      expect(result.schema?.version).toBe(2);
      expect(result.partition).toEqual(partition);
    });

    it("rejects an unknown deployment partition before using global schemas", () => {
      const result = validateContractEventVersioned(
        raw,
        "payment-stream",
        "StreamPaused",
        1,
        partition
      );
      expect(result.valid).toBe(false);
      expect(result.errors.join(" ")).toContain("unknown deployment");
      expect(result.schema).toBeUndefined();
    });

    it("preserves the raw payload for an unknown version", () => {
      registerDeployment(partition);
      const result = validateContractEventVersioned(
        raw,
        "payment-stream",
        "StreamPaused",
        99,
        partition
      );
      expect(result.valid).toBe(false);
      expect(result.unknownVersion).toBe(true);
      expect(result.parsedTopics?.raw).toEqual(raw.topic);
      expect(result.parsedPayload?.raw).toEqual(raw.value);
    });

    it("rolls back to the global schema after unregisterDeploymentEventSchema", () => {
      registerDeployment(partition);
      registerDeploymentEventSchema(partition, "StreamPaused", 2, deploymentV2);

      const before = validateContractEventVersioned(
        raw,
        "payment-stream",
        "StreamPaused",
        undefined,
        partition
      );
      expect(before.valid).toBe(false);
      expect(listDeploymentEventSchemas(partition)).toHaveLength(1);

      unregisterDeploymentEventSchema(partition, "StreamPaused", 2);

      expect(listDeploymentEventSchemas(partition)).toHaveLength(0);
      const after = validateContractEventVersioned(
        raw,
        "payment-stream",
        "StreamPaused",
        undefined,
        partition
      );
      expect(after.valid).toBe(true);
      expect(after.schema?.version).toBe(1);
    });

    it("does not leak deployment state between cases", () => {
      registerDeployment(partition);
      registerDeploymentEventSchema(partition, "StreamPaused", 2, deploymentV2);
      expect(isKnownDeployment(partition)).toBe(true);

      clearDeployments();
      clearDeploymentEventSchemas();

      expect(isKnownDeployment(partition)).toBe(false);
      expect(listDeploymentEventSchemas(partition)).toHaveLength(0);
      const result = validateContractEventVersioned(
        raw,
        "payment-stream",
        "StreamPaused",
        undefined,
        partition
      );
      expect(result.errors.join(" ")).toContain("unknown deployment");
    });

    it("includes networkPassphrase in deployment identity", () => {
      const withPassphrase: EventPartition = {
        ...partition,
        networkPassphrase: "Test Network ; December 2026",
      };

      registerDeployment(partition);
      expect(isKnownDeployment(withPassphrase)).toBe(false);

      registerDeployment(withPassphrase);
      expect(isKnownDeployment(partition)).toBe(true);
      expect(isKnownDeployment(withPassphrase)).toBe(true);

      registerDeploymentEventSchema(
        withPassphrase,
        "StreamPaused",
        2,
        deploymentV2
      );
      expect(listDeploymentEventSchemas(partition)).toHaveLength(0);
      expect(listDeploymentEventSchemas(withPassphrase)).toHaveLength(1);
    });
  });

  describe("assertBackwardCompatibility", () => {
    const v1: EventSchemaDefinition = {
      contract: "campaign-funding",
      eventName: "CampaignCreated",
      version: 1,
      topics: [{ name: "eventName", type: "string", required: true }],
      payload: [
        { name: "campaignId", type: "bigint", required: true },
        { name: "owner", type: "address", required: true },
      ],
    };

    it("allows additive changes with optional fields in newer version", () => {
      const v2: EventSchemaDefinition = {
        contract: "campaign-funding",
        eventName: "CampaignCreated",
        version: 2,
        topics: [{ name: "eventName", type: "string", required: true }],
        payload: [
          { name: "campaignId", type: "bigint", required: true },
          { name: "owner", type: "address", required: true },
          { name: "category", type: "string", required: false }, // optional new field
        ],
      };

      expect(() => assertBackwardCompatibility(v1, v2)).not.toThrow();
    });

    it("rejects adding new required fields in newer version", () => {
      const v2Breaking: EventSchemaDefinition = {
        contract: "campaign-funding",
        eventName: "CampaignCreated",
        version: 2,
        topics: [{ name: "eventName", type: "string", required: true }],
        payload: [
          { name: "campaignId", type: "bigint", required: true },
          { name: "owner", type: "address", required: true },
          { name: "category", type: "string", required: true }, // breaking required field
        ],
      };

      expect(() => assertBackwardCompatibility(v1, v2Breaking)).toThrow(
        /newly added field "category" must be optional/
      );
    });

    it("rejects removal of required fields", () => {
      const v2Removed: EventSchemaDefinition = {
        contract: "campaign-funding",
        eventName: "CampaignCreated",
        version: 2,
        topics: [{ name: "eventName", type: "string", required: true }],
        payload: [
          { name: "campaignId", type: "bigint", required: true },
          // owner removed
        ],
      };

      expect(() => assertBackwardCompatibility(v1, v2Removed)).toThrow(
        /required field "owner" was removed/
      );
    });
  });
});
