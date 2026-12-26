# Public Governance Proposals (#338)

`GovernanceProposalManager` in `packages/sdk/src/governance-proposals.ts` provides a deterministic proposal and approval lifecycle for non-emergency protocol parameter changes.

## Key Invariants

- **Non-Emergency Allowlist**: Only explicitly configured `governableParameters` can be proposed.
- **Eligibility & Quorum**: Proposals require minimum proposer weight; voting enforces eligibility, one vote per voter, voting windows, and quorum/approval thresholds.
- **Timelock Protection**: Approved proposals transition to `queued` and cannot execute until `timelockEta` elapses.
- **Stale & Drift Guards**: Proposals expire after `executionGracePeriodSeconds` and reject execution if the underlying parameter changed from `expectedCurrentValue`.
- **Cancellation**: Only the proposer or a configured guardian may cancel an active or queued proposal.

## Schema

See `docs/schemas/governance-proposal-v1.schema.json`.
