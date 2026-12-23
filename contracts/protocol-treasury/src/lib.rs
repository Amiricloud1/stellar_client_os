#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, Symbol, Vec,
};

/// Errors returned by the protocol treasury accounting contract.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TreasuryError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    InvalidAmount = 4,
    InsufficientAvailable = 5,
    InsufficientReserved = 6,
    OutflowNotFound = 7,
    InvalidOutflowState = 8,
    ArithmeticOverflow = 9,
    InvariantViolation = 10,
}

/// Append-only accounting event kinds for protocol treasury operations.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum AccountingEventKind {
    FeeAccrued,
    InflowRecorded,
    LiabilityReserved,
    ReservationReleased,
    OutflowApproved,
    OutflowDisbursed,
    TransferFailed,
    RefundRecorded,
    ReconciliationChecked,
}

/// Lifecycle state of an approved treasury outflow.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum OutflowStatus {
    Approved,
    Disbursed,
    Failed,
    Refunded,
}

/// Per-asset accounting ledger independent of campaign escrow accounting.
///
/// Core invariants:
/// 1. `available >= 0`, `reserved >= 0`, `disbursed >= 0`
/// 2. `total_inflows - total_refunds == available + reserved + disbursed`
/// 3. Expected contract balance for the asset is `available + reserved`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetLedger {
    pub asset: Address,
    pub total_inflows: i128,
    pub total_fees_accrued: i128,
    pub total_refunds: i128,
    pub available: i128,
    pub reserved: i128,
    pub disbursed: i128,
    pub failed_transfers: u32,
}

/// Record of an approved protocol outflow.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OutflowRecord {
    pub outflow_id: u64,
    pub asset: Address,
    pub recipient: Address,
    pub amount: i128,
    pub status: OutflowStatus,
    pub reference: Symbol,
    pub created_at: u64,
    pub updated_at: u64,
}

/// Append-only accounting log entry.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountingEvent {
    pub seq: u64,
    pub kind: AccountingEventKind,
    pub asset: Address,
    pub amount: i128,
    pub actor: Address,
    pub reference: Symbol,
    pub timestamp: u64,
}

/// Result of reconciling an asset's ledger against an observed balance.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReconciliationReport {
    pub asset: Address,
    pub expected_balance: i128,
    pub observed_balance: i128,
    pub available: i128,
    pub reserved: i128,
    pub disbursed: i128,
    pub drift: i128,
    pub is_reconciled: bool,
    pub checked_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Treasurer,
    AssetLedger(Address),
    Outflow(u64),
    NextOutflowId,
    NextEventSeq,
    Event(u64),
}

#[contract]
pub struct ProtocolTreasuryContract;

