# API and SDK Deprecation Telemetry Dashboard Specification

This specification defines privacy-safe deprecation counters, strict label-cardinality bounds, and configurable metric retention for tracking usage of deprecated `@fundable/sdk` methods, REST API endpoints, and webhook schema versions prior to removal.

## 1. Privacy-Safe Counter Schema

Telemetry emitters record only aggregated version and operation counters (`fundable_deprecated_surface_calls_total` in `docs/operations/deprecation-telemetry-metrics.json`):

- **Permitted Labels (Bounded Cardinality):**
  - `surface`: enum `sdk` | `rest_api` | `webhook` (`3` values)
  - `sdk_minor_version`: normalized `MAJOR.MINOR` semver bucket capped at `12` active versions; older or malformed strings collapse into `"other"`
  - `operation`: registered deprecated operation ID allowlist capped at `50` entries; unknown values collapse into `"unmapped_operation"`
  - `deprecation_phase`: enum `warning` | `sunset_imminent` | `retired` (`3` values)
- **Worst-Case Series Cardinality:** `3 * 13 * 51 * 3 = 5,967` time series maximum, preventing Prometheus/TSDB cardinality explosions under untrusted client input.
- **Zero PII / Zero High-Cardinality Identifiers:** Wallet addresses (`G...`), Stellar transaction hashes, client IPs, raw `User-Agent` strings, and `requestId` correlation IDs are explicitly prohibited in metric labels.

## 2. Configurable Retention & Sunset Gating

- Aggregated counter series default to `90` days retention (`configurable` between `7` and `365` days via `DEPRECATION_TELEMETRY_RETENTION_DAYS`).
- Dashboard panels surface 7-day and 30-day call rates per `(surface, operation, sdk_minor_version)` so maintainers can verify zero or below-threshold traffic before advancing a surface from `sunset_imminent` to `retired`.
