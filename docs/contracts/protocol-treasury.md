# Protocol Treasury Accounting Contract

Tracks protocol-owned inflows, approved outflows, reserved liabilities, and asset-level reconciliation independently from campaign escrow accounting.

## Per-Asset Invariants

For every tracked asset in `AssetLedger`:

1. `available >= 0`, `reserved >= 0`, `disbursed >= 0`, `total_inflows >= 0`, `total_refunds >= 0`
2. `total_inflows - total_refunds == available + reserved + disbursed`
3. Expected on-chain contract balance: `expected_balance = available + reserved`
4. Reconciliation drift: `drift = observed_balance - expected_balance` (`is_reconciled == (drift == 0)`)

## Append-Only Accounting Events

Every state-mutating call appends a sequentially numbered `AccountingEvent` (`seq >= 1`) to persistent storage and publishes a Soroban contract event under topic `("treasury", asset)`:

- `FeeAccrued`
- `InflowRecorded`
- `LiabilityReserved`
- `ReservationReleased`
- `OutflowApproved`
- `OutflowDisbursed`
- `TransferFailed`
- `RefundRecorded`
- `ReconciliationChecked`

## Contract Entrypoints

- `initialize(admin, treasurer)`
- `set_treasurer(admin, new_treasurer)`
- `accrue_fee(caller, asset, amount, reference)`
- `record_inflow(caller, asset, amount, reference)`
- `reserve_liability(caller, asset, amount, reference)`
- `release_reservation(caller, asset, amount, reference)`
- `approve_outflow(caller, asset, recipient, amount, reference)`
- `disburse_outflow(caller, outflow_id)`
- `record_failed_transfer(caller, outflow_id)`
- `record_refund(caller, asset, amount, reference)`
- `reconcile_asset(caller, asset, observed_balance)`
- `get_asset_ledger(asset)`, `get_outflow(outflow_id)`, `get_event_count()`, `get_events(start_seq, limit)`
