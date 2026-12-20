#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, testutils::Ledger, Address, Bytes, Env, String, Vec};

fn setup_tree_env(env: &Env) -> CampaignVerificationAuditContractClient<'_> {
    env.mock_all_auths();
    env.ledger().set_timestamp(1700000000);
    let contract_id = env.register_contract(None, CampaignVerificationAuditContract);
    let client = CampaignVerificationAuditContractClient::new(env, &contract_id);
    let admin = Address::generate(env);
    client.initialize(&admin);
    client
}

fn tree_ids(env: &Env, values: &[u32]) -> Vec<u32> {
    let mut ids = Vec::new(env);
    for value in values {
        ids.push_back(*value);
    }
    ids
}

fn photo_hashes(env: &Env, count: u32) -> Vec<Bytes> {
    let mut hashes = Vec::new(env);
    for i in 0..count {
        hashes.push_back(Bytes::from_slice(env, &[i as u8, 1, 2, 3]));
    }
    hashes
}

#[test]
fn test_verification_audit_flow() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1700000000);

    let contract_id = env.register_contract(None, CampaignVerificationAuditContract);
    let client = CampaignVerificationAuditContractClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let submitter = Address::generate(&env);
    let verifier = Address::generate(&env);

    client.initialize(&admin);

    let campaign_id = 101u64;

    // 1. Initial status check
    assert_eq!(
        client.get_verification_status(&campaign_id),
        VerificationStatus::Unsubmitted
    );
    assert_eq!(client.get_activity_count(&campaign_id), 0);

    // 2. Submit for review
    let sub_notes = String::from_str(
        &env,
        "Campaign milestone 1 planting completed, requesting review",
    );
    let act_id1 = client.log_submitted_for_review(&campaign_id, &submitter, &sub_notes);
    assert_eq!(act_id1, 1);
    assert_eq!(
        client.get_verification_status(&campaign_id),
        VerificationStatus::UnderReview
    );

    // 3. Verifier comments
    let comments = String::from_str(&env, "Please upload clear geotagged photos of row 4");
    let act_id2 = client.log_verifier_comments(&campaign_id, &verifier, &comments);
    assert_eq!(act_id2, 2);

    // 4. Photo uploaded
    let photo_hash = String::from_str(&env, "a1b2c3d4e5f60718");
    let act_id3 = client.log_photo_uploaded(&campaign_id, &submitter, &photo_hash);
    assert_eq!(act_id3, 3);

    // 5. Approved
    let approval_note = String::from_str(
        &env,
        "Geotagged photos verified, tree counts match milestone target.",
    );
    let act_id4 = client.log_approved(&campaign_id, &verifier, &approval_note);
    assert_eq!(act_id4, 4);
    assert_eq!(
        client.get_verification_status(&campaign_id),
        VerificationStatus::Approved
    );

    // 6. Verify audit trail immutability & count
    assert_eq!(client.get_activity_count(&campaign_id), 4);
    let trail = client.get_audit_trail(&campaign_id);
    assert_eq!(trail.len(), 4);

    let entry1 = trail.get(0).unwrap();
    assert_eq!(entry1.id, 1);
    assert_eq!(entry1.activity_type, ActivityType::SubmittedForReview);
    assert_eq!(entry1.actor, submitter);
    assert_eq!(entry1.timestamp, 1700000000);

    let entry2 = trail.get(1).unwrap();
    assert_eq!(entry2.id, 2);
    assert_eq!(entry2.activity_type, ActivityType::VerifierComments);
    assert_eq!(entry2.actor, verifier);

    let entry3 = trail.get(2).unwrap();
    assert_eq!(entry3.id, 3);
    assert_eq!(entry3.activity_type, ActivityType::PhotoUploaded);
    assert_eq!(entry3.actor, submitter);

    let entry4 = trail.get(3).unwrap();
    assert_eq!(entry4.id, 4);
    assert_eq!(entry4.activity_type, ActivityType::Approved);
    assert_eq!(entry4.actor, verifier);
}

