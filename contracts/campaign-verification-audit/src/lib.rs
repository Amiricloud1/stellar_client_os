#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Bytes, Env, String,
    Vec,
};

/// Errors returned by the Campaign Verification Audit contract.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AuditError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    InvalidCampaignId = 4,
    EmptyDetails = 5,
    /// A batch verification was submitted with no tree ids.
    EmptyBatch = 6,
    /// A batch verification exceeded [`MAX_BATCH_SIZE`] trees.
    BatchTooLarge = 7,
    /// The same tree id appeared more than once in a batch.
    DuplicateTreeId = 8,
    /// A tree verification was submitted without a GPS coordinate.
    EmptyGps = 9,
    /// A tree verification was submitted without any photo hash.
    EmptyPhotos = 10,
    /// More photo hashes than [`MAX_PHOTO_HASHES`] were submitted.
    PhotoBatchTooLarge = 11,
    /// Tree id `0` is reserved and invalid.
    InvalidTreeId = 12,
    /// The tree already has a verification record.
    TreeAlreadyVerified = 13,
    /// The evidence id `0` is reserved and invalid.
    InvalidEvidenceId = 14,
    /// The evidence version `0` is reserved and invalid.
    InvalidEvidenceVersion = 15,
    /// The evidence version is not the latest version for the evidence.
    StaleEvidenceVersion = 16,
    /// The reviewer is not assigned to the campaign and is not an admin.
    UnauthorizedReviewer = 17,
    /// A reviewer comment was submitted with no body text.
    EmptyComment = 18,
    /// The reviewer comment id `0` is reserved and invalid.
    InvalidCommentId = 19,
    /// The reviewer comment was not found.
    CommentNotFound = 20,
    // --- Issuer accreditation errors (issue #352) ---
    /// The issuer address has not been registered.
    IssuerNotFound = 21,
    /// An issuer with this address is already registered.
    IssuerAlreadyRegistered = 22,
    /// The requested operation is not valid for the issuer's current status.
    IssuerWrongStatus = 23,
    /// The issuer's accreditation has passed its expiry timestamp.
    IssuerAccreditationExpired = 24,
    /// The issuer has been suspended; new claims are blocked.
    IssuerSuspended = 25,
    /// The issuer has been permanently revoked.
    IssuerRevoked = 26,
    /// The issuer has not yet been accredited.
    IssuerNotAccredited = 27,
    /// The accreditation validity period must be at least 1 day (86400 seconds).
    InvalidValidityPeriod = 28,
    /// The review interval must be at least 1 day (86400 seconds).
    InvalidReviewInterval = 29,
    /// The issuer's credential scope list is empty.
    EmptyCredentialScopes = 30,
}

/// The immutable activity type logged in the verification audit trail.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ActivityType {
    /// Campaign submitted for initial or milestone review.
    SubmittedForReview = 1,
    /// Feedback or notes recorded by an authorized verifier.
    VerifierComments = 2,
    /// Evidence/milestone photo uploaded with hash or IPFS CID.
    PhotoUploaded = 3,
    /// Verification approved.
    Approved = 4,
    /// Verification rejected.
    Rejected = 5,
}

/// Verification lifecycle status for a campaign.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VerificationStatus {
    Unsubmitted = 0,
    UnderReview = 1,
    Approved = 2,
    Rejected = 3,
}

// ---------------------------------------------------------------------------
// Issuer accreditation types (issue #352)
// ---------------------------------------------------------------------------

/// Credential scopes an issuer may be authorised to certify.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum IssuerCredentialScope {
    CarbonOffset = 1,
    Biodiversity = 2,
    Reforestation = 3,
    SoilCarbon = 4,
    BlueCarbon = 5,
}

/// Lifecycle status of an accredited issuer.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum IssuerStatus {
    /// Registered but not yet formally accredited.
    Pending = 0,
    /// Accreditation granted and within its validity window.
    Accredited = 1,
    /// Temporarily blocked; no new claims accepted. Reversible.
    Suspended = 2,
    /// Permanently revoked. Cannot be reinstated through the normal lifecycle.
    Revoked = 3,
}

/// Auditable on-chain profile for an environmental-claim issuer.
///
/// Once registered, only the admin may mutate this record. Historical claims
/// retain their `issuer` attribution regardless of subsequent status changes.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IssuerProfile {
    /// Wallet address that uniquely identifies this issuer on-chain.
    pub issuer: Address,
    /// Human-readable display name (non-empty).
    pub name: String,
    /// Standards or methodologies this issuer is authorised to certify.
    pub credential_scopes: Vec<IssuerCredentialScope>,
    /// Current lifecycle status.
    pub status: IssuerStatus,
    /// Ledger Unix timestamp when the issuer was first registered.
    pub registered_at: u64,
    /// Ledger Unix timestamp when accreditation was granted (0 = not yet granted).
    pub accredited_at: u64,
    /// Ledger Unix timestamp after which new claims are blocked (0 = no expiry set).
    pub accreditation_expires_at: u64,
    /// Ledger Unix timestamp when the next periodic review is due (0 = not set).
    pub review_due_at: u64,
    /// How often (in seconds) a periodic review is required. Default: 365 days.
    pub review_interval_secs: u64,
    /// Ledger Unix timestamp of the last status-changing admin operation.
    pub updated_at: u64,
}

