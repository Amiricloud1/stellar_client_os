-- Migration: API Consumer Identities and Scoped Access Tokens (Issue #384)
--
-- Purpose
-- -------
-- Replace broad shared partner credentials with revocable, least-privilege API
-- consumer identities. Each identity is owned, and each token is scoped to an
-- explicit permission set, network restriction, rate class, expiry, and
-- rotation history.
--
-- Verifier-safe token storage
-- ---------------------------
-- Plaintext bearer tokens are NEVER stored. `api_consumer_tokens` stores only:
--   * `token_prefix`   - short display identifier (first 12 chars)
--   * `verifier_hash`  - SHA-256 hex digest of the complete bearer token
-- High-entropy token secrets (>= 256 bits) make unsalted SHA-256 appropriate
-- for verification. No column accepts or derives the raw secret.
--
-- Compatibility / migration implications
-- ---------------------------------------
-- This migration is additive: it creates new tables and indexes only. It does
-- not alter existing partner credential rows or existing authorization tables.
-- Existing shared credentials can keep working until partners are issued
-- scoped tokens and their shared keys are revoked out of band.
--
-- Rollback notes
-- --------------
-- To roll back: drop `api_consumer_audit_log`, `api_consumer_rotation_history`,
-- `api_consumer_tokens`, and `api_consumer_identities` (in that order for the
-- foreign keys). No existing table is changed.

-- ===== Identities =====

CREATE TABLE IF NOT EXISTS api_consumer_identities (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  owner VARCHAR(256) NOT NULL,
  name VARCHAR(256) NOT NULL,
  description VARCHAR(500),
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  disabled_at TIMESTAMP WITH TIME ZONE,
  disabled_by VARCHAR(128),
  disable_reason VARCHAR(500),
  CONSTRAINT api_consumer_identities_status_check
    CHECK (status IN ('active', 'disabled')),
  CONSTRAINT api_consumer_identities_owner_check
    CHECK (owner <> ''),
  CONSTRAINT api_consumer_identities_name_check
    CHECK (name <> '')
);

CREATE INDEX IF NOT EXISTS idx_api_consumer_identities_owner
  ON api_consumer_identities(owner);

-- ===== Tokens (verifier-safe material only) =====

CREATE TABLE IF NOT EXISTS api_consumer_tokens (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  consumer_id UUID NOT NULL REFERENCES api_consumer_identities(id) ON DELETE CASCADE,
  owner VARCHAR(256) NOT NULL,
  label VARCHAR(128),
  token_prefix VARCHAR(16) NOT NULL,
  verifier_hash CHAR(64) NOT NULL,
  hash_algorithm VARCHAR(16) NOT NULL DEFAULT 'sha256',
  scopes TEXT[] NOT NULL,
  networks TEXT[] NOT NULL,
  rate_class VARCHAR(16) NOT NULL,
  issued_at TIMESTAMP WITH TIME ZONE NOT NULL,
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
  revoked_at TIMESTAMP WITH TIME ZONE,
  revocation_reason VARCHAR(500),
  replaced_by VARCHAR(64),
  rotation_of VARCHAR(64),
  overlap_valid_until TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT api_consumer_tokens_hash_algorithm_check
    CHECK (hash_algorithm = 'sha256'),
  CONSTRAINT api_consumer_tokens_verifier_hash_check
    CHECK (verifier_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT api_consumer_tokens_scopes_nonempty_check
    CHECK (array_length(scopes, 1) >= 1),
  CONSTRAINT api_consumer_tokens_networks_nonempty_check
    CHECK (array_length(networks, 1) >= 1),
  CONSTRAINT api_consumer_tokens_rate_class_check
    CHECK (rate_class IN ('basic', 'pro', 'enterprise')),
  CONSTRAINT api_consumer_tokens_expiry_check
    CHECK (expires_at > issued_at),
  CONSTRAINT api_consumer_tokens_rotation_check
    CHECK (replaced_by IS NULL OR replaced_by <> id),
  CONSTRAINT api_consumer_tokens_self_rotation_check
    CHECK (rotation_of IS NULL OR rotation_of <> id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_api_consumer_tokens_verifier_hash
  ON api_consumer_tokens(verifier_hash);

CREATE INDEX IF NOT EXISTS idx_api_consumer_tokens_consumer
  ON api_consumer_tokens(consumer_id, issued_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_consumer_tokens_expires
  ON api_consumer_tokens(expires_at)
  WHERE revoked_at IS NULL;

-- ===== Rotation history =====

CREATE TABLE IF NOT EXISTS api_consumer_rotation_history (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  consumer_id UUID NOT NULL REFERENCES api_consumer_identities(id) ON DELETE CASCADE,
  token_id VARCHAR(64) NOT NULL REFERENCES api_consumer_tokens(id) ON DELETE CASCADE,
  action VARCHAR(16) NOT NULL,
  actor VARCHAR(128) NOT NULL,
  occurred_at TIMESTAMP WITH TIME ZONE NOT NULL,
  reason VARCHAR(500),
  previous_token_id VARCHAR(64),
  replacement_token_id VARCHAR(64),
  CONSTRAINT api_consumer_rotation_history_action_check
    CHECK (action IN ('issued', 'rotated', 'revoked'))
);

CREATE INDEX IF NOT EXISTS idx_api_consumer_rotation_history_consumer
  ON api_consumer_rotation_history(consumer_id, occurred_at DESC);

-- ===== Audit log (attribution, no secrets) =====

CREATE TABLE IF NOT EXISTS api_consumer_audit_log (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  occurred_at TIMESTAMP WITH TIME ZONE NOT NULL,
  action VARCHAR(32) NOT NULL,
  actor VARCHAR(128) NOT NULL,
  consumer_id UUID,
  owner VARCHAR(256),
  token_id VARCHAR(64),
  reason VARCHAR(128),
  request_id VARCHAR(128),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT api_consumer_audit_log_action_check
    CHECK (action IN (
      'identity_created',
      'identity_disabled',
      'token_issued',
      'token_rotated',
      'token_revoked',
      'request_authorized',
      'request_denied'
    )),
  -- Defense in depth: audit metadata must never carry token material fields.
  CONSTRAINT api_consumer_audit_log_no_secret_metadata_check
    CHECK (
      NOT (metadata ? 'token')
      AND NOT (metadata ? 'secret')
      AND NOT (metadata ? 'verifierHash')
      AND NOT (metadata ? 'verifier_hash')
      AND NOT (metadata ? 'authorization')
    )
);

CREATE INDEX IF NOT EXISTS idx_api_consumer_audit_log_consumer
  ON api_consumer_audit_log(consumer_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_consumer_audit_log_token
  ON api_consumer_audit_log(token_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_consumer_audit_log_action
  ON api_consumer_audit_log(action, occurred_at DESC);
