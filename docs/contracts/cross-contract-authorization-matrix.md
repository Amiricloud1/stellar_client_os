# Cross-Contract Authorization Matrix & Executable Policy Test Specification

This document pairs the machine-readable cross-contract authorization matrix (`docs/contracts/authorization-policy-matrix.json`) with positive and negative policy test requirements for every privileged Soroban entry point inventoried in `docs/contracts/privileged-roles-and-authorization.md`.

## 1. Reviewed Entry-Point Authorization Matrix

| Contract | Entry Point | Permitted Principal(s) | Required Auth Call | Expected Rejection Error | Positive Policy Test | Negative Policy Test |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `campaign-funding` | `initialize` | Uninitialized Admin | `admin.require_auth()` | `AlreadyInitialized` | `test_initialize_by_admin_succeeds` | `test_reinitialize_rejected` |
| `campaign-funding` | `set_fee_rate` | Protocol Admin | `admin.require_auth()` | `Error::Unauthorized` (`#3`) | `test_admin_set_fee_rate` | `test_non_admin_set_fee_rate_rejected` |
| `campaign-funding` | `claim_funds` | Campaign Creator | `creator.require_auth()` | `Error::Unauthorized` (`#3`) | `test_creator_claim_funds` | `test_stranger_claim_funds_rejected` |
| `campaign-funding` | `approve_tree_verification` | Assigned Verifier | `verifier.require_auth()` | `Error::UnauthorizedVerifier` (`#42`) | `test_assigned_verifier_approves` | `test_unassigned_verifier_rejected` |
| `donor-verification` | `update_root` | Protocol Admin | `admin.require_auth()` | `Error::NotAdmin` (`#1`) | `test_admin_update_root` | `test_non_admin_update_root_rejected` |
| `donor-verification` | `revoke_nullifier` | Protocol Admin | `admin.require_auth()` | `Error::NotAdmin` (`#1`) | `test_admin_revoke_nullifier` | `test_non_admin_revoke_nullifier_rejected` |
| `payment-stream` | `pause_stream` | Sender / Delegate | `caller.require_auth()` | `Error::Unauthorized` (`#3`) | `test_sender_pause_stream` | `test_recipient_cannot_pause_stream` |
| `payment-stream` | `cancel_stream` | Stream Sender | `sender.require_auth()` | `Error::Unauthorized` (`#3`) | `test_sender_cancel_stream` | `test_third_party_cancel_rejected` |
| `payment-stream` | `withdraw` | Recipient / Delegate | `caller.require_auth()` | `Error::Unauthorized` (`#3`) | `test_recipient_withdraw` | `test_sender_cannot_withdraw_recipient_funds` |
| `upgrade-proxy` | `approve_upgrade` | Multisig Approver | `approver.require_auth()` | `Error::Unauthorized` (`#3`) | `test_approver_quorum_upgrade` | `test_non_approver_upgrade_rejected` |
| `upgrade-proxy` | `emergency_rollback` | Protocol Admin | `admin.require_auth()` | `Error::Unauthorized` (`#3`) | `test_admin_emergency_rollback` | `test_stranger_emergency_rollback_rejected` |

## 2. Policy Enforcement Invariants

1. **Zero Implicit Caller Trust:** Every mutating entry point in `docs/contracts/authorization-policy-matrix.json` MUST invoke `require_auth()` on the stored role principal before mutating persistent or instance storage.
2. **Paired Positive & Negative Verification:** No entry point may be added to a contract crate without both a positive authorized-principal test and a negative unauthorized-principal test asserting the exact contract error code (`#1`, `#3`, `#42`) and unchanged contract state.