#[test]
fn test_rejection_flow() {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, CampaignVerificationAuditContract);
    let client = CampaignVerificationAuditContractClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let submitter = Address::generate(&env);
    let verifier = Address::generate(&env);

    client.initialize(&admin);

    let campaign_id = 202u64;
    client.log_submitted_for_review(
        &campaign_id,
        &submitter,
        &String::from_str(&env, "Submit milestone"),
    );

    let reason = String::from_str(
        &env,
        "Perceptual photo hash indicates stock photo duplicate",
    );
    client.log_rejected(&campaign_id, &verifier, &reason);

    assert_eq!(
        client.get_verification_status(&campaign_id),
        VerificationStatus::Rejected
    );
    assert_eq!(client.get_activity_count(&campaign_id), 2);
}

#[test]
fn test_verify_trees_batch_happy_path() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let verifier = Address::generate(&env);

    let ids = tree_ids(&env, &[11, 22, 33]);
    let gps = String::from_str(&env, "12.9716,77.5946");
    let photos = photo_hashes(&env, 5);

    let verified = client.verify_trees_batch(&verifier, &ids, &gps, &photos);
    assert_eq!(verified, 3);

    for tree_id in [11u32, 22, 33] {
        let record = client.get_tree_verification(&tree_id).unwrap();
        assert_eq!(record.tree_id, tree_id);
        assert_eq!(record.gps, gps);
        assert_eq!(record.verifier, verifier);
        assert_eq!(record.photo_hashes.len(), 5);
        assert_eq!(record.timestamp, 1700000000);
    }

    assert!(client.get_tree_verification(&44).is_none());
}

#[test]
fn test_verify_trees_batch_empty_batch_rejected() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let verifier = Address::generate(&env);

    let result = client.try_verify_trees_batch(
        &verifier,
        &Vec::<u32>::new(&env),
        &String::from_str(&env, "12.9716,77.5946"),
        &photo_hashes(&env, 1),
    );
    assert_eq!(result, Err(Ok(AuditError::EmptyBatch)));
}

#[test]
fn test_verify_trees_batch_over_max_rejected() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let verifier = Address::generate(&env);

    let mut ids = Vec::new(&env);
    for i in 0..(MAX_BATCH_SIZE + 1) {
        ids.push_back(i + 1);
    }

    let result = client.try_verify_trees_batch(
        &verifier,
        &ids,
        &String::from_str(&env, "12.9716,77.5946"),
        &photo_hashes(&env, 5),
    );
    assert_eq!(result, Err(Ok(AuditError::BatchTooLarge)));
}

#[test]
fn test_verify_trees_batch_duplicate_ids_rejected() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let verifier = Address::generate(&env);

    let result = client.try_verify_trees_batch(
        &verifier,
        &tree_ids(&env, &[5, 6, 5]),
        &String::from_str(&env, "12.9716,77.5946"),
        &photo_hashes(&env, 1),
    );
    assert_eq!(result, Err(Ok(AuditError::DuplicateTreeId)));

    assert!(client.get_tree_verification(&5).is_none());
    assert!(client.get_tree_verification(&6).is_none());
}

#[test]
fn test_verify_trees_batch_unauthorized_verifier_rejected() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let verifier = Address::generate(&env);

    // Disable the auth mocking used for setup so the unsigned call fails.
    env.set_auths(&[]);

    let result = client.try_verify_trees_batch(
        &verifier,
        &tree_ids(&env, &[7, 8]),
        &String::from_str(&env, "12.9716,77.5946"),
        &photo_hashes(&env, 1),
    );
    assert!(result.is_err());
    assert!(client.get_tree_verification(&7).is_none());
    assert!(client.get_tree_verification(&8).is_none());
}

#[test]
fn test_verify_trees_batch_is_atomic_on_mid_batch_failure() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let verifier = Address::generate(&env);
    let gps = String::from_str(&env, "12.9716,77.5946");

    // Tree id 0 is invalid and sits in the middle of the batch. Because the
    // whole batch is validated before any write, trees 100 and 200 must not
    // be persisted.
    let result = client.try_verify_trees_batch(
        &verifier,
        &tree_ids(&env, &[100, 0, 200]),
        &gps,
        &photo_hashes(&env, 2),
    );
    assert_eq!(result, Err(Ok(AuditError::InvalidTreeId)));
    assert!(client.get_tree_verification(&100).is_none());
    assert!(client.get_tree_verification(&200).is_none());

    // A tree that is already verified also aborts the whole batch before any
    // sibling record is written.
    client.verify_tree(&verifier, &300, &gps, &photo_hashes(&env, 1));
    let result = client.try_verify_trees_batch(
        &verifier,
        &tree_ids(&env, &[400, 300]),
        &gps,
        &photo_hashes(&env, 1),
    );
    assert_eq!(result, Err(Ok(AuditError::TreeAlreadyVerified)));
    assert!(client.get_tree_verification(&400).is_none());
}

