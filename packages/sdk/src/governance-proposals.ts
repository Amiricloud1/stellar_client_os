/**
 * Public Governance Proposals for Protocol Parameter Changes (#338)
 *
 * Provides a transparent proposal and approval lifecycle for non-emergency
 * protocol parameters without bypassing existing timelock protections.
 */

export const GOVERNANCE_PROPOSAL_SCHEMA_VERSION = "1.0.0" as const;

export type GovernanceProposalErrorCode =
  | "INVALID_PROPOSAL"
  | "PARAMETER_NOT_GOVERNABLE"
  | "PROPOSER_NOT_ELIGIBLE"
  | "VOTER_NOT_ELIGIBLE"
  | "PROPOSAL_NOT_FOUND"
  | "VOTING_NOT_ACTIVE"
  | "DUPLICATE_VOTE"
  | "PROPOSAL_NOT_QUEUED"
  | "QUORUM_NOT_MET"
  | "APPROVAL_THRESHOLD_NOT_MET"
  | "TIMELOCK_NOT_ELAPSED"
  | "PROPOSAL_STALE"
  | "STALE_PARAMETER_STATE"
  | "INVALID_STATE_TRANSITION"
  | "UNAUTHORIZED_CANCELLATION";

export class GovernanceProposalError extends Error {
  public readonly code: GovernanceProposalErrorCode;

  constructor(code: GovernanceProposalErrorCode, message: string) {
    super(message);
    this.name = "GovernanceProposalError";
    this.code = code;
  }
}

export type ProposalStatus =
  | "active"
  | "queued"
  | "executed"
  | "defeated"
  | "expired"
  | "cancelled";

export type VoteChoice = "for" | "against" | "abstain";

export interface GovernancePolicyConfig {
  /** Allowed non-emergency parameter keys that may be changed via public proposals. */
  governableParameters: readonly string[];
  /** Minimum voting weight required to create a proposal. */
  minProposerWeight: number;
  /** Voting window duration in seconds. */
  votingWindowSeconds: number;
  /** Mandatory timelock delay in seconds after voting ends before execution. */
  timelockDelaySeconds: number;
  /** Execution grace period in seconds after timelock ETA before proposal becomes stale. */
  executionGracePeriodSeconds: number;
  /** Minimum total participating weight (in basis points of total eligible weight, 1-10000). */
  quorumBps: number;
  /** Minimum "for" share of ("for" + "against") votes in basis points (1-10000). */
  approvalBps: number;
  /** Optional guardian IDs authorized to cancel malicious or obsolete proposals. */
  guardianIds?: readonly string[];
}

export interface VoterEligibilityRecord {
  voterId: string;
  weight: number;
  eligible: boolean;
}

export interface ProposalPayload {
  parameterKey: string;
  expectedCurrentValue: string | number | boolean;
  proposedValue: string | number | boolean;
  rationale: string;
}

export interface CreateProposalInput {
  proposalId: string;
  proposerId: string;
  payload: ProposalPayload;
}

export interface GovernanceVoteRecord {
  voterId: string;
  choice: VoteChoice;
  weight: number;
  castAt: string;
}

export interface GovernanceProposal {
  schemaVersion: typeof GOVERNANCE_PROPOSAL_SCHEMA_VERSION;
  proposalId: string;
  proposerId: string;
  payload: ProposalPayload;
  status: ProposalStatus;
  createdAt: string;
  votingStartsAt: string;
  votingEndsAt: string;
  timelockEta: string;
  expiresAt: string;
  totalEligibleWeightSnapshot: number;
  quorumWeightRequired: number;
  forWeight: number;
  againstWeight: number;
  abstainWeight: number;
  votes: readonly GovernanceVoteRecord[];
  executedAt?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  cancellationReason?: string;
}

export interface GovernanceClock {
  now(): Date;
}

