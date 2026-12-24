#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, Symbol};

fn setup_treasury(
    env: &Env,
) -> (
    ProtocolTreasuryContractClient<'_>,
    Address,
    Address,
    Address,
) {
    let contract_id = env.register(ProtocolTreasuryContract, ());
    let client = ProtocolTreasuryContractClient::new(env, &contract_id);
    let admin = Address::generate(env);
    let treasurer = Address::generate(env);
    let asset = Address::generate(env);
    env.mock_all_auths();
    client.initialize(&admin, &treasurer);
    (client, admin, treasurer, asset)
}

#[test]
fn test_initialize_and_double_init_fails() {
    let env = Env::default();
    let (client, admin, treasurer, _) = setup_treasury(&env);
    let res = client.try_initialize(&admin, &treasurer);
    assert_eq!(res, Err(Ok(TreasuryError::AlreadyInitialized)));
}

#[test]
fn test_unauthorized_caller_rejected() {
    let env = Env::default();
    let (client, _, _, asset) = setup_treasury(&env);
    let attacker = Address::generate(&env);
    let res = client.try_accrue_fee(&attacker, &asset, &100, &Symbol::new(&env, "fee"));
    assert_eq!(res, Err(Ok(TreasuryError::Unauthorized)));
}

#[test]
fn test_invalid_amounts_rejected() {
    let env = Env::default();
    let (client, _, treasurer, asset) = setup_treasury(&env);
    assert_eq!(
        client.try_accrue_fee(&treasurer, &asset, &0, &Symbol::new(&env, "zero")),
        Err(Ok(TreasuryError::InvalidAmount))
    );
    assert_eq!(
        client.try_record_inflow(&treasurer, &asset, &-50, &Symbol::new(&env, "neg")),
        Err(Ok(TreasuryError::InvalidAmount))
    );
}

#[test]
fn test_fee_accrual_outflow_disbursement_and_reconciliation() {
    let env = Env::default();
    let (client, _, treasurer, asset) = setup_treasury(&env);
    let recipient = Address::generate(&env);

    client.accrue_fee(&treasurer, &asset, &1_000, &Symbol::new(&env, "fee_1"));
    client.record_inflow(&treasurer, &asset, &500, &Symbol::new(&env, "inflow_1"));

    let outflow = client.approve_outflow(
        &treasurer,
        &asset,
        &recipient,
        &400,
        &Symbol::new(&env, "grant_1"),
    );
    assert_eq!(outflow.status, OutflowStatus::Approved);

    let ledger_mid = client.get_asset_ledger(&asset);
    assert_eq!(ledger_mid.available, 1_100);
    assert_eq!(ledger_mid.reserved, 400);
    assert_eq!(ledger_mid.disbursed, 0);

    let disbursed = client.disburse_outflow(&treasurer, &outflow.outflow_id);
    assert_eq!(disbursed.status, OutflowStatus::Disbursed);

    let report_exact = client.reconcile_asset(&treasurer, &asset, &1_100);
    assert!(report_exact.is_reconciled);
    assert_eq!(report_exact.drift, 0);
    assert_eq!(report_exact.expected_balance, 1_100);
    assert_eq!(report_exact.disbursed, 400);

    // Detect positive and negative reconciliation drift.
    let report_surplus = client.reconcile_asset(&treasurer, &asset, &1_175);
    assert!(!report_surplus.is_reconciled);
    assert_eq!(report_surplus.drift, 75);

    let report_deficit = client.reconcile_asset(&treasurer, &asset, &1_050);
    assert!(!report_deficit.is_reconciled);
    assert_eq!(report_deficit.drift, -50);

    // Verify append-only accounting event log.
    assert_eq!(client.get_event_count(), 7);
    let events = client.get_events(&1, &10);
    assert_eq!(events.len(), 7);
    assert_eq!(events.get(0).unwrap().kind, AccountingEventKind::FeeAccrued);
    assert_eq!(
        events.get(3).unwrap().kind,
        AccountingEventKind::OutflowDisbursed
    );
}