#[test]
fn test_reviewer_comment_flow_with_evidence_reference() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let reviewer = Address::generate(&env);
    let campaign_id = 77u64;
    let evidence_version = 3u32;

    let body = String::from_str(&env, "Row 4 photos look duplicated, please re-upload");
    let comment_id = client.add_reviewer_comment(&campaign_id, &reviewer, &evidence_version, &body);
    assert_eq!(comment_id, 1);

    let comment = client.get_reviewer_comment(&campaign_id, &comment_id).unwrap();
    assert_eq!(comment.id, 1);
    assert_eq!(comment.campaign_id, campaign_id);
    assert_eq!(comment.reviewer, reviewer);
    assert_eq!(comment.evidence_version, evidence_version);
    assert_eq!(comment.body, body);
    assert_eq!(comment.timestamp, 1700000000);
    assert!(!comment.resolved);

    // Resolution preserves attribution and records the resolver.
    env.ledger().set_timestamp(1700000100);
    let resolver = Address::generate(&env);
    client.resolve_reviewer_comment(&campaign_id, &comment_id, &resolver);

    let resolved = client.get_reviewer_comment(&campaign_id, &comment_id).unwrap();
    assert!(resolved.resolved);
    assert_eq!(resolved.reviewer, reviewer);
    assert_eq!(resolved.resolved_by, Some(resolver.clone()));
    assert_eq!(resolved.resolved_at, Some(1700000100));
    assert_eq!(resolved.body, body);
    assert_eq!(resolved.timestamp, 1700000000);

    assert_eq!(client.get_reviewer_comment_count(&campaign_id), 1);
}

#[test]
fn test_reviewer_comment_unauthorized_author_rejected() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let reviewer = Address::generate(&env);

    // Disable the auth mocking used for setup so the unsigned call fails.
    env.set_auths(&[]);

    let result = client.try_add_reviewer_comment(
        &55u64,
        &reviewer,
        &1u32,
        &String::from_str(&env, "Unsigned comment"),
    );
    assert!(result.is_err());
    assert_eq!(client.get_reviewer_comment_count(&55), 0);
}

#[test]
fn test_reviewer_comment_stale_evidence_version_rejected() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let reviewer = Address::generate(&env);
    let campaign_id = 88u64;

    client.set_latest_evidence_version(&campaign_id, &5u32);

    let result = client.try_add_reviewer_comment(
        &campaign_id,
        &reviewer,
        &4u32,
        &String::from_str(&env, "Commenting on stale evidence"),
    );
    assert_eq!(result, Err(Ok(AuditError::StaleEvidenceVersion)));
    assert_eq!(client.get_reviewer_comment_count(&campaign_id), 0);

    // Commenting on the current version succeeds.
    let comment_id = client.add_reviewer_comment(
        &campaign_id,
        &reviewer,
        &5u32,
        &String::from_str(&env, "Commenting on current evidence"),
    );
    assert_eq!(comment_id, 1);
}

#[test]
fn test_reviewer_comment_idempotent_retry() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let reviewer = Address::generate(&env);
    let campaign_id = 99u64;
    let body = String::from_str(&env, "Please add GPS metadata");

    let first = client.add_reviewer_comment(&campaign_id, &reviewer, &1u32, &body);
    // Retrying the identical submission returns the original id and does not
    // create a duplicate comment.
    let retry = client.add_reviewer_comment(&campaign_id, &reviewer, &1u32, &body);
    assert_eq!(first, retry);
    assert_eq!(client.get_reviewer_comment_count(&campaign_id), 1);

    // Resolving twice is idempotent and keeps the original resolution data.
    let resolver = Address::generate(&env);
    client.resolve_reviewer_comment(&campaign_id, &first, &resolver);
    env.ledger().set_timestamp(1700000500);
    client.resolve_reviewer_comment(&campaign_id, &first, &resolver);
    let comment = client.get_reviewer_comment(&campaign_id, &first).unwrap();
    assert!(comment.resolved);
    assert_eq!(comment.resolved_at, Some(1700000000));
}

#[test]
fn test_resolve_unknown_reviewer_comment_rejected() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let resolver = Address::generate(&env);

    let result = client.try_resolve_reviewer_comment(&1u64, &42u64, &resolver);
    assert_eq!(result, Err(Ok(AuditError::CommentNotFound)));
}

