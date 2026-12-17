# Breaking-Release Compatibility Policy for Public SDK, API, Webhook, and Contract Surfaces

This policy establishes binding versioning rules, supported-client windows, machine- and human-readable deprecation signals, and component ownership (`docs/operations/component-ownership-runbook.md`) across every public Fundable Protocol integration surface (`docs/operations/public-surface-compatibility.json`).

## 1. Public Surface Compatibility Matrix

| Public Surface | Versioning Rule | Supported-Client Window | Required Deprecation Signals | Min Notice | Concrete Owner |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `@fundable/sdk` (`packages/sdk`) | SemVer 2.0 managed via `@changesets/cli` | Current `MAJOR` + `N-1` `MAJOR` critical/security fixes for `180` days (`90` days pre-1.0 minor) | `@deprecated` TypeScript JSDoc, `packages/sdk/CHANGELOG.md` migration entry, deprecation counter | `90` days | SDK maintainers |
| REST API (`docs/openapi.yaml`) | Path-prefix major (`/api/v1`) + additive-only minor changes | `N` and `N-1` major versions supported concurrently for `180` days | `Deprecation` & RFC 8594 `Sunset` HTTP response headers, `deprecated: true` in `docs/openapi.yaml` | `180` days | Backend/API owners |
| Webhook Payloads (`docs/webhooks/event-schemas.md`) | Integer `eventVersion` envelope discriminator | `180`-day version-pinned or dual-schema window | `X-Fundable-Webhook-Deprecation` header + schema changelog | `180` days | Backend/API owners |
| Soroban Contracts & Events (`contracts/`) | WASM hash + `EventSchemaVersion` (`packages/sdk/src/utils/EventDomainMapper.ts`) | `ProjectionReplayEngine` retains backward replay across `SUPPORTED_EVENT_SCHEMA_VERSIONS` | `DeploymentRegistry` `deprecated` transition + release migration guide | `180` days | Contracts team |

## 2. Definition of a Breaking Change

Any of the following requires a major version increment and full deprecation window:
- Removing or renaming an exported TypeScript symbol, required parameter, or CJS/ESM entrypoint in `@fundable/sdk` (`packages/sdk/test-consumer/`).
- Removing an HTTP endpoint, tightening request validation on existing fields, or removing/changing the type of a response/webhook property.
- Changing Soroban contract function signatures, error code numbers, or event topic/payload layouts without a new `EventSchemaVersion`.