#[test]
fn test_failed_transfer_and_refund_flows() {
    let env = Env::default();
    let (client, _, treasurer, asset) = setup_treasury(&env);
    let recipient = Address::generate(&env);

    client.accrue_fee(&treasurer, &asset, &1_000, &Symbol::new(&env, "fee"));
    let outflow = client.approve_outflow(
        &treasurer,
        &asset,
        &recipient,
        &600,
        &Symbol::new(&env, "payout"),
    );

    let failed = client.record_failed_transfer(&treasurer, &outflow.outflow_id);
    assert_eq!(failed.status, OutflowStatus::Failed);

    // Double failure or disbursing a failed outflow must be rejected.
    assert_eq!(
        client.try_disburse_outflow(&treasurer, &outflow.outflow_id),
        Err(Ok(TreasuryError::InvalidOutflowState))
    );

    let ledger = client.record_refund(&treasurer, &asset, &250, &Symbol::new(&env, "rebate"));
    assert_eq!(ledger.available, 750);
    assert_eq!(ledger.reserved, 0);
    assert_eq!(ledger.total_refunds, 250);
    assert_eq!(ledger.failed_transfers, 1);

    let report = client.reconcile_asset(&treasurer, &asset, &750);
    assert!(report.is_reconciled);
}

/// Deterministic XorShift64 PRNG for property-based testing without external crates.
struct DeterministicRng(u64);

impl DeterministicRng {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn next_range(&mut self, max_exclusive: u64) -> u64 {
        self.next_u64() % max_exclusive
    }
}

/// Property-based test exercising 150 deterministic pseudo-random operations
/// across fee accrual, refunds, reservations, approvals, disbursements,
/// failed transfers, and reconciliation drift checks.
#[test]
fn test_property_per_asset_invariants_and_reconciliation_drift() {
    let env = Env::default();
    let (client, _, treasurer, asset_a) = setup_treasury(&env);
    let asset_b = Address::generate(&env);
    let recipient = Address::generate(&env);
    let mut rng = DeterministicRng(0x5EED_CAFE_BABE_1337);

    let mut pending_outflows_a: [u64; 32] = [0; 32];
    let mut pending_len_a: usize = 0;

    for step in 0..150u64 {
        let asset = if step % 3 == 0 {
            asset_b.clone()
        } else {
            asset_a.clone()
        };
        let op = rng.next_range(7);
        let amount = (rng.next_range(5_000) + 1) as i128;

        match op {
            0 => {
                client.accrue_fee(&treasurer, &asset, &amount, &Symbol::new(&env, "p_fee"));
            }
            1 => {
                client.record_inflow(&treasurer, &asset, &amount, &Symbol::new(&env, "p_in"));
            }
            2 => {
                let ledger = client.get_asset_ledger(&asset);
                if ledger.available >= amount {
                    client.reserve_liability(
                        &treasurer,
                        &asset,
                        &amount,
                        &Symbol::new(&env, "p_res"),
                    );
                }
            }
            3 => {
                let ledger = client.get_asset_ledger(&asset);
                if ledger.reserved >= amount {
                    client.release_reservation(
                        &treasurer,
                        &asset,
                        &amount,
                        &Symbol::new(&env, "p_rel"),
                    );
                }
            }
            4 => {
                let ledger = client.get_asset_ledger(&asset);
                if ledger.available >= amount && asset == asset_a && pending_len_a < 32 {
                    let rec = client.approve_outflow(
                        &treasurer,
                        &asset,
                        &recipient,
                        &amount,
                        &Symbol::new(&env, "p_app"),
                    );
                    pending_outflows_a[pending_len_a] = rec.outflow_id;
                    pending_len_a += 1;
                }
            }
            5 => {
                if pending_len_a > 0 {
                    pending_len_a -= 1;
                    let oid = pending_outflows_a[pending_len_a];
                    if step % 2 == 0 {
                        client.disburse_outflow(&treasurer, &oid);
                    } else {
                        client.record_failed_transfer(&treasurer, &oid);
                    }
                }
            }
            _ => {
                let ledger = client.get_asset_ledger(&asset);
                if ledger.available >= amount {
                    client.record_refund(
                        &treasurer,
                        &asset,
                        &amount,
                        &Symbol::new(&env, "p_ref"),
                    );
                }
            }
        }

        // Assert per-asset invariants hold after every transition.
        for checked_asset in [&asset_a, &asset_b] {
            let l = client.get_asset_ledger(checked_asset);
            assert!(l.available >= 0);
            assert!(l.reserved >= 0);
            assert!(l.disbursed >= 0);
            assert_eq!(
                l.total_inflows - l.total_refunds,
                l.available + l.reserved + l.disbursed
            );

            let expected_balance = l.available + l.reserved;
            let exact = client.reconcile_asset(&treasurer, checked_asset, &expected_balance);
            assert!(exact.is_reconciled);
            assert_eq!(exact.drift, 0);

            let drifted =
                client.reconcile_asset(&treasurer, checked_asset, &(expected_balance + 17));
            assert!(!drifted.is_reconciled);
            assert_eq!(drifted.drift, 17);
        }
    }
}