#[test]
fn test_get_audit_trail_paginated_empty() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let (entries, next_cursor) = client.get_audit_trail_paginated(&999, &None, &10);
    assert_eq!(entries.len(), 0);
    assert_eq!(next_cursor, None);
}

#[test]
fn test_get_audit_trail_paginated_boundaries_and_cursors() {
    let env = Env::default();
    let client = setup_tree_env(&env);
    let submitter = Address::generate(&env);
    let verifier = Address::generate(&env);
    let campaign_id = 42u64;

    // Log 5 distinct activities
    client.log_submitted_for_review(&campaign_id, &submitter, &String::from_str(&env, "Submit"));
    client.log_verifier_comments(&campaign_id, &verifier, &String::from_str(&env, "Comment 1"));
    client.log_photo_uploaded(&campaign_id, &submitter, &String::from_str(&env, "hash1"));
    client.log_verifier_comments(&campaign_id, &verifier, &String::from_str(&env, "Comment 2"));
    client.log_approved(&campaign_id, &verifier, &String::from_str(&env, "Approved"));

    // Page 1: limit 2, start from None -> items with id 1, 2
    let (page1, cursor1) = client.get_audit_trail_paginated(&campaign_id, &None, &2);
    assert_eq!(page1.len(), 2);
    assert_eq!(page1.get(0).unwrap().id, 1);
    assert_eq!(page1.get(1).unwrap().id, 2);
    assert_eq!(cursor1, Some(2));

    // Page 2: limit 2, start from cursor1 -> items with id 3, 4
    let (page2, cursor2) = client.get_audit_trail_paginated(&campaign_id, &cursor1, &2);
    assert_eq!(page2.len(), 2);
    assert_eq!(page2.get(0).unwrap().id, 3);
    assert_eq!(page2.get(1).unwrap().id, 4);
    assert_eq!(cursor2, Some(4));

    // Page 3: limit 2, start from cursor2 -> item with id 5
    let (page3, cursor3) = client.get_audit_trail_paginated(&campaign_id, &cursor2, &2);
    assert_eq!(page3.len(), 1);
    assert_eq!(page3.get(0).unwrap().id, 5);
    assert_eq!(cursor3, None); // End of log

    // Repeated cursor query returns same page deterministically
    let (page2_repeated, cursor2_repeated) = client.get_audit_trail_paginated(&campaign_id, &cursor1, &2);
    assert_eq!(page2, page2_repeated);
    assert_eq!(cursor2, cursor2_repeated);

    // Invalid cursor beyond last id returns empty list
    let (page_empty, cursor_empty) = client.get_audit_trail_paginated(&campaign_id, &Some(100), &2);
    assert_eq!(page_empty.len(), 0);
    assert_eq!(cursor_empty, None);
}

// ===========================================================================
// Issuer accreditation tests — issue #352
// ===========================================================================

fn setup_issuer_env(env: &Env) -> (CampaignVerificationAuditContractClient<'_>, Address) {
    env.mock_all_auths();
    env.ledger().set_timestamp(1_700_000_000);
    let contract_id = env.register_contract(None, CampaignVerificationAuditContract);
    let client = CampaignVerificationAuditContractClient::new(env, &contract_id);
    let admin = Address::generate(env);
    client.initialize(&admin);
    (client, admin)
}

fn make_scopes(env: &Env, scope: IssuerCredentialScope) -> Vec<IssuerCredentialScope> {
    let mut v = Vec::new(env);
    v.push_back(scope);
    v
}

// ---------------------------------------------------------------------------
// Happy-path: full accreditation lifecycle
// ---------------------------------------------------------------------------