#[contractimpl]
impl ProtocolTreasuryContract {
    /// Initialize the protocol treasury with an admin and a treasurer.
    pub fn initialize(env: Env, admin: Address, treasurer: Address) -> Result<(), TreasuryError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(TreasuryError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::Treasurer, &treasurer);
        env.storage().instance().set(&DataKey::NextOutflowId, &1u64);
        env.storage().instance().set(&DataKey::NextEventSeq, &1u64);
        Ok(())
    }

    /// Update the authorized treasurer address (admin only).
    pub fn set_treasurer(
        env: Env,
        admin: Address,
        new_treasurer: Address,
    ) -> Result<(), TreasuryError> {
        Self::require_admin(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::Treasurer, &new_treasurer);
        Ok(())
    }

    /// Record a protocol-owned fee accrual into the asset's available balance.
    pub fn accrue_fee(
        env: Env,
        caller: Address,
        asset: Address,
        amount: i128,
        reference: Symbol,
    ) -> Result<AssetLedger, TreasuryError> {
        Self::require_authorized(&env, &caller)?;
        Self::validate_positive_amount(amount)?;

        let mut ledger = Self::load_or_init_ledger(&env, &asset);
        ledger.total_inflows = ledger
            .total_inflows
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.total_fees_accrued = ledger
            .total_fees_accrued
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.available = ledger
            .available
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;

        Self::check_invariants(&ledger)?;
        Self::save_ledger(&env, &ledger);
        Self::append_event(
            &env,
            AccountingEventKind::FeeAccrued,
            asset,
            amount,
            caller,
            reference,
        );
        Ok(ledger)
    }

    /// Record a general protocol-owned inflow into the asset's available balance.
    pub fn record_inflow(
        env: Env,
        caller: Address,
        asset: Address,
        amount: i128,
        reference: Symbol,
    ) -> Result<AssetLedger, TreasuryError> {
        Self::require_authorized(&env, &caller)?;
        Self::validate_positive_amount(amount)?;

        let mut ledger = Self::load_or_init_ledger(&env, &asset);
        ledger.total_inflows = ledger
            .total_inflows
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.available = ledger
            .available
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;

        Self::check_invariants(&ledger)?;
        Self::save_ledger(&env, &ledger);
        Self::append_event(
            &env,
            AccountingEventKind::InflowRecorded,
            asset,
            amount,
            caller,
            reference,
        );
        Ok(ledger)
    }

    /// Move funds from available to reserved liabilities.
    pub fn reserve_liability(
        env: Env,
        caller: Address,
        asset: Address,
        amount: i128,
        reference: Symbol,
    ) -> Result<AssetLedger, TreasuryError> {
        Self::require_authorized(&env, &caller)?;
        Self::validate_positive_amount(amount)?;

        let mut ledger = Self::load_or_init_ledger(&env, &asset);
        if ledger.available < amount {
            return Err(TreasuryError::InsufficientAvailable);
        }
        ledger.available = ledger
            .available
            .checked_sub(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.reserved = ledger
            .reserved
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;

        Self::check_invariants(&ledger)?;
        Self::save_ledger(&env, &ledger);
        Self::append_event(
            &env,
            AccountingEventKind::LiabilityReserved,
            asset,
            amount,
            caller,
            reference,
        );
        Ok(ledger)
    }

    /// Release previously reserved liabilities back to available funds.
    pub fn release_reservation(
        env: Env,
        caller: Address,
        asset: Address,
        amount: i128,
        reference: Symbol,
    ) -> Result<AssetLedger, TreasuryError> {
        Self::require_authorized(&env, &caller)?;
        Self::validate_positive_amount(amount)?;

        let mut ledger = Self::load_or_init_ledger(&env, &asset);
        if ledger.reserved < amount {
            return Err(TreasuryError::InsufficientReserved);
        }
        ledger.reserved = ledger
            .reserved
            .checked_sub(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.available = ledger
            .available
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;

        Self::check_invariants(&ledger)?;
        Self::save_ledger(&env, &ledger);
        Self::append_event(
            &env,
            AccountingEventKind::ReservationReleased,
            asset,
            amount,
            caller,
            reference,
        );
        Ok(ledger)
    }

    /// Approve an outflow by reserving the requested amount from available funds.
    pub fn approve_outflow(
        env: Env,
        caller: Address,
        asset: Address,
        recipient: Address,
        amount: i128,
        reference: Symbol,
    ) -> Result<OutflowRecord, TreasuryError> {
        Self::require_authorized(&env, &caller)?;
        Self::validate_positive_amount(amount)?;

        let mut ledger = Self::load_or_init_ledger(&env, &asset);
        if ledger.available < amount {
            return Err(TreasuryError::InsufficientAvailable);
        }
        ledger.available = ledger
            .available
            .checked_sub(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.reserved = ledger
            .reserved
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        Self::check_invariants(&ledger)?;
        Self::save_ledger(&env, &ledger);

        let outflow_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextOutflowId)
            .unwrap_or(1);
        let next_id = outflow_id
            .checked_add(1)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        env.storage()
            .instance()
            .set(&DataKey::NextOutflowId, &next_id);

        let now = env.ledger().timestamp();
        let record = OutflowRecord {
            outflow_id,
            asset: asset.clone(),
            recipient,
            amount,
            status: OutflowStatus::Approved,
            reference: reference.clone(),
            created_at: now,
            updated_at: now,
        };
        env.storage()
            .persistent()
            .set(&DataKey::Outflow(outflow_id), &record);

        Self::append_event(
            &env,
            AccountingEventKind::OutflowApproved,
            asset,
            amount,
            caller,
            reference,
        );
        Ok(record)
    }

    /// Mark an approved outflow as disbursed, moving funds from reserved to disbursed.
    pub fn disburse_outflow(
        env: Env,
        caller: Address,
        outflow_id: u64,
    ) -> Result<OutflowRecord, TreasuryError> {
        Self::require_authorized(&env, &caller)?;

        let mut record: OutflowRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Outflow(outflow_id))
            .ok_or(TreasuryError::OutflowNotFound)?;
        if record.status != OutflowStatus::Approved {
            return Err(TreasuryError::InvalidOutflowState);
        }

        let mut ledger = Self::load_or_init_ledger(&env, &record.asset);
        if ledger.reserved < record.amount {
            return Err(TreasuryError::InsufficientReserved);
        }
        ledger.reserved = ledger
            .reserved
            .checked_sub(record.amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.disbursed = ledger
            .disbursed
            .checked_add(record.amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        Self::check_invariants(&ledger)?;
        Self::save_ledger(&env, &ledger);

        record.status = OutflowStatus::Disbursed;
        record.updated_at = env.ledger().timestamp();
        env.storage()
            .persistent()
            .set(&DataKey::Outflow(outflow_id), &record);

        Self::append_event(
            &env,
            AccountingEventKind::OutflowDisbursed,
            record.asset.clone(),
            record.amount,
            caller,
            record.reference.clone(),
        );
        Ok(record)
    }

    /// Record a failed transfer for an approved outflow, returning reserved funds to available.
    pub fn record_failed_transfer(
        env: Env,
        caller: Address,
        outflow_id: u64,
    ) -> Result<OutflowRecord, TreasuryError> {
        Self::require_authorized(&env, &caller)?;

        let mut record: OutflowRecord = env
            .storage()
            .persistent()
            .get(&DataKey::Outflow(outflow_id))
            .ok_or(TreasuryError::OutflowNotFound)?;
        if record.status != OutflowStatus::Approved {
            return Err(TreasuryError::InvalidOutflowState);
        }

        let mut ledger = Self::load_or_init_ledger(&env, &record.asset);
        if ledger.reserved < record.amount {
            return Err(TreasuryError::InsufficientReserved);
        }
        ledger.reserved = ledger
            .reserved
            .checked_sub(record.amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.available = ledger
            .available
            .checked_add(record.amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.failed_transfers = ledger
            .failed_transfers
            .checked_add(1)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        Self::check_invariants(&ledger)?;
        Self::save_ledger(&env, &ledger);

        record.status = OutflowStatus::Failed;
        record.updated_at = env.ledger().timestamp();
        env.storage()
            .persistent()
            .set(&DataKey::Outflow(outflow_id), &record);

        Self::append_event(
            &env,
            AccountingEventKind::TransferFailed,
            record.asset.clone(),
            record.amount,
            caller,
            record.reference.clone(),
        );
        Ok(record)
    }

    /// Record a refund out of available funds (e.g., fee rebate or overpayment return).
    pub fn record_refund(
        env: Env,
        caller: Address,
        asset: Address,
        amount: i128,
        reference: Symbol,
    ) -> Result<AssetLedger, TreasuryError> {
        Self::require_authorized(&env, &caller)?;
        Self::validate_positive_amount(amount)?;

        let mut ledger = Self::load_or_init_ledger(&env, &asset);
        if ledger.available < amount {
            return Err(TreasuryError::InsufficientAvailable);
        }
        ledger.available = ledger
            .available
            .checked_sub(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        ledger.total_refunds = ledger
            .total_refunds
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?;

        Self::check_invariants(&ledger)?;
        Self::save_ledger(&env, &ledger);
        Self::append_event(
            &env,
            AccountingEventKind::RefundRecorded,
            asset,
            amount,
            caller,
            reference,
        );
        Ok(ledger)
    }

    /// Reconcile an asset's internal accounting ledger against an observed balance.
    ///
    /// `drift = observed_balance - (available + reserved)`.
    /// A zero drift indicates exact reconciliation.
    pub fn reconcile_asset(
        env: Env,
        caller: Address,
        asset: Address,
        observed_balance: i128,
    ) -> Result<ReconciliationReport, TreasuryError> {
        Self::require_authorized(&env, &caller)?;
        if observed_balance < 0 {
            return Err(TreasuryError::InvalidAmount);
        }

        let ledger = Self::load_or_init_ledger(&env, &asset);
        Self::check_invariants(&ledger)?;

        let expected_balance = ledger
            .available
            .checked_add(ledger.reserved)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        let drift = observed_balance
            .checked_sub(expected_balance)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        let now = env.ledger().timestamp();

        Self::append_event(
            &env,
            AccountingEventKind::ReconciliationChecked,
            asset.clone(),
            drift,
            caller,
            symbol_short!("reconcile"),
        );

        Ok(ReconciliationReport {
            asset,
            expected_balance,
            observed_balance,
            available: ledger.available,
            reserved: ledger.reserved,
            disbursed: ledger.disbursed,
            drift,
            is_reconciled: drift == 0,
            checked_at: now,
        })
    }

    /// Query the current accounting ledger for an asset.
    pub fn get_asset_ledger(env: Env, asset: Address) -> AssetLedger {
        Self::load_or_init_ledger(&env, &asset)
    }

    /// Query an outflow record by ID.
    pub fn get_outflow(env: Env, outflow_id: u64) -> Option<OutflowRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::Outflow(outflow_id))
    }

    /// Query the total number of append-only accounting events recorded.
    pub fn get_event_count(env: Env) -> u64 {
        let next: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextEventSeq)
            .unwrap_or(1);
        next.saturating_sub(1)
    }

    /// Query a range of append-only accounting events (1-indexed, inclusive).
    pub fn get_events(env: Env, start_seq: u64, limit: u32) -> Vec<AccountingEvent> {
        let mut results = Vec::new(&env);
        if start_seq == 0 || limit == 0 {
            return results;
        }
        let total = Self::get_event_count(env.clone());
        let mut seq = start_seq;
        let mut count = 0u32;
        while seq <= total && count < limit {
            if let Some(ev) = env.storage().persistent().get(&DataKey::Event(seq)) {
                results.push_back(ev);
            }
            seq += 1;
            count += 1;
        }
        results
    }

    fn require_admin(env: &Env, caller: &Address) -> Result<(), TreasuryError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(TreasuryError::NotInitialized)?;
        if *caller != admin {
            return Err(TreasuryError::Unauthorized);
        }
        caller.require_auth();
        Ok(())
    }

    fn require_authorized(env: &Env, caller: &Address) -> Result<(), TreasuryError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(TreasuryError::NotInitialized)?;
        let treasurer: Address = env
            .storage()
            .instance()
            .get(&DataKey::Treasurer)
            .ok_or(TreasuryError::NotInitialized)?;
        if *caller != admin && *caller != treasurer {
            return Err(TreasuryError::Unauthorized);
        }
        caller.require_auth();
        Ok(())
    }

    fn validate_positive_amount(amount: i128) -> Result<(), TreasuryError> {
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        Ok(())
    }

    fn load_or_init_ledger(env: &Env, asset: &Address) -> AssetLedger {
        env.storage()
            .persistent()
            .get(&DataKey::AssetLedger(asset.clone()))
            .unwrap_or(AssetLedger {
                asset: asset.clone(),
                total_inflows: 0,
                total_fees_accrued: 0,
                total_refunds: 0,
                available: 0,
                reserved: 0,
                disbursed: 0,
                failed_transfers: 0,
            })
    }

    fn save_ledger(env: &Env, ledger: &AssetLedger) {
        env.storage()
            .persistent()
            .set(&DataKey::AssetLedger(ledger.asset.clone()), ledger);
    }

    fn check_invariants(ledger: &AssetLedger) -> Result<(), TreasuryError> {
        if ledger.available < 0
            || ledger.reserved < 0
            || ledger.disbursed < 0
            || ledger.total_inflows < 0
            || ledger.total_refunds < 0
        {
            return Err(TreasuryError::InvariantViolation);
        }

        let net_inflows = ledger
            .total_inflows
            .checked_sub(ledger.total_refunds)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        let allocated = ledger
            .available
            .checked_add(ledger.reserved)
            .and_then(|v| v.checked_add(ledger.disbursed))
            .ok_or(TreasuryError::ArithmeticOverflow)?;

        if net_inflows != allocated {
            return Err(TreasuryError::InvariantViolation);
        }
        Ok(())
    }

    fn append_event(
        env: &Env,
        kind: AccountingEventKind,
        asset: Address,
        amount: i128,
        actor: Address,
        reference: Symbol,
    ) {
        let seq: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextEventSeq)
            .unwrap_or(1);
        let event = AccountingEvent {
            seq,
            kind,
            asset: asset.clone(),
            amount,
            actor,
            reference,
            timestamp: env.ledger().timestamp(),
        };
        env.storage()
            .persistent()
            .set(&DataKey::Event(seq), &event);
        env.storage()
            .instance()
            .set(&DataKey::NextEventSeq, &(seq + 1));
        env.events()
            .publish((symbol_short!("treasury"), asset), event);
    }
}

#[cfg(test)]
mod test;
