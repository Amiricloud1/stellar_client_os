# Auditable Impact Calculation Engine

## Overview

`calculateImpact` (`packages/sdk/src/impact-calculation-engine.ts`) provides pure, versioned ecological impact calculations so derived totals are independently reproducible from source observations.

## Reproducibility Guarantees

- Every `ImpactCalculationResult` emits normalized `inputReferences`, `coefficients`, `outputUnit`, `roundingPolicy`, and a deterministic SHA-256 `inputFingerprint`.
- Explicit unit conversion (`convertUnit`) and deterministic rounding (`applyRounding`: `half_even`, `half_up`, `floor`, `ceil`) ensure bit-for-bit identical outputs across repeated runs.

## Schema

See `docs/schemas/impact-calculation-result-v1.schema.json`.