#[test]
fn test_issuer_register_and_accredit_happy_path() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let name = String::from_str(&env, "Gold Standard Foundation");
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);

    // Register — profile must start in Pending.
    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    let profile = client.get_issuer_profile(&issuer).unwrap();
    assert_eq!(profile.status, IssuerStatus::Pending);
    assert_eq!(profile.accredited_at, 0);
    assert_eq!(profile.accreditation_expires_at, 0);
    assert_eq!(profile.review_due_at, 0);
    assert_eq!(profile.review_interval_secs, DEFAULT_REVIEW_INTERVAL_SECS);
    assert_eq!(profile.registered_at, 1_700_000_000);

    // Accredit for 365 days.
    let one_year: u64 = 365 * 24 * 60 * 60;
    client.accredit_issuer(&admin, &issuer, &one_year);
    let profile = client.get_issuer_profile(&issuer).unwrap();
    assert_eq!(profile.status, IssuerStatus::Accredited);
    assert_eq!(profile.accredited_at, 1_700_000_000);
    assert_eq!(profile.accreditation_expires_at, 1_700_000_000 + one_year);
    assert_eq!(profile.review_due_at, 1_700_000_000 + DEFAULT_REVIEW_INTERVAL_SECS);

    // Claim gate passes for an accredited issuer within validity window.
    client.assert_issuer_claim_eligible(&issuer);
}

#[test]
fn test_issuer_periodic_review_advances_review_due_at() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::Reforestation);
    let name = String::from_str(&env, "Verra Registry");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer, &(2 * 365 * 24 * 60 * 60));

    let first_review_due = client.get_issuer_profile(&issuer).unwrap().review_due_at;

    // Advance ledger time by 90 days and schedule next review.
    env.ledger().set_timestamp(1_700_000_000 + 90 * 24 * 60 * 60);
    // 0 → reuse stored interval.
    client.schedule_issuer_review(&admin, &issuer, &0u64);

    let new_review_due = client.get_issuer_profile(&issuer).unwrap().review_due_at;
    assert!(new_review_due > first_review_due, "review_due_at must advance after a periodic review");

    // Claim gate still passes after the review is scheduled.
    client.assert_issuer_claim_eligible(&issuer);
}

#[test]
fn test_issuer_periodic_review_custom_interval() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::BlueCarbon);
    let name = String::from_str(&env, "Blue Carbon Alliance");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer, &(365 * 24 * 60 * 60));

    env.ledger().set_timestamp(1_700_000_000 + 30 * 24 * 60 * 60);
    let sixty_days: u64 = 60 * 24 * 60 * 60;
    client.schedule_issuer_review(&admin, &issuer, &sixty_days);

    let profile = client.get_issuer_profile(&issuer).unwrap();
    assert_eq!(profile.review_interval_secs, sixty_days);
    let expected_due = 1_700_000_000 + 30 * 24 * 60 * 60 + sixty_days;
    assert_eq!(profile.review_due_at, expected_due);
}

// ---------------------------------------------------------------------------
// Claim gate: blocking cases
// ---------------------------------------------------------------------------

#[test]
fn test_assert_issuer_claim_eligible_blocks_pending_issuer() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Pending Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);

    let result = client.try_assert_issuer_claim_eligible(&issuer);
    assert_eq!(result, Err(Ok(AuditError::IssuerNotAccredited)));
}

#[test]
fn test_assert_issuer_claim_eligible_blocks_expired_accreditation() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Expiring Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);

    // Accredit for exactly 1 day.
    let one_day: u64 = 86_400;
    client.accredit_issuer(&admin, &issuer, &one_day);

    // One second before expiry: gate passes.
    env.ledger().set_timestamp(1_700_000_000 + one_day - 1);
    client.assert_issuer_claim_eligible(&issuer);

    // At the exact expiry timestamp: gate blocks.
    env.ledger().set_timestamp(1_700_000_000 + one_day);
    let result = client.try_assert_issuer_claim_eligible(&issuer);
    assert_eq!(result, Err(Ok(AuditError::IssuerAccreditationExpired)));
}

#[test]
fn test_assert_issuer_claim_eligible_blocks_suspended_issuer() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::Biodiversity);
    let name = String::from_str(&env, "Suspended Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer, &(365 * 86_400));

    // Gate passes while accredited.
    client.assert_issuer_claim_eligible(&issuer);

    // Suspend the issuer.
    client.suspend_issuer(&admin, &issuer);
    let result = client.try_assert_issuer_claim_eligible(&issuer);
    assert_eq!(result, Err(Ok(AuditError::IssuerSuspended)));
}

#[test]
fn test_assert_issuer_claim_eligible_blocks_revoked_issuer() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::SoilCarbon);
    let name = String::from_str(&env, "Revoked Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer, &(365 * 86_400));
    client.revoke_issuer(&admin, &issuer);

    let result = client.try_assert_issuer_claim_eligible(&issuer);
    assert_eq!(result, Err(Ok(AuditError::IssuerRevoked)));
}

