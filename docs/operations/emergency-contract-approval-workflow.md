# Operator Approval Workflow for Emergency Contract Actions

This specification defines the dual-operator approval workflow and immutable audit record binding for emergency Soroban contract interventions (`UpgradeProxyContract.emergency_rollback`, stream/escrow emergency pause, and compromised verifier revocation).

## 1. Mandatory Bound Fields

Every emergency action binds all seven cryptographic and operational fields into a single immutable record validated by `docs/operations/emergency-approval-record.schema.json`:

1. **Action Payload & Digest (`actionPayload`, `payloadDigestSha256`):** Canonical JSON arguments for the contract call plus their SHA-256 digest; execution MUST abort if the live invocation arguments differ by a single byte.
2. **Target Network (`targetNetwork`, `networkPassphrase`, `contractId`):** Explicitly binds `testnet` or `mainnet` along with `NETWORK_PASSPHRASES` (`packages/sdk/src/deployment-credentials.ts`) to prevent cross-network replay.
3. **Bounded Expiry (`proposedAt`, `expiresAt`):** Hard TTL window (maximum `3600` seconds for emergency actions); expired approvals transition deterministically to `EXPIRED` and cannot be executed.
4. **Proposer (`proposer`):** Public Stellar `G...` address of the initiating operator.
5. **Distinct Approver (`approver`):** Public Stellar `G...` address of the second-party reviewer; `proposer === approver` MUST be rejected (`SEPARATION_OF_DUTIES_VIOLATION`).
6. **Execution Result (`executionResult`):** Terminal outcome (`EXECUTED`, `REJECTED`, `EXPIRED`, `FAILED`), UTC timestamp, Stellar `transactionHash`, and `ledgerSequence`.

## 2. Secret-Free Immutability Guarantees

- Audit records reuse `sanitizeMetadata` from `packages/sdk/src/audit.ts` so secret keys (`S...`), RPC tokens, and signing credentials are never persisted.
- Once sealed with `executionResult`, records are append-only and retained under the privileged administrative audit policy (`docs/operations/component-ownership-runbook.md`).
