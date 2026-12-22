# Campaign Read-Model Freshness API

Issue #383 adds an authoritative freshness read model for campaign details so
API clients can tell confirmed chain state apart from delayed projections.

## Endpoint

`GET /api/campaigns/{id}/freshness`

The response contains the existing campaign details representation at the top
level and adds a `freshness` object. Existing clients that ignore unknown fields
keep working; no existing field is renamed, removed, or changed.

Optional query parameter:

- `network` — `testnet` or `mainnet`. Defaults to the campaign's network.

Responses:

- `200` — campaign details plus `freshness` metadata.
- `404` — campaign does not exist.

The route always sends `Cache-Control: private, no-store, max-age=0`.

## Field sources

Every chain-derived field reports its authoritative source:

| Field | Source | Confirmed when fresh |
| --- | --- | --- |
| `status` | `chain` | yes |
| `raisedAmount` | `chain` | yes |
| `sponsorCount` | `chain` | yes |
| `treeCount` | `projection` | no |
| `co2Sequestration` | `projection` | no |

`confirmed` is `true` only for a `chain` field whose freshness status is
`fresh`. Projection fields are never reported as confirmed chain state, even
when they are fresh.

## Per-field metadata

Each field entry in `freshness.fields` contains:

| Property | Meaning |
| --- | --- |
| `field` | Field name. |
| `source` | `chain` or `projection`. |
| `confirmed` | `true` only for fresh chain-sourced fields. |
| `freshness` | `fresh`, `stale`, `reorg-corrected`, or `missing`. |
| `ledgerSequence` | Ledger that produced the observed value, or `null`. |
| `observationTime` | ISO-8601 time the indexer observed the value, or `null`. |
| `ageMs` | Milliseconds since `observationTime`, or `null`. |
| `lagLedgers` | Network tip minus observed ledger, or `null`. |
| `reason` | Machine-readable reason when the field is not fresh. |

`freshness.overallStatus` is the worst status across all fields using this
order: `missing` > `stale` > `reorg-corrected` > `fresh`.

## Freshness thresholds

Default thresholds:

- `maxLagLedgers`: `5`
- `maxAgeMs`: `60000` (60 seconds)

A field is `fresh` when `lagLedgers <= maxLagLedgers` and
`ageMs <= maxAgeMs`. Both boundaries are inclusive. Values that exceed either
threshold are `stale`, with `reason` set to `age`, `lag`, or `age_and_lag`.

Invalid threshold overrides fall back to the defaults.

## Missing indexer state

When the indexer has no state for the campaign and network, every field has:

- `freshness: "missing"`
- `confirmed: false`
- `ledgerSequence: null`
- `observationTime: null`
- `ageMs: null`
- `lagLedgers: null`
- `reason: "missing_indexer_state"`

A provider failure degrades to the same `missing` result so campaign details
remain readable. Invalid observations (for example a non-positive ledger
sequence) report `reason: "invalid_observation"`.

## Reorganization correction

When the indexer reports a reorganization (`detectedAt`, `divergedFromLedger`,
`correctedAt`, `correctedByLedger`), an observation is invalidated if any of
these is true:

- `ledgerSequence <= divergedFromLedger`
- `ledgerSequence < correctedByLedger`
- `observationTime < correctedAt`

Invalidated fields report `freshness: "reorg-corrected"`, `confirmed: false`,
and `reason: "reorg_observation_superseded"`. Clients must not treat them as
confirmed until the indexer records a new observation at or after the corrected
ledger and correction time.

`freshness.reorg.affectsObservation` is `true` when at least one field is
currently invalidated by the reported correction.

## Example response

```json
{
  "id": "campaign-1",
  "name": "Coastal restoration",
  "status": "ACTIVE",
  "raisedAmount": "500000",
  "sponsorCount": 12,
  "treeCount": 1200,
  "co2Sequestration": "24000",
  "freshness": {
    "campaignId": "campaign-1",
    "network": "testnet",
    "generatedAt": "2026-12-21T12:00:00.000Z",
    "thresholds": { "maxLagLedgers": 5, "maxAgeMs": 60000 },
    "overallStatus": "fresh",
    "fields": {
      "status": {
        "field": "status",
        "source": "chain",
        "confirmed": true,
        "freshness": "fresh",
        "ledgerSequence": 1000,
        "observationTime": "2026-12-21T11:59:59.000Z",
        "ageMs": 1000,
        "lagLedgers": 0,
        "reason": null
      }
    },
    "reorg": null
  }
}
```

## Modules

- `apps/web/src/lib/campaign-freshness.ts` — pure evaluator and types.
- `apps/web/src/services/campaign-freshness.service.ts` — pluggable indexer
  state provider and report builder.
- `apps/web/src/app/api/campaigns/[id]/freshness/route.ts` — HTTP boundary.
