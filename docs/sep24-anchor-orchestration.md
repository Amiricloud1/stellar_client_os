# SEP-24 Anchor Deposit and Withdrawal Orchestration

Connects fiat on/off-ramp flows to the SEP-24 interactive anchor protocol without coupling provider-specific states to campaign domain models (`packages/sdk/src/sep24-orchestrator.ts`).

## State Mapping

| SEP-24 Provider Status | Domain Status | User Action Required | Terminal |
| --- | --- | --- | --- |
| `incomplete`, `pending_user_transfer_start`, `pending_trust`, `pending_user` | `awaiting_user_action` | Yes | No |
| `pending_user_transfer_complete`, `pending_external`, `pending_anchor`, `pending_stellar` | `processing` | No | No |
| `completed` | `completed` | No | Yes |
| `expired` | `expired` | No | Yes |
| `refunded`, `no_market`, `too_small`, `too_large`, `error` | `failed` | No | Yes |

## Orchestration Lifecycle

1. `initiateDeposit(request)` / `initiateWithdrawal(request)` creates a correlated `Sep24Session` with `interactiveUrl` and `anchorTransactionId`.
2. `handleCallback(payload)` correlates anchor callbacks by `id` or `external_transaction_id` and updates state idempotently.
3. `pollTransaction(correlationId, options)` polls until terminal state, explicit user-action pause (`stopOnUserAction`), max attempts, or timeout.
4. `cancelSession(correlationId, reason)` transitions non-terminal sessions to `cancelled`.
