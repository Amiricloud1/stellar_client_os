# Bounded Streaming Exports for Large Donor and Impact Datasets

This specification defines the streaming export contract (`docs/operations/streaming-export-limits.json`) for large donor, sponsorship, and tree-planting impact datasets so exports remain memory-bounded, snapshot-consistent, revocable mid-stream, and time-capped.

## 1. Four Mandatory Streaming Invariants

1. **Bounded Page Streaming (`maxPageSize: 500`):** Exports iterate strictly in cursor-addressed pages (`defaultPageSize: 200`, hard ceiling `500` rows) and flush each chunk directly to the response stream without buffering the full dataset in memory.
2. **Point-in-Time Snapshot Consistency:** On stream initialization, the exporter pins `(snapshotLedgerSequence, snapshotCutoffIso)`. Every subsequent cursor page queries `WHERE ledger_sequence <= snapshotLedgerSequence` so concurrent donations or verifications never cause duplicate or skipped rows across pages.
3. **Periodic Access Revalidation:** Authorization (`AccessController` with `export.personal_data` in `packages/sdk/src/audit.ts`, restricted to `admin` role by `DEFAULT_ACCESS_POLICY`) is re-evaluated at start and at least every `10` pages or `30,000 ms`. If session revocation or role downgrade occurs mid-export, streaming halts immediately with `EXPORT_AUTH_REVOKED` and logs a `DENIED` audit entry.
4. **Cancellation & Maximum Export Duration (`maxExportDurationMs: 300000`):** Export workers wire client disconnect / `AbortSignal` propagation and enforce a hard `5-minute` (`300,000 ms`) wall-clock deadline. Cancelled or timed-out streams release database cursors immediately and append an explicit trailer/error status (`EXPORT_CANCELLED` or `EXPORT_DEADLINE_EXCEEDED`) so partial files are never mistaken for complete exports.