/// A single immutable audit entry recorded on-chain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuditEntry {
    /// Sequential activity ID within this campaign.
    pub id: u32,
    /// The ID of the campaign being verified.
    pub campaign_id: u64,
    /// Category of verification activity.
    pub activity_type: ActivityType,
    /// The wallet address that performed or authorized the activity.
    pub actor: Address,
    /// Details, notes, perceptual hash, or comments.
    pub details: String,
    /// Ledger Unix timestamp at the moment of recording.
    pub timestamp: u64,
}

/// A reviewer comment attached to a specific evidence version.
///
/// Comments are append-only: the author, timestamp and evidence version are
/// captured at write time and never mutated. Only the resolution status may be
/// updated, and only by an authorized reviewer or the admin.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReviewerComment {
    /// Sequential comment id within this evidence version.
    pub id: u32,
    /// The campaign the evidence belongs to.
    pub campaign_id: u64,
    /// The evidence being discussed.
    pub evidence_id: u32,
    /// The exact evidence version the comment refers to.
    pub evidence_version: u32,
    /// The reviewer wallet that authored the comment.
    pub author: Address,
    /// The comment body.
    pub body: String,
    /// Ledger Unix timestamp at the moment of recording.
    pub timestamp: u64,
    /// Whether the comment has been resolved.
    pub resolved: bool,
    /// The wallet that resolved the comment, if resolved.
    pub resolved_by: Option<Address>,
    /// Ledger Unix timestamp at the moment of resolution, if resolved.
    pub resolved_at: Option<u64>,
}

/// The verification record for a single tree.
///
/// A tree is identified by its id and shares the region-level GPS coordinate
/// and bounded photo-hash set supplied by the verifier.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TreeVerification {
    /// The unique tree id being verified.
    pub tree_id: u32,
    /// Region-level GPS coordinate shared by the batch.
    pub gps: String,
    /// The verifier wallet that authorized the submission.
    pub verifier: Address,
    /// Bounded set of supporting photo hashes / IPFS CIDs.
    pub photo_hashes: Vec<Bytes>,
    /// Ledger Unix timestamp at the moment of recording.
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    AuditTrail(u64),
    ActivityCount(u64),
    Status(u64),
    TreeVerification(u32),
    /// Latest evidence version for `(campaign_id, evidence_id)`.
    EvidenceVersion(u64, u32),
    /// Reviewer comments for `(campaign_id, evidence_id, evidence_version)`.
    ReviewerComments(u64, u32, u32),
    /// Number of reviewer comments for `(campaign_id, evidence_id, evidence_version)`.
    ReviewerCommentCount(u64, u32, u32),
    /// Reviewer assigned to a campaign.
    AssignedReviewer(u64, Address),
    /// Issuer profile keyed by the issuer's wallet address (issue #352).
    IssuerProfile(Address),
}

/// Maximum number of trees a single batch verification may contain.
pub const MAX_BATCH_SIZE: u32 = 100;

/// Maximum number of photo hashes accepted per verification submission.
pub const MAX_PHOTO_HASHES: u32 = 50;

/// Default periodic review interval for accredited issuers: 365 days in seconds.
pub const DEFAULT_REVIEW_INTERVAL_SECS: u64 = 365 * 24 * 60 * 60;

#[contract]
pub struct CampaignVerificationAuditContract;

#[contractimpl]
impl CampaignVerificationAuditContract {
    /// Initialize the audit trail contract with a global administrator.
    pub fn initialize(env: Env, admin: Address) -> Result<(), AuditError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(AuditError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        Ok(())
    }

