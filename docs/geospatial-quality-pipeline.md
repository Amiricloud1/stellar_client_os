# Geospatial Evidence Quality Pipeline (#346)

`GeospatialQualityPipeline` in `packages/sdk/src/geospatial-quality-pipeline.ts` validates planting-site geometry and evidence quality at ingestion before records can be used in maps or impact totals.

## Validation Checks

- **CRS**: Enforces `EPSG:4326` / `WGS84`.
- **Bounds & Topology**: Checks closed rings, finite WGS84 coordinates, non-degenerate area, and self-intersecting edges.
- **Precision Policy**: Quarantines overly precise coordinates exceeding `maxDecimalPlaces` (default `5`).
- **Duplicate Geometry**: Uses rotation- and direction-invariant canonical fingerprints to quarantine duplicate polygons.
- **Evidence Linkage**: Requires at least one valid evidence reference with `evidenceId`, `uri`, and `sha256`.

## Schema

See `docs/schemas/planting-site-quality-v1.schema.json`.
