# Carbon-Credit Issuance Registry

## Overview

`CarbonCreditRegistry` (`packages/sdk/src/carbon-credit-registry.ts`) links every issued carbon-credit record to a unique, independently verified campaign outcome and external registry reference to prevent double issuance.

## Invariants

- **No automatic certification**: Every issuance record explicitly sets `automaticCertification: false`.
- **Double-issuance prevention**: Enforces unique `serialId`, per-outcome `idempotencyKey` deduplication, and strict volume caps against `verifiedTonnesCO2e` while supporting partial issuance and partial/full retirement.
- **Outcome corrections**: Downward corrections or revocations flag affected issuances as `flagged_for_review` and block further issuance against the superseded outcome.

## Schema

See `docs/schemas/carbon-credit-issuance-v1.schema.json`.