export class GovernanceProposalManager {
  private readonly policy: GovernancePolicyConfig;
  private readonly clock: GovernanceClock;
  private readonly governableSet: Set<string>;
  private readonly guardianSet: Set<string>;
  private readonly voters = new Map<string, VoterEligibilityRecord>();
  private readonly parameters = new Map<string, string | number | boolean>();
  private readonly proposals = new Map<string, GovernanceProposal>();

  constructor(
    policy: GovernancePolicyConfig,
    initialParameters: Record<string, string | number | boolean>,
    clock: GovernanceClock = { now: () => new Date() },
  ) {
    if (policy.votingWindowSeconds <= 0) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "votingWindowSeconds must be positive",
      );
    }
    if (policy.timelockDelaySeconds <= 0) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "timelockDelaySeconds must be positive to preserve timelock protections",
      );
    }
    if (policy.executionGracePeriodSeconds <= 0) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "executionGracePeriodSeconds must be positive",
      );
    }
    if (policy.quorumBps <= 0 || policy.quorumBps > 10000) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "quorumBps must be between 1 and 10000",
      );
    }
    if (policy.approvalBps <= 0 || policy.approvalBps > 10000) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "approvalBps must be between 1 and 10000",
      );
    }

    this.policy = policy;
    this.clock = clock;
    this.governableSet = new Set(policy.governableParameters);
    this.guardianSet = new Set(policy.guardianIds ?? []);

    for (const [key, value] of Object.entries(initialParameters)) {
      this.parameters.set(key, value);
    }
  }

  public registerVoter(record: VoterEligibilityRecord): void {
    if (!record.voterId.trim()) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "voterId must be non-empty",
      );
    }
    if (!Number.isFinite(record.weight) || record.weight < 0) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "voter weight must be a non-negative finite number",
      );
    }
    this.voters.set(record.voterId, { ...record });
  }

  public getParameter(key: string): string | number | boolean | undefined {
    return this.parameters.get(key);
  }

  /**
   * Simulates an external/emergency parameter update so governance execution
   * can detect stale parameter expectations.
   */
  public setParameterDirectly(
    key: string,
    value: string | number | boolean,
  ): void {
    this.parameters.set(key, value);
  }

  public createProposal(input: CreateProposalInput): GovernanceProposal {
    if (!input.proposalId.trim()) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "proposalId must be non-empty",
      );
    }
    if (this.proposals.has(input.proposalId)) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        `Proposal ${input.proposalId} already exists`,
      );
    }
    if (!this.governableSet.has(input.payload.parameterKey)) {
      throw new GovernanceProposalError(
        "PARAMETER_NOT_GOVERNABLE",
        `Parameter '${input.payload.parameterKey}' is not governable via public proposals`,
      );
    }
    if (!input.payload.rationale.trim()) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "Proposal rationale must be non-empty",
      );
    }
    if (input.payload.expectedCurrentValue === input.payload.proposedValue) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "proposedValue must differ from expectedCurrentValue",
      );
    }

    const currentParam = this.parameters.get(input.payload.parameterKey);
    if (currentParam !== input.payload.expectedCurrentValue) {
      throw new GovernanceProposalError(
        "STALE_PARAMETER_STATE",
        `Expected current value ${String(input.payload.expectedCurrentValue)} does not match actual ${String(currentParam)}`,
      );
    }

    const proposer = this.voters.get(input.proposerId);
    if (
      !proposer ||
      !proposer.eligible ||
      proposer.weight < this.policy.minProposerWeight
    ) {
      throw new GovernanceProposalError(
        "PROPOSER_NOT_ELIGIBLE",
        `Proposer '${input.proposerId}' does not meet eligibility or minimum weight`,
      );
    }

    const totalEligibleWeight = this.computeTotalEligibleWeight();
    if (totalEligibleWeight <= 0) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "Total eligible voting weight must be positive",
      );
    }

    const quorumWeightRequired = Math.ceil(
      (totalEligibleWeight * this.policy.quorumBps) / 10000,
    );

    const nowMs = this.clock.now().getTime();
    const votingEndsMs = nowMs + this.policy.votingWindowSeconds * 1000;
    const timelockEtaMs = votingEndsMs + this.policy.timelockDelaySeconds * 1000;
    const expiresAtMs =
      timelockEtaMs + this.policy.executionGracePeriodSeconds * 1000;

    const proposal: GovernanceProposal = {
      schemaVersion: GOVERNANCE_PROPOSAL_SCHEMA_VERSION,
      proposalId: input.proposalId,
      proposerId: input.proposerId,
      payload: { ...input.payload },
      status: "active",
      createdAt: new Date(nowMs).toISOString(),
      votingStartsAt: new Date(nowMs).toISOString(),
      votingEndsAt: new Date(votingEndsMs).toISOString(),
      timelockEta: new Date(timelockEtaMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      totalEligibleWeightSnapshot: totalEligibleWeight,
      quorumWeightRequired,
      forWeight: 0,
      againstWeight: 0,
      abstainWeight: 0,
      votes: [],
    };

    this.proposals.set(input.proposalId, proposal);
    return this.cloneProposal(proposal);
  }

  public castVote(
    proposalId: string,
    voterId: string,
    choice: VoteChoice,
  ): GovernanceProposal {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "active") {
      throw new GovernanceProposalError(
        "VOTING_NOT_ACTIVE",
        `Proposal '${proposalId}' is in status '${proposal.status}' and cannot accept votes`,
      );
    }

    const nowMs = this.clock.now().getTime();
    if (
      nowMs < Date.parse(proposal.votingStartsAt) ||
      nowMs >= Date.parse(proposal.votingEndsAt)
    ) {
      throw new GovernanceProposalError(
        "VOTING_NOT_ACTIVE",
        `Voting window for proposal '${proposalId}' is closed`,
      );
    }

    const voter = this.voters.get(voterId);
    if (!voter || !voter.eligible || voter.weight <= 0) {
      throw new GovernanceProposalError(
        "VOTER_NOT_ELIGIBLE",
        `Voter '${voterId}' is not eligible to vote`,
      );
    }

    if (proposal.votes.some((v) => v.voterId === voterId)) {
      throw new GovernanceProposalError(
        "DUPLICATE_VOTE",
        `Voter '${voterId}' has already voted on proposal '${proposalId}'`,
      );
    }

    const voteRecord: GovernanceVoteRecord = {
      voterId,
      choice,
      weight: voter.weight,
      castAt: new Date(nowMs).toISOString(),
    };

    const updatedVotes = [...proposal.votes, voteRecord];
    proposal.votes = updatedVotes;
    if (choice === "for") {
      proposal.forWeight += voter.weight;
    } else if (choice === "against") {
      proposal.againstWeight += voter.weight;
    } else {
      proposal.abstainWeight += voter.weight;
    }

    return this.cloneProposal(proposal);
  }

  /**
   * Finalizes voting once the voting window has ended, transitioning the
   * proposal to either `queued` (awaiting timelock) or `defeated`.
   */
  public finalizeVoting(proposalId: string): GovernanceProposal {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "active") {
      throw new GovernanceProposalError(
        "INVALID_STATE_TRANSITION",
        `Cannot finalize proposal '${proposalId}' from status '${proposal.status}'`,
      );
    }

    const nowMs = this.clock.now().getTime();
    if (nowMs < Date.parse(proposal.votingEndsAt)) {
      throw new GovernanceProposalError(
        "VOTING_NOT_ACTIVE",
        `Voting window for proposal '${proposalId}' has not ended yet`,
      );
    }

    const participatingWeight =
      proposal.forWeight + proposal.againstWeight + proposal.abstainWeight;
    const quorumMet = participatingWeight >= proposal.quorumWeightRequired;

    const decisiveWeight = proposal.forWeight + proposal.againstWeight;
    const approvalMet =
      decisiveWeight > 0 &&
      proposal.forWeight * 10000 >= decisiveWeight * this.policy.approvalBps;

    proposal.status = quorumMet && approvalMet ? "queued" : "defeated";
    return this.cloneProposal(proposal);
  }

  /**
   * Executes a queued proposal after the timelock ETA has elapsed and before
   * the execution grace period expires, verifying parameter state has not drifted.
   */
  public executeProposal(proposalId: string): GovernanceProposal {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "queued") {
      throw new GovernanceProposalError(
        "PROPOSAL_NOT_QUEUED",
        `Proposal '${proposalId}' must be queued before execution (current: '${proposal.status}')`,
      );
    }

    const nowMs = this.clock.now().getTime();
    if (nowMs < Date.parse(proposal.timelockEta)) {
      throw new GovernanceProposalError(
        "TIMELOCK_NOT_ELAPSED",
        `Timelock for proposal '${proposalId}' has not elapsed (ETA: ${proposal.timelockEta})`,
      );
    }

    if (nowMs > Date.parse(proposal.expiresAt)) {
      proposal.status = "expired";
      throw new GovernanceProposalError(
        "PROPOSAL_STALE",
        `Proposal '${proposalId}' expired at ${proposal.expiresAt}`,
      );
    }

    const currentParam = this.parameters.get(proposal.payload.parameterKey);
    if (currentParam !== proposal.payload.expectedCurrentValue) {
      throw new GovernanceProposalError(
        "STALE_PARAMETER_STATE",
        `Parameter '${proposal.payload.parameterKey}' changed from ${String(proposal.payload.expectedCurrentValue)} to ${String(currentParam)} before execution`,
      );
    }

    this.parameters.set(
      proposal.payload.parameterKey,
      proposal.payload.proposedValue,
    );
    proposal.status = "executed";
    proposal.executedAt = new Date(nowMs).toISOString();

    return this.cloneProposal(proposal);
  }

  public cancelProposal(
    proposalId: string,
    actorId: string,
    reason: string,
  ): GovernanceProposal {
    const proposal = this.requireProposal(proposalId);
    if (proposal.status !== "active" && proposal.status !== "queued") {
      throw new GovernanceProposalError(
        "INVALID_STATE_TRANSITION",
        `Cannot cancel proposal '${proposalId}' in status '${proposal.status}'`,
      );
    }

    const isAuthorized =
      actorId === proposal.proposerId || this.guardianSet.has(actorId);
    if (!isAuthorized) {
      throw new GovernanceProposalError(
        "UNAUTHORIZED_CANCELLATION",
        `Actor '${actorId}' is not authorized to cancel proposal '${proposalId}'`,
      );
    }
    if (!reason.trim()) {
      throw new GovernanceProposalError(
        "INVALID_PROPOSAL",
        "Cancellation reason must be non-empty",
      );
    }

    proposal.status = "cancelled";
    proposal.cancelledAt = this.clock.now().toISOString();
    proposal.cancelledBy = actorId;
    proposal.cancellationReason = reason;

    return this.cloneProposal(proposal);
  }

  public getProposal(proposalId: string): GovernanceProposal {
    return this.cloneProposal(this.requireProposal(proposalId));
  }

  private requireProposal(proposalId: string): GovernanceProposal {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      throw new GovernanceProposalError(
        "PROPOSAL_NOT_FOUND",
        `Proposal '${proposalId}' not found`,
      );
    }
    return proposal;
  }

  private computeTotalEligibleWeight(): number {
    let total = 0;
    for (const voter of this.voters.values()) {
      if (voter.eligible && voter.weight > 0) {
        total += voter.weight;
      }
    }
    return total;
  }

  private cloneProposal(proposal: GovernanceProposal): GovernanceProposal {
    return {
      ...proposal,
      payload: { ...proposal.payload },
      votes: proposal.votes.map((v) => ({ ...v })),
    };
  }
}
