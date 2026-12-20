# Data-Retention Enforcement Jobs & Verifiable Deletion Evidence

This specification defines automated retention enforcement across personal-data record classes in `@fundable/sdk` (`packages/sdk/src/retention.ts`) with legal-hold exemptions, deterministic dry-run reporting, and idempotent deletion receipts.

## 1. Record-Class Policy Schedule

Retention rules are evaluated per record class (`PersonalDataCategory`) against `RetentionPolicy.isPastRetention(record, now)` and `docs/operations/retention-enforcement-policy.json`:

| Record Class | Default Window | Legal-Hold Eligible | Max Batch Size | Audit Action |
| :--- | :--- | :--- | :--- | :--- |
| `tax` | 2,555 days (7 years) | Yes | 250 | `delete.personal_record` |
| `verification` | 1,095 days (3 years) | Yes | 500 | `delete.personal_record` |
| `upload_metadata` | 90 days | Yes | 1,000 | `delete.personal_record` |

## 2. Legal-Hold Exceptions

- Any record tagged with an active legal hold (`legalHold.active === true`, `holdId`, `reason`, `placedBy`, `placedAt`) is excluded from deletion even after its class retention window expires.
- Skipped records are recorded in the job summary under `heldRecords` (`recordId`, `category`, `holdId`) without mutating underlying rows or requiring `emergencyOverride`.
- Releasing a hold logs an administrative `modify.retention_policy` audit record via `AuditLogger` (`packages/sdk/src/audit.ts`), allowing the next scheduled pass to evaluate standard age eligibility.

## 3. Dry-Run Reporting

- Enforcement jobs default to `mode: "dry_run"` unless explicitly invoked with `mode: "enforce"` and an operator `requestId`.
- A dry-run pass executes the identical `eligibleForDeletion(now)` and legal-hold predicate pipeline and emits a structured JSON report (`evaluatedCount`, `eligibleCount`, `legalHoldSkippedCount`, `candidateRecordIdsByCategory`, `cutoffTimestamps`) while performing zero writes or deletions.

## 4. Idempotent Deletion Receipts

- Every enforced deletion computes a deterministic receipt key `sha256(category + ":" + recordId + ":" + policyVersion)` and persists a `DeletionRecord` containing `receiptId`, `recordId`, `category`, `subjectId` (public wallet identifier only, never secrets), `actor`, `requestId`, `deletedAt`, and `policyDigest`.
- Re-running an enforcement job over an already-purged `recordId` returns the existing `DeletionRecord` receipt as a no-op (`status: "already_deleted"`) instead of failing or emitting duplicate `AuditLogger` events.
