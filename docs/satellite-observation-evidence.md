# Satellite-Observation Evidence References

## Overview

`SatelliteEvidenceRegistry` (`packages/sdk/src/satellite-evidence.ts`) attaches provider-neutral remote-sensing evidence references to campaign verification while preserving source/resolution limitations.

## Human Approval Boundary

- Remote observations always emit `grantsHumanApproval: false` and can never substitute for explicit human approval.
- `assessObservation` and `buildVerificationBundle` evaluate staleness, unavailability, cloud cover, resolution limits, and canopy-cover contradictions against field claims.

## Schema

See `docs/schemas/satellite-observation-evidence-v1.schema.json`.
