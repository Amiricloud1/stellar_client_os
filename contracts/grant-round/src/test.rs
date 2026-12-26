#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, BytesN, Env};

fn setup() -> (Env, GrantRoundContractClient<'static>, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(GrantRoundContract, ());
    let client = GrantRoundContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    (env, client, admin)
}

#[test]
fn test_full_grant_round_lifecycle_and_budget_conservation() {
    let (env, client, admin) = setup();
    let reviewer = Address::generate(&env);
    let applicant1 = Address::generate(&env);
    let applicant2 = Address::generate(&env);

    let snapshot = BytesN::from_array(&env, &[1u8; 32]);
    let round_id = client.create_round(&admin, &10_000, &snapshot);
    client.add_reviewer(&round_id, &reviewer);

    // Phase guard: cannot submit while in Draft.
    let prop1 = BytesN::from_array(&env, &[2u8; 32]);
    assert_eq!(
        client.try_submit_application(&round_id, &applicant1, &6_000, &prop1),
        Err(Ok(GrantRoundError::InvalidPhase))
    );

    client.open_applications(&round_id);
    let app1 = client.submit_application(&round_id, &applicant1, &6_000, &prop1);
    let prop2 = BytesN::from_array(&env, &[3u8; 32]);
    let app2 = client.submit_application(&round_id, &applicant2, &5_000, &prop2);

    client.start_review(&round_id);

    // Approve app1 for 6_000.
    let ref1 = BytesN::from_array(&env, &[10u8; 32]);
    client.record_decision(
        &round_id,
        &app1,
        &reviewer,
        &DecisionStatus::Approved,
        &6_000,
        &ref1,
    );

    // Decision immutability: second decision on app1 must fail.
    assert_eq!(
        client.try_record_decision(
            &round_id,
            &app1,
            &reviewer,
            &DecisionStatus::Rejected,
            &0,
            &ref1,
        ),
        Err(Ok(GrantRoundError::DecisionAlreadyRecorded))
    );

    // Budget conservation: approving 5_000 for app2 exceeds 10_000 total budget.
    let ref2 = BytesN::from_array(&env, &[11u8; 32]);
    assert_eq!(
        client.try_record_decision(
            &round_id,
            &app2,
            &reviewer,
            &DecisionStatus::Approved,
            &5_000,
            &ref2,
        ),
        Err(Ok(GrantRoundError::BudgetExceeded))
    );

    // Approve app2 for 3_000 (within remaining 4_000 budget).
    client.record_decision(
        &round_id,
        &app2,
        &reviewer,
        &DecisionStatus::Approved,
        &3_000,
        &ref2,
    );

    client.start_settlement(&round_id);

    // Cannot finalize before all approved allocations are settled.
    assert_eq!(
        client.try_finalize_round(&round_id),
        Err(Ok(GrantRoundError::PendingSettlements))
    );

    assert_eq!(client.settle_allocation(&round_id, &app1), 6_000);
    // Double settlement is rejected.
    assert_eq!(
        client.try_settle_allocation(&round_id, &app1),
        Err(Ok(GrantRoundError::AlreadySettled))
    );
    assert_eq!(client.settle_allocation(&round_id, &app2), 3_000);

    let refunded = client.finalize_round(&round_id);
    assert_eq!(refunded, 1_000);

    let round = client.get_round(&round_id);
    assert_eq!(round.phase, RoundPhase::Settled);
    assert_eq!(round.budget_settled + round.budget_refunded, round.budget_total);
}

#[test]
fn test_reviewer_conflict_and_unauthorized_reviewer() {
    let (env, client, admin) = setup();
    let reviewer = Address::generate(&env);
    let outsider = Address::generate(&env);
    let applicant = Address::generate(&env);

    let snapshot = BytesN::from_array(&env, &[4u8; 32]);
    let round_id = client.create_round(&admin, &5_000, &snapshot);
    client.add_reviewer(&round_id, &reviewer);
    client.declare_conflict(&round_id, &admin, &reviewer, &applicant);

    client.open_applications(&round_id);
    let prop = BytesN::from_array(&env, &[5u8; 32]);
    let app_id = client.submit_application(&round_id, &applicant, &2_000, &prop);
    client.start_review(&round_id);

    let dec_ref = BytesN::from_array(&env, &[6u8; 32]);
    // Unauthorized reviewer rejected.
    assert_eq!(
        client.try_record_decision(
            &round_id,
            &app_id,
            &outsider,
            &DecisionStatus::Approved,
            &2_000,
            &dec_ref,
        ),
        Err(Ok(GrantRoundError::ReviewerNotAuthorized))
    );

    // Conflicted reviewer rejected.
    assert_eq!(
        client.try_record_decision(
            &round_id,
            &app_id,
            &reviewer,
            &DecisionStatus::Approved,
            &2_000,
            &dec_ref,
        ),
        Err(Ok(GrantRoundError::ReviewerConflict))
    );
}

#[test]
fn test_round_cancellation_conserves_full_budget() {
    let (env, client, admin) = setup();
    let snapshot = BytesN::from_array(&env, &[7u8; 32]);
    let round_id = client.create_round(&admin, &8_000, &snapshot);
    client.open_applications(&round_id);

    let refunded = client.cancel_round(&round_id);
    assert_eq!(refunded, 8_000);

    let round = client.get_round(&round_id);
    assert_eq!(round.phase, RoundPhase::Cancelled);
    assert_eq!(round.budget_settled, 0);
    assert_eq!(round.budget_refunded, round.budget_total);
}
