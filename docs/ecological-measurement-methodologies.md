# Versioned Ecological Measurement Methodologies

## Overview

`EcologicalMethodologyRegistry` (`packages/sdk/src/ecological-methodology.ts`) attaches versioned methodology definitions, units, geographic scope, measurement dates, and uncertainty metadata to every ecological impact record (`trees_planted`, `habitat_restored`, `carbon_sequestered`).

## Historical Immutability & Migration

- Each `ImpactRecord` stores a frozen `methodologySnapshot` at recording time.
- Registering a new methodology version never mutates or silently recalculates historical records; use `previewRecalculation` for non-mutating comparisons.
- Legacy v1 records can be migrated via `migrateLegacyImpactRecord` without altering historical `reportedValue`.

## Schema

See `docs/schemas/ecological-impact-record-v2.schema.json`.
