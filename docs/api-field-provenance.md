# API Field-Level Provenance

Issue #388 adds stable, public field-level provenance metadata to financial and
impact API responses. Consumers can tell whether a value is user-entered,
indexed, contract-confirmed, or derived, without relying on internal record
identifiers.

The metadata is attached as a companion `fieldProvenance` property on the
response body. The published JSON Schema lives at
[`docs/schemas/field-provenance-v1.schema.json`](schemas/field-provenance-v1.schema.json).

## Provenance sources

| Source | Meaning |
|--------|---------|
| `user_entered` | Supplied directly by a user, for example a donation amount, currency or declared planting area. |
| `indexed` | Observed from an off-chain indexer or mirror, for example event counts or provider status. |
| `contract_confirmed` | Confirmed by an on-chain ledger transaction or contract, for example a settled amount or ledger state. |
| `derived` | Computed from other public fields listed in `derivedFrom`. |

## Metadata shape

```json
{
  "schemaVersion": 1,
  "domain": "impact_figure",
  "fields": {
    "impact.treeCount": { "source": "indexed" },
    "impact.co2Tonnes": {
      "source": "derived",
      "derivedFrom": ["impact.species", "impact.treeCount"]
    },
    "impact.fundingRaisedAmount": { "source": "contract_confirmed" },
    "impact.areaHectares": { "source": "user_entered" }
  }
}
```

Rules enforced by `normalizeFieldProvenance`:

- `schemaVersion` is `1`.
- `domain` is a stable lowercase public name.
- Every entry has one valid `source`.
- `derived` entries must list at least one public field in `derivedFrom`; other
  sources must not specify `derivedFrom`.
- `asOf`, when present, is a valid ISO-8601 timestamp.
- Field paths and `derivedFrom` entries are validated as public paths. Internal
  identifiers (keys such as `id`, `internal`, `database`, `row`, `record`,
  `secret`, `wallet`, `address`, `email`, `phone`, `token`, `hash`, `tenant`,
  `account`, `session`, and camelCase `...Id` segments) are rejected.
- Field keys and `derivedFrom` lists are sorted, so equal metadata always
  serializes identically.

## Stable domain definitions

The module `apps/web/src/lib/api-field-provenance.ts` exports stable metadata
for three domains:

### Donation totals (`donation_total`)

| Field | Source | Notes |
|-------|--------|-------|
| `donation.amount` | `user_entered` | Donor-supplied amount |
| `donation.confirmedAmount` | `contract_confirmed` | Settled on the ledger |
| `donation.pendingAmount` | `indexed` | Observed but not yet confirmed |
| `donation.count` | `indexed` | Indexed donation entries |
| `donation.latestAt` | `indexed` | Latest indexed donation time |
| `donation.totalAmount` | `derived` | From `donation.confirmedAmount` and `donation.pendingAmount` |

### Impact figures (`impact_figure`)

| Field | Source | Notes |
|-------|--------|-------|
| `impact.treeCount` | `indexed` | Indexed verification events |
| `impact.species` | `user_entered` | Declared by the campaign creator |
| `impact.areaHectares` | `user_entered` | Declared planting area |
| `impact.sponsorCount` | `indexed` | Indexed sponsor records |
| `impact.fundingRaisedAmount` | `contract_confirmed` | Settled contributions |
| `impact.co2Tonnes` | `derived` | From `impact.treeCount` and `impact.species` |

### Settlement statuses (`settlement_status`)

| Field | Source | Notes |
|-------|--------|-------|
| `settlement.amount` | `contract_confirmed` | Settled amount |
| `settlement.ledgerState` | `contract_confirmed` | On-chain transaction state |
| `settlement.providerStatus` | `indexed` | Off-ramp provider callback state |
| `settlement.currency` | `user_entered` | Chosen payout currency |
| `settlement.updatedAt` | `indexed` | Last observed update |
| `settlement.status` | `derived` | From `settlement.ledgerState` and `settlement.providerStatus` |

Builders accept an optional `asOf` timestamp for the observation time:
`buildDonationTotalProvenance({ asOf })`, `buildImpactFigureProvenance({ asOf })`
and `buildSettlementStatusProvenance({ asOf })`. Without `asOf`, metadata is
completely static and deterministic.

## Response integration

Responses are annotated with `withFieldProvenance(body, metadata)`:

- `GET /api/campaigns/{id}/donations` — attaches `donation_total` metadata to
  the donation summary.
- `GET /api/campaigns/{id}/impact` — attaches `impact_figure` metadata to the
  impact history response.
- `POST /api/offramp/callback` and `GET`/`POST /api/offramp/reconcile` —
  attach `settlement_status` metadata to settlement responses.

Example response excerpt:

```json
{
  "success": true,
  "data": { "summary": { "totalTrees": 500 } },
  "fieldProvenance": {
    "schemaVersion": 1,
    "domain": "impact_figure",
    "fields": { "impact.treeCount": { "source": "indexed" } }
  }
}
```

## Cache path

- `fieldProvenanceFingerprint(metadata)` returns a deterministic SHA-256 hash
  of normalized metadata.
- `fieldProvenanceCacheKey(baseKey, metadata)` appends `:pv:<fingerprint16>` to
  the application cache key, so entries produced under different provenance
  rules or observation times are never mixed.
- `stampCachedResponse(cachedBody, metadata)` returns a copy with fresh
  metadata attached; the cached body is not mutated.
- `isCachedProvenanceFresh(cachedBody, metadata)` checks whether a cached body
  already carries the expected normalized metadata.

## Pagination path

`withPaginatedFieldProvenance(page, itemMetadata)` prefixes item fields with
`items[].` (for example `items[].impact.treeCount`) and applies the same
metadata to every page. Page number, page size and cursors are never embedded
in the metadata, so provenance is identical across pages.

## Report export path

- `fieldProvenanceExportRows(metadata)` returns sorted rows with `field`,
  `source`, `derivedFrom` and `asOf`.
- `fieldProvenanceToCsv(metadata)` renders deterministic CSV with the header
  `field,source,derived_from,as_of`.
- `buildFieldProvenanceExportManifest(metadata, { exportedAt })` builds the
  manifest included alongside JSON report exports.

Exports retain only public field names and sources; the same internal-identifier
validation applies to every exported row.
