# Survival-Rate Cohorts for Planted-Tree Outcome Tracking

## Overview

`SurvivalCohortTracker` (`packages/sdk/src/survival-rate-cohorts.ts`) tracks tree survival over time by planting cohort so ecological impact is evaluated against an explicit denominator rather than initial planting counts alone.

## Capabilities

- **Cohort creation & denominators**: Records `initialPlantedCount`, `effectivePlantedCount`, scheduled observation windows (`dueAt`, `gracePeriodEndAt`), and evidence provenance.
- **Measured vs. estimated survival**: Distinguishes full census observations (`basis: "measured"`) from partial plot/stratified sampling (`basis: "estimated"`) and surfaces `samplingCoverageRatio` and `projectedSurvivingTrees`.
- **Missing windows & corrections**: Identifies overdue unobserved windows as `"missing"` and records append-only `CohortCorrection` entries while preserving denominator invariants.

## Schema

See `docs/schemas/survival-rate-cohort-v1.schema.json`.
