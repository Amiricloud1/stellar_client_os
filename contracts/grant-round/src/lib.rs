#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, BytesN, Env,
};

/// Errors returned by the on-chain grant-round lifecycle contract (Issue #335).
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GrantRoundError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    RoundNotFound = 4,
    InvalidPhase = 5,
    InvalidAmount = 6,
    ApplicationNotFound = 7,
    DuplicateApplication = 8,
    ReviewerNotAuthorized = 9,
    ReviewerConflict = 10,
    DecisionAlreadyRecorded = 11,
    DecisionNotFound = 12,
    BudgetExceeded = 13,
    AlreadySettled = 14,
    PendingSettlements = 15,
    ArithmeticOverflow = 16,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum RoundPhase {
    Draft,
    ApplicationsOpen,
    Review,
    Settling,
    Settled,
    Cancelled,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum DecisionStatus {
    Approved,
    Rejected,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrantRound {
    pub round_id: u64,
    pub admin: Address,
    pub budget_total: i128,
    pub budget_allocated: i128,
    pub budget_settled: i128,
    pub budget_refunded: i128,
    pub eligibility_snapshot_hash: BytesN<32>,
    pub phase: RoundPhase,
    pub application_count: u32,
    pub decision_count: u32,
    pub approved_count: u32,
    pub settled_count: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrantApplication {
    pub application_id: u64,
    pub round_id: u64,
    pub applicant: Address,
    pub requested_amount: i128,
    pub proposal_hash: BytesN<32>,
    pub submitted_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllocationDecision {
    pub decision_id: u64,
    pub round_id: u64,
    pub application_id: u64,
    pub applicant: Address,
    pub reviewer: Address,
    pub status: DecisionStatus,
    pub approved_amount: i128,
    pub decision_ref: BytesN<32>,
    pub decided_at: u64,
    pub settled: bool,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    NextRoundId,
    NextAppId,
    NextDecisionId,
    Round(u64),
    Reviewer(u64, Address),
    Conflict(u64, Address, Address),
    Application(u64),
    ApplicantIndex(u64, Address),
    DecisionByApp(u64),
}

#[contract]
pub struct GrantRoundContract;

#[contractimpl]
impl GrantRoundContract {
    pub fn initialize(env: Env, admin: Address) -> Result<(), GrantRoundError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(GrantRoundError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::NextRoundId, &1u64);
        env.storage().instance().set(&DataKey::NextAppId, &1u64);
        env.storage().instance().set(&DataKey::NextDecisionId, &1u64);
        Ok(())
    }

    pub fn create_round(
        env: Env,
        admin: Address,
        budget_total: i128,
        eligibility_snapshot_hash: BytesN<32>,
    ) -> Result<u64, GrantRoundError> {
        Self::require_initialized(&env)?;
        admin.require_auth();
        if budget_total <= 0 {
            return Err(GrantRoundError::InvalidAmount);
        }

        let round_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextRoundId)
            .unwrap_or(1);
        let next_id = round_id
            .checked_add(1)
            .ok_or(GrantRoundError::ArithmeticOverflow)?;
        env.storage().instance().set(&DataKey::NextRoundId, &next_id);

        let round = GrantRound {
            round_id,
            admin: admin.clone(),
            budget_total,
            budget_allocated: 0,
            budget_settled: 0,
            budget_refunded: 0,
            eligibility_snapshot_hash,
            phase: RoundPhase::Draft,
            application_count: 0,
            decision_count: 0,
            approved_count: 0,
            settled_count: 0,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);
        env.events()
            .publish((symbol_short!("round_new"), round_id), (admin, budget_total));
        Ok(round_id)
    }

    pub fn add_reviewer(
        env: Env,
        round_id: u64,
        reviewer: Address,
    ) -> Result<(), GrantRoundError> {
        let round = Self::load_round(&env, round_id)?;
        round.admin.require_auth();
        if round.phase != RoundPhase::Draft && round.phase != RoundPhase::ApplicationsOpen {
            return Err(GrantRoundError::InvalidPhase);
        }
        env.storage()
            .persistent()
            .set(&DataKey::Reviewer(round_id, reviewer.clone()), &true);
        env.events()
            .publish((symbol_short!("rev_add"), round_id), reviewer);
        Ok(())
    }

    pub fn declare_conflict(
        env: Env,
        round_id: u64,
        caller: Address,
        reviewer: Address,
        applicant: Address,
    ) -> Result<(), GrantRoundError> {
        let round = Self::load_round(&env, round_id)?;
        caller.require_auth();
        if caller != round.admin && caller != reviewer {
            return Err(GrantRoundError::Unauthorized);
        }
        env.storage().persistent().set(
            &DataKey::Conflict(round_id, reviewer.clone(), applicant.clone()),
            &true,
        );
        env.events()
            .publish((symbol_short!("conflict"), round_id), (reviewer, applicant));
        Ok(())
    }

    pub fn open_applications(env: Env, round_id: u64) -> Result<(), GrantRoundError> {
        let mut round = Self::load_round(&env, round_id)?;
        round.admin.require_auth();
        if round.phase != RoundPhase::Draft {
            return Err(GrantRoundError::InvalidPhase);
        }
        round.phase = RoundPhase::ApplicationsOpen;
        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);
        env.events()
            .publish((symbol_short!("phase"), round_id), round.phase);
        Ok(())
    }

    pub fn submit_application(
        env: Env,
        round_id: u64,
        applicant: Address,
        requested_amount: i128,
        proposal_hash: BytesN<32>,
    ) -> Result<u64, GrantRoundError> {
        let mut round = Self::load_round(&env, round_id)?;
        applicant.require_auth();
        if round.phase != RoundPhase::ApplicationsOpen {
            return Err(GrantRoundError::InvalidPhase);
        }
        if requested_amount <= 0 || requested_amount > round.budget_total {
            return Err(GrantRoundError::InvalidAmount);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::ApplicantIndex(round_id, applicant.clone()))
        {
            return Err(GrantRoundError::DuplicateApplication);
        }

        let app_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextAppId)
            .unwrap_or(1);
        let next_id = app_id
            .checked_add(1)
            .ok_or(GrantRoundError::ArithmeticOverflow)?;
        env.storage().instance().set(&DataKey::NextAppId, &next_id);

        let app = GrantApplication {
            application_id: app_id,
            round_id,
            applicant: applicant.clone(),
            requested_amount,
            proposal_hash,
            submitted_at: env.ledger().timestamp(),
        };

        round.application_count = round
            .application_count
            .checked_add(1)
            .ok_or(GrantRoundError::ArithmeticOverflow)?;

        env.storage()
            .persistent()
            .set(&DataKey::Application(app_id), &app);
        env.storage()
            .persistent()
            .set(&DataKey::ApplicantIndex(round_id, applicant.clone()), &app_id);
        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);

        env.events().publish(
            (symbol_short!("app_sub"), round_id),
            (app_id, applicant, requested_amount),
        );
        Ok(app_id)
    }

    pub fn start_review(env: Env, round_id: u64) -> Result<(), GrantRoundError> {
        let mut round = Self::load_round(&env, round_id)?;
        round.admin.require_auth();
        if round.phase != RoundPhase::ApplicationsOpen {
            return Err(GrantRoundError::InvalidPhase);
        }
        round.phase = RoundPhase::Review;
        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);
        env.events()
            .publish((symbol_short!("phase"), round_id), round.phase);
        Ok(())
    }

    pub fn record_decision(
        env: Env,
        round_id: u64,
        application_id: u64,
        reviewer: Address,
        status: DecisionStatus,
        approved_amount: i128,
        decision_ref: BytesN<32>,
    ) -> Result<u64, GrantRoundError> {
        let mut round = Self::load_round(&env, round_id)?;
        reviewer.require_auth();
        if round.phase != RoundPhase::Review {
            return Err(GrantRoundError::InvalidPhase);
        }

        let is_reviewer: bool = env
            .storage()
            .persistent()
            .get(&DataKey::Reviewer(round_id, reviewer.clone()))
            .unwrap_or(false);
        if !is_reviewer {
            return Err(GrantRoundError::ReviewerNotAuthorized);
        }

        let app: GrantApplication = env
            .storage()
            .persistent()
            .get(&DataKey::Application(application_id))
            .ok_or(GrantRoundError::ApplicationNotFound)?;
        if app.round_id != round_id {
            return Err(GrantRoundError::ApplicationNotFound);
        }

        // Prevent self-review or declared conflict of interest.
        if reviewer == app.applicant
            || env
                .storage()
                .persistent()
                .get(&DataKey::Conflict(
                    round_id,
                    reviewer.clone(),
                    app.applicant.clone(),
                ))
                .unwrap_or(false)
        {
            return Err(GrantRoundError::ReviewerConflict);
        }

        // Decisions are immutable once recorded.
        if env
            .storage()
            .persistent()
            .has(&DataKey::DecisionByApp(application_id))
        {
            return Err(GrantRoundError::DecisionAlreadyRecorded);
        }

        let effective_amount = match status {
            DecisionStatus::Approved => {
                if approved_amount <= 0 || approved_amount > app.requested_amount {
                    return Err(GrantRoundError::InvalidAmount);
                }
                let new_allocated = round
                    .budget_allocated
                    .checked_add(approved_amount)
                    .ok_or(GrantRoundError::ArithmeticOverflow)?;
                if new_allocated > round.budget_total {
                    return Err(GrantRoundError::BudgetExceeded);
                }
                round.budget_allocated = new_allocated;
                round.approved_count = round
                    .approved_count
                    .checked_add(1)
                    .ok_or(GrantRoundError::ArithmeticOverflow)?;
                approved_amount
            }
            DecisionStatus::Rejected => {
                if approved_amount != 0 {
                    return Err(GrantRoundError::InvalidAmount);
                }
                0
            }
        };

        let decision_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextDecisionId)
            .unwrap_or(1);
        let next_id = decision_id
            .checked_add(1)
            .ok_or(GrantRoundError::ArithmeticOverflow)?;
        env.storage()
            .instance()
            .set(&DataKey::NextDecisionId, &next_id);

        let decision = AllocationDecision {
            decision_id,
            round_id,
            application_id,
            applicant: app.applicant,
            reviewer: reviewer.clone(),
            status,
            approved_amount: effective_amount,
            decision_ref,
            decided_at: env.ledger().timestamp(),
            settled: false,
        };

        round.decision_count = round
            .decision_count
            .checked_add(1)
            .ok_or(GrantRoundError::ArithmeticOverflow)?;

        env.storage()
            .persistent()
            .set(&DataKey::DecisionByApp(application_id), &decision);
        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);

        env.events().publish(
            (symbol_short!("decision"), round_id),
            (decision_id, application_id, status, effective_amount),
        );
        Ok(decision_id)
    }

    pub fn start_settlement(env: Env, round_id: u64) -> Result<(), GrantRoundError> {
        let mut round = Self::load_round(&env, round_id)?;
        round.admin.require_auth();
        if round.phase != RoundPhase::Review {
            return Err(GrantRoundError::InvalidPhase);
        }
        round.phase = RoundPhase::Settling;
        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);
        env.events()
            .publish((symbol_short!("phase"), round_id), round.phase);
        Ok(())
    }

    pub fn settle_allocation(
        env: Env,
        round_id: u64,
        application_id: u64,
    ) -> Result<i128, GrantRoundError> {
        let mut round = Self::load_round(&env, round_id)?;
        round.admin.require_auth();
        if round.phase != RoundPhase::Settling {
            return Err(GrantRoundError::InvalidPhase);
        }

        let mut decision: AllocationDecision = env
            .storage()
            .persistent()
            .get(&DataKey::DecisionByApp(application_id))
            .ok_or(GrantRoundError::DecisionNotFound)?;
        if decision.round_id != round_id || decision.status != DecisionStatus::Approved {
            return Err(GrantRoundError::DecisionNotFound);
        }
        if decision.settled {
            return Err(GrantRoundError::AlreadySettled);
        }

        let new_settled = round
            .budget_settled
            .checked_add(decision.approved_amount)
            .ok_or(GrantRoundError::ArithmeticOverflow)?;
        if new_settled > round.budget_allocated {
            return Err(GrantRoundError::BudgetExceeded);
        }

        decision.settled = true;
        round.budget_settled = new_settled;
        round.settled_count = round
            .settled_count
            .checked_add(1)
            .ok_or(GrantRoundError::ArithmeticOverflow)?;

        env.storage()
            .persistent()
            .set(&DataKey::DecisionByApp(application_id), &decision);
        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);

        env.events().publish(
            (symbol_short!("settled"), round_id),
            (application_id, decision.applicant, decision.approved_amount),
        );
        Ok(decision.approved_amount)
    }

    pub fn finalize_round(env: Env, round_id: u64) -> Result<i128, GrantRoundError> {
        let mut round = Self::load_round(&env, round_id)?;
        round.admin.require_auth();
        if round.phase != RoundPhase::Settling {
            return Err(GrantRoundError::InvalidPhase);
        }
        if round.settled_count != round.approved_count {
            return Err(GrantRoundError::PendingSettlements);
        }

        let unallocated = round
            .budget_total
            .checked_sub(round.budget_settled)
            .ok_or(GrantRoundError::ArithmeticOverflow)?;
        round.budget_refunded = unallocated;
        round.phase = RoundPhase::Settled;

        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);
        env.events()
            .publish((symbol_short!("final"), round_id), unallocated);
        Ok(unallocated)
    }

    pub fn cancel_round(env: Env, round_id: u64) -> Result<i128, GrantRoundError> {
        let mut round = Self::load_round(&env, round_id)?;
        round.admin.require_auth();
        match round.phase {
            RoundPhase::Draft | RoundPhase::ApplicationsOpen | RoundPhase::Review => {}
            _ => return Err(GrantRoundError::InvalidPhase),
        }

        round.budget_refunded = round.budget_total;
        round.budget_allocated = 0;
        round.phase = RoundPhase::Cancelled;

        env.storage()
            .persistent()
            .set(&DataKey::Round(round_id), &round);
        env.events()
            .publish((symbol_short!("cancel"), round_id), round.budget_refunded);
        Ok(round.budget_refunded)
    }

    pub fn get_round(env: Env, round_id: u64) -> Result<GrantRound, GrantRoundError> {
        Self::load_round(&env, round_id)
    }

    pub fn get_application(
        env: Env,
        application_id: u64,
    ) -> Result<GrantApplication, GrantRoundError> {
        env.storage()
            .persistent()
            .get(&DataKey::Application(application_id))
            .ok_or(GrantRoundError::ApplicationNotFound)
    }

    pub fn get_decision(
        env: Env,
        application_id: u64,
    ) -> Result<AllocationDecision, GrantRoundError> {
        env.storage()
            .persistent()
            .get(&DataKey::DecisionByApp(application_id))
            .ok_or(GrantRoundError::DecisionNotFound)
    }

    fn require_initialized(env: &Env) -> Result<(), GrantRoundError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(GrantRoundError::NotInitialized);
        }
        Ok(())
    }

    fn load_round(env: &Env, round_id: u64) -> Result<GrantRound, GrantRoundError> {
        Self::require_initialized(env)?;
        env.storage()
            .persistent()
            .get(&DataKey::Round(round_id))
            .ok_or(GrantRoundError::RoundNotFound)
    }
}

#[cfg(test)]
mod test;