#[test]
fn test_assert_issuer_claim_eligible_unknown_issuer_returns_not_found() {
    let env = Env::default();
    let (client, _admin) = setup_issuer_env(&env);
    let ghost = Address::generate(&env);

    let result = client.try_assert_issuer_claim_eligible(&ghost);
    assert_eq!(result, Err(Ok(AuditError::IssuerNotFound)));
}

// ---------------------------------------------------------------------------
// Suspension / reinstatement
// ---------------------------------------------------------------------------

#[test]
fn test_suspend_and_reinstate_issuer() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Reinstatable Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer, &(365 * 86_400));

    let profile_before = client.get_issuer_profile(&issuer).unwrap();

    client.suspend_issuer(&admin, &issuer);
    assert_eq!(
        client.get_issuer_profile(&issuer).unwrap().status,
        IssuerStatus::Suspended
    );

    client.reinstate_issuer(&admin, &issuer);
    let profile_after = client.get_issuer_profile(&issuer).unwrap();
    assert_eq!(profile_after.status, IssuerStatus::Accredited);
    // Expiry and review dates are preserved across the suspend/reinstate cycle.
    assert_eq!(
        profile_after.accreditation_expires_at,
        profile_before.accreditation_expires_at
    );
    assert_eq!(profile_after.review_due_at, profile_before.review_due_at);

    // Gate passes again after reinstatement.
    client.assert_issuer_claim_eligible(&issuer);
}

#[test]
fn test_suspend_non_accredited_issuer_is_rejected() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Still Pending");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);

    // Cannot suspend a Pending issuer.
    let result = client.try_suspend_issuer(&admin, &issuer);
    assert_eq!(result, Err(Ok(AuditError::IssuerWrongStatus)));
}

#[test]
fn test_reinstate_non_suspended_issuer_is_rejected() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Healthy Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer, &(365 * 86_400));

    // Cannot reinstate an accredited (non-suspended) issuer.
    let result = client.try_reinstate_issuer(&admin, &issuer);
    assert_eq!(result, Err(Ok(AuditError::IssuerWrongStatus)));
}

// ---------------------------------------------------------------------------
// Revocation
// ---------------------------------------------------------------------------

#[test]
fn test_revoke_issuer_from_every_non_revoked_state() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);

    // From Pending.
    let issuer_a = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    client.register_issuer(&admin, &issuer_a, &String::from_str(&env, "Org A"), &scopes, &0u64);
    client.revoke_issuer(&admin, &issuer_a);
    assert_eq!(
        client.get_issuer_profile(&issuer_a).unwrap().status,
        IssuerStatus::Revoked
    );

    // From Accredited.
    let issuer_b = Address::generate(&env);
    client.register_issuer(&admin, &issuer_b, &String::from_str(&env, "Org B"), &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer_b, &(365 * 86_400));
    client.revoke_issuer(&admin, &issuer_b);
    assert_eq!(
        client.get_issuer_profile(&issuer_b).unwrap().status,
        IssuerStatus::Revoked
    );

    // From Suspended.
    let issuer_c = Address::generate(&env);
    client.register_issuer(&admin, &issuer_c, &String::from_str(&env, "Org C"), &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer_c, &(365 * 86_400));
    client.suspend_issuer(&admin, &issuer_c);
    client.revoke_issuer(&admin, &issuer_c);
    assert_eq!(
        client.get_issuer_profile(&issuer_c).unwrap().status,
        IssuerStatus::Revoked
    );
}

#[test]
fn test_double_revoke_is_rejected() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Once Only Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.revoke_issuer(&admin, &issuer);

    let result = client.try_revoke_issuer(&admin, &issuer);
    assert_eq!(result, Err(Ok(AuditError::IssuerWrongStatus)));
}

// ---------------------------------------------------------------------------
// Boundary / input-validation cases
// ---------------------------------------------------------------------------

#[test]
fn test_register_issuer_duplicate_address_rejected() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Unique Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);

    let result = client.try_register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    assert_eq!(result, Err(Ok(AuditError::IssuerAlreadyRegistered)));
}

#[test]
fn test_register_issuer_empty_name_rejected() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let empty = String::from_str(&env, "");

    let result = client.try_register_issuer(&admin, &issuer, &empty, &scopes, &0u64);
    assert_eq!(result, Err(Ok(AuditError::EmptyDetails)));
}

