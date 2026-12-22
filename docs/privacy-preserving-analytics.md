# Privacy-Preserving Aggregate Analytics

Issue #387. Dashboards, leaderboards, and public reports must not reveal an
individual donor or planter through a small cohort or through a sequence of
related filter queries.

The release boundary is `apps/web/src/lib/analytics-privacy.ts`. Raw per-segment
counts and values enter this module; only the returned aggregate is safe to
show to a dashboard or export.

## Configuration

| Setting | Environment variable | Default | Rule |
| --- | --- | --- | --- |
| Minimum cohort size | `ANALYTICS_PRIVACY_MIN_COHORT_SIZE` | `5` | Integer, at least `2`. |
| Release mode | `ANALYTICS_PRIVACY_MODE` | `suppress` | `suppress` or `coarsen`. |
| Coarsening band width | `ANALYTICS_PRIVACY_COARSEN_BUCKET_SIZE` | equal to threshold | Integer, at least the threshold. |

Invalid environment values throw instead of silently disabling the threshold.
Call `getAnalyticsPrivacyConfigFromEnv()` to read the values, or pass an
explicit `AnalyticsPrivacyConfigInput` to the release functions.

## Release modes

### `suppress`

1. A segment with `0 < count < minCohortSize` is suppressed with reason
   `below_min_cohort`.
2. If any segment is suppressed and more than one segment exists, the smallest
   released segment is also suppressed with reason
   `complementary_suppression`. This guarantees at least two unknown segments,
   so the suppressed value cannot be recovered by subtracting released
   siblings from the total.
3. The total is suppressed whenever any segment is suppressed.

### `coarsen`

Every count is reported as a band of width `coarsenBucketSize` (for example
`5-9`). Segments smaller than `minCohortSize` report a band such as `1-4` and
their metric values are withheld. Exact counts are never returned.

## Differencing and repeated filters

`PrivacyPreservingAggregator` stores the opaque member set of each cohort it
released. Before releasing a later cohort it compares the two sets:

* a remaining subset or superset difference smaller than the threshold is
  suppressed with reason `reconstruction_risk`;
* an overlap smaller than the threshold is suppressed for the same reason;
* an identical repeat of a released cohort is allowed because it reveals
  nothing new;
* a disjoint cohort is unaffected.

Member labels are only used for this check and are never returned. Call
`reset()` between tenants or campaigns, or use the pure
`applyCohortPrivacy(segments, config, releasedHistory)` function when the caller
manages history itself.

## Example

```ts
import { PrivacyPreservingAggregator } from "@/lib/analytics-privacy";

const aggregator = new PrivacyPreservingAggregator({ minCohortSize: 5 });

const result = aggregator.aggregate([
  { key: "north", count: 4, values: { trees: 40 }, members: ["u1", "u2", "u3", "u4"] },
  { key: "south", count: 7, values: { trees: 70 }, members: [...] },
  { key: "east", count: 12, values: { trees: 120 }, members: [...] },
]);

// north and south are suppressed; east is released; the total is suppressed.
```

## Limits

The module prevents small-cohort reconstruction from the aggregate it returns
and from adaptive combinations it has observed through the same aggregator
instance. Callers must keep one aggregator per tenant/campaign, must not bypass
the module for exports, and must not include member labels in logs or responses.
