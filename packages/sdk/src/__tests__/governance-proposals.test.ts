import { describe, expect, it } from "vitest";
import {
  GovernanceProposalManager,
  GovernanceProposalError,
  GOVERNANCE_PROPOSAL_SCHEMA_VERSION,
  type GovernancePolicyConfig,
} from "../governance-proposals.js";

function createTestPolicy(): GovernancePolicyConfig {
  return {
    governableParameters: ["platformFeeBps", "minCampaignDurationDays"],
    minProposerWeight: 100,
    votingWindowSeconds: 3600,
    timelockDelaySeconds: 7200,
    executionGracePeriodSeconds: 3600,
    quorumBps: 4000, // 40% of 1000 = 400
    approvalBps: 5001, // > 50%
    guardianIds: ["guardian-1"],
  };
}

function createManager(startIso = "2026-06-01T00:00:00.000Z") {
  let currentMs = Date.parse(startIso);
  const manager = new GovernanceProposalManager(
    createTestPolicy(),
    { platformFeeBps: 250, minCampaignDurationDays: 14, emergencyPause: false },
    { now: () => new Date(currentMs) },
  );

  manager.registerVoter({ voterId: "alice", weight: 300, eligible: true });
  manager.registerVoter({ voterId: "bob", weight: 200, eligible: true });
  manager.registerVoter({ voterId: "carol", weight: 100, eligible: true });
  manager.registerVoter({ voterId: "dave", weight: 400, eligible: true });
  manager.registerVoter({ voterId: "ineligible", weight: 500, eligible: false });

  return {
    manager,
    advanceSeconds: (sec: number) => {
      currentMs += sec * 1000;
    },
  };
}

describe("GovernanceProposalManager (#338)", () => {
  it("completes full lifecycle with quorum boundary, timelock enforcement, and execution", () => {
    const { manager, advanceSeconds } = createManager();

    const proposal = manager.createProposal({
      proposalId: "prop-1",
      proposerId: "alice",
      payload: {
        parameterKey: "platformFeeBps",
        expectedCurrentValue: 250,
        proposedValue: 200,
        rationale: "Reduce protocol fee to support grassroots campaigns",
      },
    });

    expect(proposal.schemaVersion).toBe(GOVERNANCE_PROPOSAL_SCHEMA_VERSION);
    expect(proposal.quorumWeightRequired).toBe(400);

    // Exact quorum boundary: 300 (alice) + 100 (carol) = 400
    manager.castVote("prop-1", "alice", "for");
    manager.castVote("prop-1", "carol", "for");

    advanceSeconds(3600);
    const queued = manager.finalizeVoting("prop-1");
    expect(queued.status).toBe("queued");

    // Timelock cannot be bypassed
    advanceSeconds(3600); // only half of 7200s timelock elapsed
    expect(() => manager.executeProposal("prop-1")).toThrowError(
      GovernanceProposalError,
    );

    // Advance past timelock ETA
    advanceSeconds(3600);
    const executed = manager.executeProposal("prop-1");
    expect(executed.status).toBe("executed");
    expect(manager.getParameter("platformFeeBps")).toBe(200);
  });

  it("defeats proposal when participating weight is 1 below quorum", () => {
    const { manager, advanceSeconds } = createManager();
    manager.registerVoter({ voterId: "almost", weight: 99, eligible: true });
    // Total eligible weight = 1099 -> quorum = ceil(1099 * 0.4) = 440

    manager.createProposal({
      proposalId: "prop-quorum-miss",
      proposerId: "alice",
      payload: {
        parameterKey: "platformFeeBps",
        expectedCurrentValue: 250,
        proposedValue: 225,
        rationale: "Test quorum boundary miss",
      },
    });

    // 300 + 99 = 399 < 440
    manager.castVote("prop-quorum-miss", "alice", "for");
    manager.castVote("prop-quorum-miss", "almost", "for");

    advanceSeconds(3600);
    const finalized = manager.finalizeVoting("prop-quorum-miss");
    expect(finalized.status).toBe("defeated");
  });

  it("rejects duplicate votes, ineligible voters, and non-governable emergency parameters", () => {
    const { manager } = createManager();

    expect(() =>
      manager.createProposal({
        proposalId: "prop-emergency",
        proposerId: "alice",
        payload: {
          parameterKey: "emergencyPause",
          expectedCurrentValue: false,
          proposedValue: true,
          rationale: "Should not be allowed",
        },
      }),
    ).toThrowError(/not governable/i);

    manager.createProposal({
      proposalId: "prop-dup",
      proposerId: "alice",
      payload: {
        parameterKey: "minCampaignDurationDays",
        expectedCurrentValue: 14,
        proposedValue: 21,
        rationale: "Extend minimum duration",
      },
    });

    manager.castVote("prop-dup", "alice", "for");
    expect(() => manager.castVote("prop-dup", "alice", "against")).toThrowError(
      /already voted/i,
    );
    expect(() =>
      manager.castVote("prop-dup", "ineligible", "for"),
    ).toThrowError(/not eligible/i);
  });

  it("rejects stale proposals after grace period and execution after parameter drift", () => {
    const { manager, advanceSeconds } = createManager();

    manager.createProposal({
      proposalId: "prop-stale",
      proposerId: "alice",
      payload: {
        parameterKey: "platformFeeBps",
        expectedCurrentValue: 250,
        proposedValue: 180,
        rationale: "Test expiration",
      },
    });
    manager.castVote("prop-stale", "dave", "for");
    advanceSeconds(3600);
    manager.finalizeVoting("prop-stale");

    // Advance past timelock (7200) + grace period (3600) + 1s
    advanceSeconds(7200 + 3601);
    expect(() => manager.executeProposal("prop-stale")).toThrowError(
      /expired/i,
    );
    expect(manager.getProposal("prop-stale").status).toBe("expired");

    // Test parameter drift before execution
    manager.createProposal({
      proposalId: "prop-drift",
      proposerId: "alice",
      payload: {
        parameterKey: "minCampaignDurationDays",
        expectedCurrentValue: 14,
        proposedValue: 30,
        rationale: "Test drift guard",
      },
    });
    manager.castVote("prop-drift", "dave", "for");
    advanceSeconds(3600);
    manager.finalizeVoting("prop-drift");
    advanceSeconds(7200);

    // Parameter changes externally before execution
    manager.setParameterDirectly("minCampaignDurationDays", 10);
    expect(() => manager.executeProposal("prop-drift")).toThrowError(
      /changed from 14 to 10/i,
    );
    expect(manager.getParameter("minCampaignDurationDays")).toBe(10);
  });

  it("enforces cancellation authorization rules", () => {
    const { manager } = createManager();

    manager.createProposal({
      proposalId: "prop-cancel",
      proposerId: "alice",
      payload: {
        parameterKey: "platformFeeBps",
        expectedCurrentValue: 250,
        proposedValue: 240,
        rationale: "Minor fee adjustment",
      },
    });

    expect(() =>
      manager.cancelProposal("prop-cancel", "bob", "Unauthorized"),
    ).toThrowError(/not authorized/i);

    const cancelled = manager.cancelProposal(
      "prop-cancel",
      "guardian-1",
      "Superseded by v2 proposal",
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelledBy).toBe("guardian-1");
  });
});