    /// Retrieve the current administrator address.
    pub fn get_admin(env: &Env) -> Result<Address, AuditError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(AuditError::NotInitialized)
    }

    /// Log a campaign submitted for review.
    pub fn log_submitted_for_review(
        env: Env,
        campaign_id: u64,
        submitter: Address,
        notes: String,
    ) -> Result<u32, AuditError> {
        submitter.require_auth();
        let count = Self::record_activity(
            &env,
            campaign_id,
            ActivityType::SubmittedForReview,
            submitter,
            notes,
        )?;
        env.storage().persistent().set(
            &DataKey::Status(campaign_id),
            &VerificationStatus::UnderReview,
        );
        Ok(count)
    }

    /// Log verifier comments.
    pub fn log_verifier_comments(
        env: Env,
        campaign_id: u64,
        verifier: Address,
        comments: String,
    ) -> Result<u32, AuditError> {
        verifier.require_auth();
        Self::record_activity(
            &env,
            campaign_id,
            ActivityType::VerifierComments,
            verifier,
            comments,
        )
    }

    /// Log a milestone proof photo uploaded with perceptual hash / identifier.
    pub fn log_photo_uploaded(
        env: Env,
        campaign_id: u64,
        uploader: Address,
        photo_hash: String,
    ) -> Result<u32, AuditError> {
        uploader.require_auth();
        Self::record_activity(
            &env,
            campaign_id,
            ActivityType::PhotoUploaded,
            uploader,
            photo_hash,
        )
    }

    /// Log verification approval.
    pub fn log_approved(
        env: Env,
        campaign_id: u64,
        verifier: Address,
        comments: String,
    ) -> Result<u32, AuditError> {
        verifier.require_auth();
        let count = Self::record_activity(
            &env,
            campaign_id,
            ActivityType::Approved,
            verifier,
            comments,
        )?;
        env.storage()
            .persistent()
            .set(&DataKey::Status(campaign_id), &VerificationStatus::Approved);
        Ok(count)
    }

    /// Log verification rejection with a reason.
    pub fn log_rejected(
        env: Env,
        campaign_id: u64,
        verifier: Address,
        reason: String,
    ) -> Result<u32, AuditError> {
        verifier.require_auth();
        let count =
            Self::record_activity(&env, campaign_id, ActivityType::Rejected, verifier, reason)?;
        env.storage()
            .persistent()
            .set(&DataKey::Status(campaign_id), &VerificationStatus::Rejected);
        Ok(count)
    }

    /// Retrieve the full, immutable verification audit trail for a campaign.
    pub fn get_audit_trail(env: Env, campaign_id: u64) -> Vec<AuditEntry> {
        env.storage()
            .persistent()
            .get(&DataKey::AuditTrail(campaign_id))
            .unwrap_or(Vec::new(&env))
    }

    /// Retrieve paginated verification audit history using deterministic ID-based cursor pagination.
    ///
    /// # Arguments
    /// * `campaign_id` — The ID of the campaign.
    /// * `cursor` — Optional cursor (activity ID). If provided, returns entries strictly after this ID.
    /// * `limit` — Maximum number of entries to return (capped at 50).
    ///
    /// Returns `(entries: Vec<AuditEntry>, next_cursor: Option<u32>)`.
    pub fn get_audit_trail_paginated(
        env: Env,
        campaign_id: u64,
        cursor: Option<u32>,
        limit: u32,
    ) -> (Vec<AuditEntry>, Option<u32>) {
        let max_limit = 50u32;
        let page_size = if limit == 0 || limit > max_limit {
            max_limit
        } else {
            limit
        };

        let trail: Vec<AuditEntry> = env
            .storage()
            .persistent()
            .get(&DataKey::AuditTrail(campaign_id))
            .unwrap_or(Vec::new(&env));

        let total = trail.len();
        let mut results = Vec::new(&env);

        let start_index = match cursor {
            Some(c) => {
                let mut found = total;
                for i in 0..total {
                    if trail.get(i).unwrap().id > c {
                        found = i;
                        break;
                    }
                }
                found
            }
            None => 0,
        };

        let end_index = (start_index + page_size).min(total);
        for i in start_index..end_index {
            results.push_back(trail.get(i).unwrap());
        }

        let next_cursor = if end_index < total && !results.is_empty() {
            Some(results.get(results.len() - 1).unwrap().id)
        } else {
            None
        };

        (results, next_cursor)
    }

    /// Get the total number of logged activities for a campaign.
    pub fn get_activity_count(env: Env, campaign_id: u64) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::ActivityCount(campaign_id))
            .unwrap_or(0u32)
    }

    /// Get current verification status for a campaign.
    pub fn get_verification_status(env: Env, campaign_id: u64) -> VerificationStatus {
        env.storage()
            .persistent()
            .get(&DataKey::Status(campaign_id))
            .unwrap_or(VerificationStatus::Unsubmitted)
    }

    /// Verify a single tree, recording its region GPS and bounded photo set.
    ///
    /// # Arguments
    /// * `verifier`     — Authorized verifier wallet (must sign).
    /// * `tree_id`      — Tree being verified (must be non-zero and not already verified).
    /// * `gps`          — Region GPS coordinate shared with the tree's region.
    /// * `photo_hashes` — Bounded set of supporting photo hashes.
    pub fn verify_tree(
        env: Env,
        verifier: Address,
        tree_id: u32,
        gps: String,
        photo_hashes: Vec<Bytes>,
    ) -> Result<(), AuditError> {
        verifier.require_auth();
        Self::validate_tree_submission(&env, tree_id, &gps, &photo_hashes)?;
        Self::write_tree_verification(&env, tree_id, gps, verifier, photo_hashes);
        Ok(())
    }

    /// Verify many trees in one batch sharing a single region GPS coordinate
    /// and one bounded photo set (e.g. 100 trees, 1 GPS, 5 photos).
    ///
    /// All validation is performed before any record is written, so the batch
    /// is atomic (all-or-nothing): a rejected submission leaves no partial
    /// state behind.
    ///
    /// # Arguments
    /// * `verifier`     — Authorized verifier wallet (must sign).
    /// * `tree_ids`     — Non-empty, bounded, duplicate-free list of tree ids.
    /// * `gps`          — Region GPS coordinate shared by every tree in the batch.
    /// * `photo_hashes` — Bounded non-empty set of supporting photo hashes.
    ///
    /// Returns the number of trees verified in the batch.
    pub fn verify_trees_batch(
        env: Env,
        verifier: Address,
        tree_ids: Vec<u32>,
        gps: String,
        photo_hashes: Vec<Bytes>,
    ) -> Result<u32, AuditError> {
        verifier.require_auth();

        let count = tree_ids.len();
        if count == 0 {
            return Err(AuditError::EmptyBatch);
        }
        if count > MAX_BATCH_SIZE {
            return Err(AuditError::BatchTooLarge);
        }
        if gps.len() == 0 {
            return Err(AuditError::EmptyGps);
        }
        if photo_hashes.len() == 0 {
            return Err(AuditError::EmptyPhotos);
        }
        if photo_hashes.len() > MAX_PHOTO_HASHES {
            return Err(AuditError::PhotoBatchTooLarge);
        }

        // Validate the whole batch before writing anything so the operation is
        // atomic even if a later tree id turns out to be invalid or duplicated.
        for i in 0..count {
            let tree_id = tree_ids.get(i).unwrap();
            if tree_id == 0 {
                return Err(AuditError::InvalidTreeId);
            }
            if env
                .storage()
                .persistent()
                .has(&DataKey::TreeVerification(tree_id))
            {
                return Err(AuditError::TreeAlreadyVerified);
            }
            for j in (i + 1)..count {
                if tree_ids.get(j).unwrap() == tree_id {
                    return Err(AuditError::DuplicateTreeId);
                }
            }
        }

        for i in 0..count {
            let tree_id = tree_ids.get(i).unwrap();
            Self::write_tree_verification(
                &env,
                tree_id,
                gps.clone(),
                verifier.clone(),
                photo_hashes.clone(),
            );
        }

        Ok(count)
    }

    /// Fetch the verification record for a tree, if one exists.
    pub fn get_tree_verification(env: Env, tree_id: u32) -> Option<TreeVerification> {
        env.storage()
            .persistent()
            .get(&DataKey::TreeVerification(tree_id))
    }

    /// Assign a reviewer to a campaign. Only the admin may assign reviewers.
    pub fn assign_reviewer(
        env: Env,
        admin: Address,
        campaign_id: u64,
        reviewer: Address,
    ) -> Result<(), AuditError> {
        admin.require_auth();
        let stored_admin = Self::get_admin(&env)?;
        if stored_admin != admin {
            return Err(AuditError::Unauthorized);
        }
        if campaign_id == 0 {
            return Err(AuditError::InvalidCampaignId);
        }
        env.storage()
            .persistent()
            .set(&DataKey::AssignedReviewer(campaign_id, reviewer.clone()), &true);
        env.events()
            .publish((symbol_short!("rvassign"), campaign_id), reviewer);
        Ok(())
    }

    /// Returns whether `reviewer` is assigned to `campaign_id`.
    pub fn is_assigned_reviewer(env: Env, campaign_id: u64, reviewer: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::AssignedReviewer(campaign_id, reviewer))
            .unwrap_or(false)
    }

    /// Record the latest evidence version for `(campaign_id, evidence_id)`.
    ///
    /// Only the admin may advance the evidence version. Versions must strictly
    /// increase; re-submitting the current version is rejected as stale.
    pub fn set_evidence_version(
        env: Env,
        admin: Address,
        campaign_id: u64,
        evidence_id: u32,
        version: u32,
    ) -> Result<(), AuditError> {
        admin.require_auth();
        let stored_admin = Self::get_admin(&env)?;
        if stored_admin != admin {
            return Err(AuditError::Unauthorized);
        }
        if campaign_id == 0 {
            return Err(AuditError::InvalidCampaignId);
        }
        if evidence_id == 0 {
            return Err(AuditError::InvalidEvidenceId);
        }
        if version == 0 {
            return Err(AuditError::InvalidEvidenceVersion);
        }
        let current: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::EvidenceVersion(campaign_id, evidence_id))
            .unwrap_or(0u32);
        if version <= current {
            return Err(AuditError::StaleEvidenceVersion);
        }
        env.storage().persistent().set(
            &DataKey::EvidenceVersion(campaign_id, evidence_id),
            &version,
        );
        env.events().publish(
            (symbol_short!("evver"), campaign_id, evidence_id),
            version,
        );
        Ok(())
    }

    /// Returns the latest evidence version for `(campaign_id, evidence_id)`.
    pub fn get_evidence_version(env: Env, campaign_id: u64, evidence_id: u32) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::EvidenceVersion(campaign_id, evidence_id))
            .unwrap_or(0u32)
    }

    /// Add a reviewer comment against a specific evidence version.
    ///
    /// The author must be an assigned reviewer for the campaign or the admin.
    /// The supplied `evidence_version` must match the latest recorded version,
    /// otherwise [`AuditError::StaleEvidenceVersion`] is returned so callers can
    /// refresh and retry against the current version.
    pub fn add_reviewer_comment(
        env: Env,
        author: Address,
        campaign_id: u64,
        evidence_id: u32,
        evidence_version: u32,
        body: String,
    ) -> Result<u32, AuditError> {
        author.require_auth();
        Self::require_reviewer(&env, campaign_id, &author)?;

        if campaign_id == 0 {
            return Err(AuditError::InvalidCampaignId);
        }
        if evidence_id == 0 {
            return Err(AuditError::InvalidEvidenceId);
        }
        if evidence_version == 0 {
            return Err(AuditError::InvalidEvidenceVersion);
        }
        if body.len() == 0 {
            return Err(AuditError::EmptyComment);
        }

        let latest: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::EvidenceVersion(campaign_id, evidence_id))
            .unwrap_or(0u32);
        if evidence_version != latest {
            return Err(AuditError::StaleEvidenceVersion);
        }

        let mut comments: Vec<ReviewerComment> = env
            .storage()
            .persistent()
            .get(&DataKey::ReviewerComments(
                campaign_id,
                evidence_id,
                evidence_version,
            ))
            .unwrap_or(Vec::new(&env));

        let current_count: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::ReviewerCommentCount(
                campaign_id,
                evidence_id,
                evidence_version,
            ))
            .unwrap_or(0u32);

        let next_id = current_count + 1;
        let timestamp = env.ledger().timestamp();

        let comment = ReviewerComment {
            id: next_id,
            campaign_id,
            evidence_id,
            evidence_version,
            author: author.clone(),
            body: body.clone(),
            timestamp,
            resolved: false,
            resolved_by: None,
            resolved_at: None,
        };

        comments.push_back(comment);
        env.storage().persistent().set(
            &DataKey::ReviewerComments(campaign_id, evidence_id, evidence_version),
            &comments,
        );
        env.storage().persistent().set(
            &DataKey::ReviewerCommentCount(campaign_id, evidence_id, evidence_version),
            &next_id,
        );

        env.events().publish(
            (
                symbol_short!("rvcomment"),
                campaign_id,
                evidence_id,
                evidence_version,
            ),
            (author, next_id, timestamp, body),
        );

        Ok(next_id)
    }

    /// Update the resolution status of a reviewer comment.
    ///
    /// Only an assigned reviewer or the admin may resolve or reopen a comment.
    pub fn set_comment_resolved(
        env: Env,
        actor: Address,
        campaign_id: u64,
        evidence_id: u32,
        evidence_version: u32,
        comment_id: u32,
        resolved: bool,
    ) -> Result<(), AuditError> {
        actor.require_auth();
        Self::require_reviewer(&env, campaign_id, &actor)?;

        if comment_id == 0 {
            return Err(AuditError::InvalidCommentId);
        }

        let key = DataKey::ReviewerComments(campaign_id, evidence_id, evidence_version);
        let mut comments: Vec<ReviewerComment> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(Vec::new(&env));

        let mut found = false;
        for i in 0..comments.len() {
            let mut comment = comments.get(i).unwrap();
            if comment.id == comment_id {
                comment.resolved = resolved;
                if resolved {
                    comment.resolved_by = Some(actor.clone());
                    comment.resolved_at = Some(env.ledger().timestamp());
                } else {
                    comment.resolved_by = None;
                    comment.resolved_at = None;
                }
                comments.set(i, comment);
                found = true;
                break;
            }
        }

        if !found {
            return Err(AuditError::CommentNotFound);
        }

        env.storage().persistent().set(&key, &comments);
        env.events().publish(
            (
                symbol_short!("rvresolve"),
                campaign_id,
                evidence_id,
                evidence_version,
            ),
            (actor, comment_id, resolved),
        );
        Ok(())
    }

    /// Retrieve all reviewer comments for a specific evidence version.
    pub fn get_reviewer_comments(
        env: Env,
        campaign_id: u64,
        evidence_id: u32,
        evidence_version: u32,
    ) -> Vec<ReviewerComment> {
        env.storage()
            .persistent()
            .get(&DataKey::ReviewerComments(
                campaign_id,
                evidence_id,
                evidence_version,
            ))
            .unwrap_or(Vec::new(&env))
    }

    /// Retrieve a single reviewer comment by id, if it exists.
    pub fn get_reviewer_comment(
        env: Env,
        campaign_id: u64,
        evidence_id: u32,
        evidence_version: u32,
        comment_id: u32,
    ) -> Option<ReviewerComment> {
        let comments: Vec<ReviewerComment> = env
            .storage()
            .persistent()
            .get(&DataKey::ReviewerComments(
                campaign_id,
                evidence_id,
                evidence_version,
            ))
            .unwrap_or(Vec::new(&env));
        for i in 0..comments.len() {
            let comment = comments.get(i).unwrap();
            if comment.id == comment_id {
                return Some(comment);
            }
        }
        None
    }

    /// Ensure `actor` is an assigned reviewer for the campaign or the admin.
    fn require_reviewer(env: &Env, campaign_id: u64, actor: &Address) -> Result<(), AuditError> {
        let admin = Self::get_admin(env)?;
        if *actor == admin {
            return Ok(());
        }
        let assigned: bool = env
            .storage()
            .persistent()
            .get(&DataKey::AssignedReviewer(campaign_id, actor.clone()))
            .unwrap_or(false);
        if !assigned {
            return Err(AuditError::UnauthorizedReviewer);
        }
        Ok(())
    }

    /// Shared validation for single and batch tree verification submissions.
    fn validate_tree_submission(
        env: &Env,
        tree_id: u32,
        gps: &String,
        photo_hashes: &Vec<Bytes>,
    ) -> Result<(), AuditError> {
        if tree_id == 0 {
            return Err(AuditError::InvalidTreeId);
        }
        if gps.len() == 0 {
            return Err(AuditError::EmptyGps);
        }
        if photo_hashes.len() == 0 {
            return Err(AuditError::EmptyPhotos);
        }
        if photo_hashes.len() > MAX_PHOTO_HASHES {
            return Err(AuditError::PhotoBatchTooLarge);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::TreeVerification(tree_id))
        {
            return Err(AuditError::TreeAlreadyVerified);
        }
        Ok(())
    }

    /// Persist one tree verification record and publish its event.
    fn write_tree_verification(
        env: &Env,
        tree_id: u32,
        gps: String,
        verifier: Address,
        photo_hashes: Vec<Bytes>,
    ) {
        let timestamp = env.ledger().timestamp();
        let record = TreeVerification {
            tree_id,
            gps: gps.clone(),
            verifier: verifier.clone(),
            photo_hashes,
            timestamp,
        };
        env.storage()
            .persistent()
            .set(&DataKey::TreeVerification(tree_id), &record);
        env.events().publish(
            (symbol_short!("treevrfy"), tree_id, verifier),
            (gps, timestamp),
        );
    }

    // -----------------------------------------------------------------------
    // Issuer accreditation — issue #352
    // -----------------------------------------------------------------------

    /// Register a new issuer profile in `Pending` state.
    ///
    /// Only the admin may register issuers. The issuer address must not already
    /// be registered. `review_interval_secs` defaults to
    /// [`DEFAULT_REVIEW_INTERVAL_SECS`] when supplied as `0`.
    pub fn register_issuer(
        env: Env,
        admin: Address,
        issuer: Address,
        name: String,
        credential_scopes: Vec<IssuerCredentialScope>,
        review_interval_secs: u64,
    ) -> Result<(), AuditError> {
        admin.require_auth();
        let stored_admin = Self::get_admin(&env)?;
        if stored_admin != admin {
            return Err(AuditError::Unauthorized);
        }
        if name.len() == 0 {
            return Err(AuditError::EmptyDetails);
        }
        if credential_scopes.len() == 0 {
            return Err(AuditError::EmptyCredentialScopes);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::IssuerProfile(issuer.clone()))
        {
            return Err(AuditError::IssuerAlreadyRegistered);
        }
        let interval = if review_interval_secs == 0 {
            DEFAULT_REVIEW_INTERVAL_SECS
        } else if review_interval_secs < 86_400 {
            return Err(AuditError::InvalidReviewInterval);
        } else {
            review_interval_secs
        };
        let now = env.ledger().timestamp();
        let profile = IssuerProfile {
            issuer: issuer.clone(),
            name,
            credential_scopes,
            status: IssuerStatus::Pending,
            registered_at: now,
            accredited_at: 0,
            accreditation_expires_at: 0,
            review_due_at: 0,
            review_interval_secs: interval,
            updated_at: now,
        };
        env.storage()
            .persistent()
            .set(&DataKey::IssuerProfile(issuer.clone()), &profile);
        env.events()
            .publish((symbol_short!("isreg"), issuer), now);
        Ok(())
    }

    /// Grant or renew accreditation for a `Pending` or already-`Accredited` issuer.
    ///
    /// Sets `accredited_at`, `accreditation_expires_at`, and `review_due_at`.
    /// `validity_secs` must be at least 86 400 (one day).
    pub fn accredit_issuer(
        env: Env,
        admin: Address,
        issuer: Address,
        validity_secs: u64,
    ) -> Result<(), AuditError> {
        admin.require_auth();
        let stored_admin = Self::get_admin(&env)?;
        if stored_admin != admin {
            return Err(AuditError::Unauthorized);
        }
        if validity_secs < 86_400 {
            return Err(AuditError::InvalidValidityPeriod);
        }
        let mut profile = Self::load_issuer(&env, &issuer)?;
        if profile.status != IssuerStatus::Pending && profile.status != IssuerStatus::Accredited {
            return Err(AuditError::IssuerWrongStatus);
        }
        let now = env.ledger().timestamp();
        profile.status = IssuerStatus::Accredited;
        profile.accredited_at = now;
        profile.accreditation_expires_at = now + validity_secs;
        profile.review_due_at = now + profile.review_interval_secs;
        profile.updated_at = now;
        env.storage()
            .persistent()
            .set(&DataKey::IssuerProfile(issuer.clone()), &profile);
        env.events()
            .publish((symbol_short!("isaccred"), issuer), (now, validity_secs));
        Ok(())
    }

    /// Record a completed periodic review and advance `review_due_at`.
    ///
    /// Pass `0` for `review_interval_secs` to reuse the issuer's stored interval.
    /// The issuer must be in `Accredited` status.
    pub fn schedule_issuer_review(
        env: Env,
        admin: Address,
        issuer: Address,
        review_interval_secs: u64,
    ) -> Result<(), AuditError> {
        admin.require_auth();
        let stored_admin = Self::get_admin(&env)?;
        if stored_admin != admin {
            return Err(AuditError::Unauthorized);
        }
        let mut profile = Self::load_issuer(&env, &issuer)?;
        if profile.status != IssuerStatus::Accredited {
            return Err(AuditError::IssuerWrongStatus);
        }
        let interval = if review_interval_secs == 0 {
            profile.review_interval_secs
        } else if review_interval_secs < 86_400 {
            return Err(AuditError::InvalidReviewInterval);
        } else {
            review_interval_secs
        };
        let now = env.ledger().timestamp();
        profile.review_due_at = now + interval;
        profile.review_interval_secs = interval;
        profile.updated_at = now;
        env.storage()
            .persistent()
            .set(&DataKey::IssuerProfile(issuer.clone()), &profile);
        env.events()
            .publish((symbol_short!("isreview"), issuer), (now, interval));
        Ok(())
    }

    /// Suspend an `Accredited` issuer. New claims are blocked immediately.
    /// The suspension is reversible via [`Self::reinstate_issuer`].
    pub fn suspend_issuer(
        env: Env,
        admin: Address,
        issuer: Address,
    ) -> Result<(), AuditError> {
        admin.require_auth();
        let stored_admin = Self::get_admin(&env)?;
        if stored_admin != admin {
            return Err(AuditError::Unauthorized);
        }
        let mut profile = Self::load_issuer(&env, &issuer)?;
        if profile.status != IssuerStatus::Accredited {
            return Err(AuditError::IssuerWrongStatus);
        }
        let now = env.ledger().timestamp();
        profile.status = IssuerStatus::Suspended;
        profile.updated_at = now;
        env.storage()
            .persistent()
            .set(&DataKey::IssuerProfile(issuer.clone()), &profile);
        env.events()
            .publish((symbol_short!("issusp"), issuer), now);
        Ok(())
    }

    /// Reinstate a `Suspended` issuer. Expiry and review dates are preserved.
    pub fn reinstate_issuer(
        env: Env,
        admin: Address,
        issuer: Address,
    ) -> Result<(), AuditError> {
        admin.require_auth();
        let stored_admin = Self::get_admin(&env)?;
        if stored_admin != admin {
            return Err(AuditError::Unauthorized);
        }
        let mut profile = Self::load_issuer(&env, &issuer)?;
        if profile.status != IssuerStatus::Suspended {
            return Err(AuditError::IssuerWrongStatus);
        }
        let now = env.ledger().timestamp();
        profile.status = IssuerStatus::Accredited;
        profile.updated_at = now;
        env.storage()
            .persistent()
            .set(&DataKey::IssuerProfile(issuer.clone()), &profile);
        env.events()
            .publish((symbol_short!("isreinst"), issuer), now);
        Ok(())
    }

    /// Permanently revoke an issuer from any non-revoked status.
    /// Historical claims retain their issuer attribution; only new claims are blocked.
    pub fn revoke_issuer(
        env: Env,
        admin: Address,
        issuer: Address,
    ) -> Result<(), AuditError> {
        admin.require_auth();
        let stored_admin = Self::get_admin(&env)?;
        if stored_admin != admin {
            return Err(AuditError::Unauthorized);
        }
        let mut profile = Self::load_issuer(&env, &issuer)?;
        if profile.status == IssuerStatus::Revoked {
            return Err(AuditError::IssuerWrongStatus);
        }
        let now = env.ledger().timestamp();
        profile.status = IssuerStatus::Revoked;
        profile.updated_at = now;
        env.storage()
            .persistent()
            .set(&DataKey::IssuerProfile(issuer.clone()), &profile);
        env.events()
            .publish((symbol_short!("isrevoke"), issuer), now);
        Ok(())
    }

    /// Assert that the issuer is eligible to sign a new verified claim right now.
    ///
    /// Returns `Ok(())` when the issuer is accredited, not suspended, not revoked,
    /// and their accreditation has not expired. Returns the appropriate error otherwise.
    /// Historical claims are unaffected — only call this gate before persisting a
    /// new claim.
    pub fn assert_issuer_claim_eligible(
        env: Env,
        issuer: Address,
    ) -> Result<(), AuditError> {
        let profile = Self::load_issuer(&env, &issuer)?;
        match profile.status {
            IssuerStatus::Pending => return Err(AuditError::IssuerNotAccredited),
            IssuerStatus::Suspended => return Err(AuditError::IssuerSuspended),
            IssuerStatus::Revoked => return Err(AuditError::IssuerRevoked),
            IssuerStatus::Accredited => {}
        }
        // Check expiry (0 means no expiry was set — treat as indefinite).
        if profile.accreditation_expires_at != 0 {
            let now = env.ledger().timestamp();
            if now >= profile.accreditation_expires_at {
                return Err(AuditError::IssuerAccreditationExpired);
            }
        }
        Ok(())
    }

    /// Retrieve the full issuer profile, if registered.
    pub fn get_issuer_profile(env: Env, issuer: Address) -> Option<IssuerProfile> {
        env.storage()
            .persistent()
            .get(&DataKey::IssuerProfile(issuer))
    }

    // -----------------------------------------------------------------------
    // Private issuer helper
    // -----------------------------------------------------------------------

    fn load_issuer(env: &Env, issuer: &Address) -> Result<IssuerProfile, AuditError> {
        env.storage()
            .persistent()
            .get(&DataKey::IssuerProfile(issuer.clone()))
            .ok_or(AuditError::IssuerNotFound)
    }

    // -----------------------------------------------------------------------
    // Internal audit helpers
    // -----------------------------------------------------------------------

    /// Internal append-only helper ensuring strictly immutable activity logging.
    fn record_activity(
        env: &Env,
        campaign_id: u64,
        activity_type: ActivityType,
        actor: Address,
        details: String,
    ) -> Result<u32, AuditError> {
        if campaign_id == 0 {
            return Err(AuditError::InvalidCampaignId);
        }
        if details.len() == 0 {
            return Err(AuditError::EmptyDetails);
        }

        let mut trail: Vec<AuditEntry> = env
            .storage()
            .persistent()
            .get(&DataKey::AuditTrail(campaign_id))
            .unwrap_or(Vec::new(env));

        let current_count: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::ActivityCount(campaign_id))
            .unwrap_or(0u32);

        let next_id = current_count + 1;
        let timestamp = env.ledger().timestamp();

        let entry = AuditEntry {
            id: next_id,
            campaign_id,
            activity_type,
            actor: actor.clone(),
            details: details.clone(),
            timestamp,
        };

        trail.push_back(entry);

        env.storage()
            .persistent()
            .set(&DataKey::AuditTrail(campaign_id), &trail);
        env.storage()
            .persistent()
            .set(&DataKey::ActivityCount(campaign_id), &next_id);

        // Publish Soroban contract event for off-chain indexers and mobile push notifications
        env.events().publish(
            (symbol_short!("audit"), campaign_id, activity_type as u32),
            (actor, timestamp, details),
        );

        Ok(next_id)
    }
}

#[cfg(test)]
mod test;