#[test]
fn test_register_issuer_empty_scopes_rejected() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let empty_scopes: Vec<IssuerCredentialScope> = Vec::new(&env);
    let name = String::from_str(&env, "No-Scope Org");

    let result = client.try_register_issuer(&admin, &issuer, &name, &empty_scopes, &0u64);
    assert_eq!(result, Err(Ok(AuditError::EmptyCredentialScopes)));
}

#[test]
fn test_accredit_issuer_sub_day_validity_rejected() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Short Validity Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);

    // 86 399 seconds = one second less than a day.
    let result = client.try_accredit_issuer(&admin, &issuer, &86_399u64);
    assert_eq!(result, Err(Ok(AuditError::InvalidValidityPeriod)));
}

#[test]
fn test_accredit_issuer_exactly_one_day_validity_accepted() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Min Validity Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    // Exactly 86 400 seconds must succeed.
    client.accredit_issuer(&admin, &issuer, &86_400u64);
    assert_eq!(
        client.get_issuer_profile(&issuer).unwrap().status,
        IssuerStatus::Accredited
    );
}

#[test]
fn test_schedule_review_sub_day_interval_rejected() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Bad Interval Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer, &(365 * 86_400));

    let result = client.try_schedule_issuer_review(&admin, &issuer, &3_600u64);
    assert_eq!(result, Err(Ok(AuditError::InvalidReviewInterval)));
}

#[test]
fn test_register_issuer_custom_review_interval_stored() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::Reforestation);
    let name = String::from_str(&env, "Custom Interval Org");
    let six_months: u64 = 180 * 86_400;

    client.register_issuer(&admin, &issuer, &name, &scopes, &six_months);

    let profile = client.get_issuer_profile(&issuer).unwrap();
    assert_eq!(profile.review_interval_secs, six_months);
}

#[test]
fn test_all_five_credential_scopes_accepted() {
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let name = String::from_str(&env, "All Scopes Org");

    for (i, scope) in [
        IssuerCredentialScope::CarbonOffset,
        IssuerCredentialScope::Biodiversity,
        IssuerCredentialScope::Reforestation,
        IssuerCredentialScope::SoilCarbon,
        IssuerCredentialScope::BlueCarbon,
    ]
    .iter()
    .enumerate()
    {
        let issuer = Address::generate(&env);
        let scopes = make_scopes(&env, *scope);
        // Disambiguate names so duplicates are not flagged (addresses differ).
        let _ = i;
        client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
        let profile = client.get_issuer_profile(&issuer).unwrap();
        assert_eq!(profile.credential_scopes.len(), 1);
        assert_eq!(profile.credential_scopes.get(0).unwrap(), *scope);
    }
}

#[test]
fn test_historical_attribution_preserved_after_revocation() {
    // Verifies the design contract: revoking an issuer does not modify audit
    // entries already on-chain. The entry referencing the issuer's address
    // is retrieved and matches the original actor.
    let env = Env::default();
    let (client, admin) = setup_issuer_env(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Historical Org");

    client.register_issuer(&admin, &issuer, &name, &scopes, &0u64);
    client.accredit_issuer(&admin, &issuer, &(365 * 86_400));

    // Issuer approves a campaign while accredited.
    let campaign_id = 500u64;
    let notes = String::from_str(&env, "Approved while accredited");
    client.log_approved(&campaign_id, &issuer, &notes);

    // Now revoke the issuer.
    client.revoke_issuer(&admin, &issuer);

    // The audit entry still records the original actor address.
    let trail = client.get_audit_trail(&campaign_id);
    assert_eq!(trail.len(), 1);
    assert_eq!(trail.get(0).unwrap().actor, issuer);

    // But new claims are now blocked.
    let result = client.try_assert_issuer_claim_eligible(&issuer);
    assert_eq!(result, Err(Ok(AuditError::IssuerRevoked)));
}

#[test]
fn test_unauthorized_caller_cannot_register_issuer() {
    let env = Env::default();
    let (client, _admin) = setup_issuer_env(&env);
    let not_admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let scopes = make_scopes(&env, IssuerCredentialScope::CarbonOffset);
    let name = String::from_str(&env, "Rogue Org");

    // Disable auth mocking so the unsigned call fails.
    env.set_auths(&[]);

    let result = client.try_register_issuer(&not_admin, &issuer, &name, &scopes, &0u64);
    assert!(result.is_err());
    assert!(client.get_issuer_profile(&issuer).is_none());
}
