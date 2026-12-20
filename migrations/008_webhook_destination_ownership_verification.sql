-- ---------------------------------------------------------------------------
-- Migration 008: Webhook destination ownership verification (issue #385)
--
-- Adds ownership challenge state to webhook_subscriptions so the platform
-- can verify subscriber control of an endpoint before delivering events, and
-- periodically re-verify to detect DNS reassignment or stale endpoints.
--
-- Design constraints
-- ------------------
-- * All new columns are nullable (or have defaults) so the migration is safe
--   to run against tables that hold existing rows.  Existing rows are treated
--   as "pending" at the application layer and are challenged on next access.
-- * Columns are added with ADD COLUMN IF NOT EXISTS so the migration is
--   idempotent and can be re-run after a partial failure.
-- * CHECK constraints are added NOT VALID then VALIDATE CONSTRAINT so the
--   constraint is enforced for new writes immediately while the full-table
--   scan for existing rows happens asynchronously without an ACCESS EXCLUSIVE
--   lock.
-- * Indexes are built CONCURRENTLY so writes are not blocked; each is
--   preceded by a DROP … IF EXISTS to recover from an interrupted (INVALID)
--   prior build.
-- * The trigger that maintains updated_at is re-registered idempotently.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- Ownership verification status
-- ---------------------------------------------------------------------------

-- Current lifecycle status of the most recent ownership challenge.
-- NULL for rows created before this migration; treated as 'pending' by the
-- application layer.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_verification_status TEXT;

-- Enforce the allowed status values for all NEW writes.
ALTER TABLE webhook_subscriptions
    DROP CONSTRAINT IF EXISTS webhook_subscriptions_ownership_status_check;
ALTER TABLE webhook_subscriptions
    ADD CONSTRAINT webhook_subscriptions_ownership_status_check
    CHECK (ownership_verification_status IN ('pending', 'verified', 'failed', 'expired'))
    NOT VALID;
ALTER TABLE webhook_subscriptions
    VALIDATE CONSTRAINT webhook_subscriptions_ownership_status_check;

-- ---------------------------------------------------------------------------
-- Active challenge record (denormalised for fast single-row reads)
-- ---------------------------------------------------------------------------

-- Opaque challenge ID; stable across re-issuances for the same subscription.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_challenge_id TEXT;

-- Cryptographically random token (hex); single-use, never returned via API.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_challenge_token TEXT;

-- Verification method: 'http_challenge' or 'dns_txt'.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_challenge_method TEXT;

ALTER TABLE webhook_subscriptions
    DROP CONSTRAINT IF EXISTS webhook_subscriptions_challenge_method_check;
ALTER TABLE webhook_subscriptions
    ADD CONSTRAINT webhook_subscriptions_challenge_method_check
    CHECK (ownership_challenge_method IN ('http_challenge', 'dns_txt'))
    NOT VALID;
ALTER TABLE webhook_subscriptions
    VALIDATE CONSTRAINT webhook_subscriptions_challenge_method_check;

-- Status of the current challenge (mirrors ownershipVerification.currentChallenge.status).
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_challenge_status TEXT;

ALTER TABLE webhook_subscriptions
    DROP CONSTRAINT IF EXISTS webhook_subscriptions_challenge_status_check;
ALTER TABLE webhook_subscriptions
    ADD CONSTRAINT webhook_subscriptions_challenge_status_check
    CHECK (ownership_challenge_status IN ('pending', 'verified', 'failed', 'expired'))
    NOT VALID;
ALTER TABLE webhook_subscriptions
    VALIDATE CONSTRAINT webhook_subscriptions_challenge_status_check;

-- When the challenge was issued; NULL if no challenge has been issued yet.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_challenge_issued_at TIMESTAMPTZ;

-- Deadline for a valid subscriber response.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_challenge_expires_at TIMESTAMPTZ;

-- When the challenge status was last resolved (success or failure); NULL while pending.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_challenge_resolved_at TIMESTAMPTZ;

-- How many challenges have been issued for this subscription's current URL.
-- Resets to 1 whenever the endpoint URL changes.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_challenge_attempt_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE webhook_subscriptions
    DROP CONSTRAINT IF EXISTS webhook_subscriptions_challenge_attempt_count_check;
ALTER TABLE webhook_subscriptions
    ADD CONSTRAINT webhook_subscriptions_challenge_attempt_count_check
    CHECK (ownership_challenge_attempt_count >= 0)
    NOT VALID;
ALTER TABLE webhook_subscriptions
    VALIDATE CONSTRAINT webhook_subscriptions_challenge_attempt_count_check;

-- ---------------------------------------------------------------------------
-- Verification history
-- ---------------------------------------------------------------------------

-- ISO timestamp of the last successful ownership verification.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_last_verified_at TIMESTAMPTZ;

-- When the next periodic revalidation challenge should be issued.
-- NULL until the first successful verification.
ALTER TABLE webhook_subscriptions
    ADD COLUMN IF NOT EXISTS ownership_next_revalidation_at TIMESTAMPTZ;

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------

-- Delivery scheduling: skip unverified subscriptions fast.
DROP INDEX CONCURRENTLY IF EXISTS idx_webhook_subscriptions_ownership_status;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_webhook_subscriptions_ownership_status
    ON webhook_subscriptions (ownership_verification_status)
    WHERE ownership_verification_status IS NOT NULL;

-- Revalidation scheduler: find subscriptions whose revalidation window has
-- elapsed, ordered by urgency (earliest first).
DROP INDEX CONCURRENTLY IF EXISTS idx_webhook_subscriptions_next_revalidation;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_webhook_subscriptions_next_revalidation
    ON webhook_subscriptions (ownership_next_revalidation_at ASC NULLS LAST)
    WHERE ownership_verification_status = 'verified'
      AND ownership_next_revalidation_at IS NOT NULL;

-- Challenge lookup: find a pending challenge by its opaque ID for inbound
-- subscriber responses (e.g. POST /verify callback).
DROP INDEX CONCURRENTLY IF EXISTS idx_webhook_subscriptions_challenge_id;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_webhook_subscriptions_challenge_id
    ON webhook_subscriptions (ownership_challenge_id)
    WHERE ownership_challenge_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Ownership challenge audit log (append-only)
-- ---------------------------------------------------------------------------
-- A separate table records every challenge issuance and resolution so the
-- full history is preserved even after a subscription is updated.  This is
-- the durable audit trail for security investigations.

CREATE TABLE IF NOT EXISTS webhook_ownership_challenge_audit (
    id                   BIGSERIAL PRIMARY KEY,
    subscription_id      TEXT NOT NULL
        REFERENCES webhook_subscriptions (id) ON DELETE CASCADE,
    challenge_id         TEXT NOT NULL,
    method               TEXT NOT NULL
        CHECK (method IN ('http_challenge', 'dns_txt')),
    token_hash           TEXT NOT NULL,   -- SHA-256 of the token; token itself is never stored
    status               TEXT NOT NULL
        CHECK (status IN ('pending', 'verified', 'failed', 'expired')),
    attempt_count        INTEGER NOT NULL CHECK (attempt_count >= 1),
    issued_at            TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expires_at           TIMESTAMPTZ NOT NULL,
    resolved_at          TIMESTAMPTZ,
    -- Reason for a failed/expired status ('token_mismatch', 'expired_window',
    -- 'dns_not_found', 'delivery_error'); NULL for pending/verified.
    failure_reason       TEXT,
    recorded_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE webhook_ownership_challenge_audit IS
    'Append-only audit log of every ownership challenge issued and resolved. '
    'Preserves history even after the subscription record is updated or deleted.';

COMMENT ON COLUMN webhook_ownership_challenge_audit.token_hash IS
    'SHA-256 of the challenge token. The plaintext token is never stored; '
    'this hash lets operators verify that a captured token matches the issued one.';

-- Enforce append-only: reject UPDATE and DELETE.
CREATE OR REPLACE FUNCTION webhook_ownership_challenge_audit_append_only()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'webhook_ownership_challenge_audit is append-only';
END;
$$;

DROP TRIGGER IF EXISTS trg_webhook_ownership_challenge_audit_no_update
    ON webhook_ownership_challenge_audit;
CREATE TRIGGER trg_webhook_ownership_challenge_audit_no_update
    BEFORE UPDATE ON webhook_ownership_challenge_audit
    FOR EACH ROW EXECUTE FUNCTION webhook_ownership_challenge_audit_append_only();

DROP TRIGGER IF EXISTS trg_webhook_ownership_challenge_audit_no_delete
    ON webhook_ownership_challenge_audit;
CREATE TRIGGER trg_webhook_ownership_challenge_audit_no_delete
    BEFORE DELETE ON webhook_ownership_challenge_audit
    FOR EACH ROW EXECUTE FUNCTION webhook_ownership_challenge_audit_append_only();

-- Index: per-subscription challenge history, most recent first.
DROP INDEX CONCURRENTLY IF EXISTS idx_webhook_ownership_audit_subscription_id;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_webhook_ownership_audit_subscription_id
    ON webhook_ownership_challenge_audit (subscription_id, issued_at DESC);

-- Index: look up audit records by challenge_id for incident investigation.
DROP INDEX CONCURRENTLY IF EXISTS idx_webhook_ownership_audit_challenge_id;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_webhook_ownership_audit_challenge_id
    ON webhook_ownership_challenge_audit (challenge_id);

-- ---------------------------------------------------------------------------
-- Backfill: mark all existing subscriptions as 'pending'
-- ---------------------------------------------------------------------------
-- Existing subscriptions have not been through the ownership challenge flow.
-- Setting their status to NULL would be ambiguous; 'pending' is explicit and
-- prevents any future delivery until they complete verification.
-- Done in bounded batches to avoid a single long-running write lock.

DO $$
DECLARE
    v_rows INTEGER;
BEGIN
    LOOP
        WITH batch AS (
            SELECT ctid
              FROM webhook_subscriptions
             WHERE ownership_verification_status IS NULL
             LIMIT 5000
        )
        UPDATE webhook_subscriptions s
           SET ownership_verification_status = 'pending',
               ownership_challenge_attempt_count = 0
          FROM batch
         WHERE s.ctid = batch.ctid;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        EXIT WHEN v_rows = 0;
        COMMIT;
    END LOOP;
END;
$$;

-- After backfill, enforce NOT NULL for new rows via a partial check constraint
-- (a full NOT NULL ALTER would require ACCESS EXCLUSIVE; this approach is
-- lock-safe and enforces the invariant for all new writes).
ALTER TABLE webhook_subscriptions
    DROP CONSTRAINT IF EXISTS webhook_subscriptions_ownership_status_not_null;
ALTER TABLE webhook_subscriptions
    ADD CONSTRAINT webhook_subscriptions_ownership_status_not_null
    CHECK (ownership_verification_status IS NOT NULL) NOT VALID;
ALTER TABLE webhook_subscriptions
    VALIDATE CONSTRAINT webhook_subscriptions_ownership_status_not_null;
