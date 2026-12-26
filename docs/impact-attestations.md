# Independent Campaign Impact Attestations (#342)

`ImpactAttestationRegistry` in `packages/sdk/src/impact-attestations.ts` separates creator-reported impact observations from independently attested totals and contested claims.

## Key Invariants

- **Immutable Observations**: Original creator-reported observations are never overwritten by attestations or disputes.
- **Verifier Independence**: Campaign creators are blocked from self-attesting their own observations.
- **Dispute Lifecycle**: Attestations track `undisputed`, `disputed`, `upheld`, and `overturned` states with full audit metadata.
- **Provenance & Confidence**: Campaign summaries report `creatorReportedTotal`, `independentlyAttestedTotal`, and `contestedTotal` alongside `provenance` and `confidenceState`.

## Schema

See `docs/schemas/impact-attestation-v1.schema.json`.
