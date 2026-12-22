import { describe, expect, it } from "vitest";
import {
  ANALYTICS_PRIVACY_ENV,
  PrivacyPreservingAggregator,
  analyticsPrivacyConfigSchema,
  applyCohortPrivacy,
  getAnalyticsPrivacyConfigFromEnv,
  normalizePrivacyConfig,
  type CohortSegment,
} from "./analytics-privacy";

const donors = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`);

const segment = (
  key: string,
  count: number,
  prefix = key,
): CohortSegment<{ amount: number }> => ({
  key,
  count,
  values: { amount: count * 10 },
  members: donors(prefix, count),
});

describe("privacy-preserving aggregate analytics (#387)", () => {
  describe("configuration", () => {
    it("defaults to suppressing cohorts smaller than 5", () => {
      expect(normalizePrivacyConfig()).toEqual({
        minCohortSize: 5,
        mode: "suppress",
        coarsenBucketSize: 5,
      });
    });

    it("accepts a valid custom threshold and mode", () => {
      const schema = analyticsPrivacyConfigSchema.parse({
        minCohortSize: 10,
        mode: "coarsen",
        coarsenBucketSize: 20,
      });
      expect(schema).toEqual({
        minCohortSize: 10,
        mode: "coarsen",
        coarsenBucketSize: 20,
      });
    });

    it("rejects thresholds below 2", () => {
      expect(() => normalizePrivacyConfig({ minCohortSize: 1 })).toThrow(
        /minCohortSize/,
      );
      expect(() => normalizePrivacyConfig({ minCohortSize: 2.5 })).toThrow(
        /minCohortSize/,
      );
    });

    it("rejects a coarsening band narrower than the threshold", () => {
      expect(() =>
        normalizePrivacyConfig({ minCohortSize: 5, mode: "coarsen", coarsenBucketSize: 4 }),
      ).toThrow(/coarsenBucketSize/);
    });

    it("reads and validates environment configuration", () => {
      const env = {
        [ANALYTICS_PRIVACY_ENV.minCohortSize]: "8",
        [ANALYTICS_PRIVACY_ENV.mode]: "coarsen",
        [ANALYTICS_PRIVACY_ENV.coarsenBucketSize]: "10",
      };
      expect(getAnalyticsPrivacyConfigFromEnv(env)).toEqual({
        minCohortSize: 8,
        mode: "coarsen",
        coarsenBucketSize: 10,
      });

      expect(() =>
        getAnalyticsPrivacyConfigFromEnv({
          [ANALYTICS_PRIVACY_ENV.mode]: "reveal",
        }),
      ).toThrow(/suppress|coarsen/);
      expect(() =>
        getAnalyticsPrivacyConfigFromEnv({
          [ANALYTICS_PRIVACY_ENV.minCohortSize]: "abc",
        }),
      ).toThrow(/integer/);
    });
  });

  describe("suppression mode", () => {
    it("suppresses a small cohort and a complementary cohort", () => {
      const result = applyCohortPrivacy(
        [segment("north", 4), segment("south", 7), segment("east", 12)],
        { minCohortSize: 5 },
      );

      const north = result.segments.find((item) => item.key === "north")!;
      const south = result.segments.find((item) => item.key === "south")!;
      const east = result.segments.find((item) => item.key === "east")!;

      expect(north.status).toBe("suppressed");
      expect(north.reason).toBe("below_min_cohort");
      expect(north.count).toBeNull();
      expect(north.values).toBeNull();

      // Complementary suppression removes the smallest released sibling so
      // the suppressed cohort cannot be derived from the total.
      expect(south.status).toBe("suppressed");
      expect(south.reason).toBe("complementary_suppression");
      expect(east.status).toBe("released");
      expect(east.count).toBe(12);
      expect(result.total.suppressed).toBe(true);
      expect(result.total.count).toBeNull();
      expect(result.suppressedSegmentCount).toBe(2);
    });

    it("releases a cohort at the exact minimum boundary", () => {
      const result = applyCohortPrivacy([segment("a", 5), segment("b", 7)], {
        minCohortSize: 5,
      });
      expect(result.segments.every((item) => item.status === "released")).toBe(
        true,
      );
      expect(result.total.count).toBe(12);
      expect(result.total.suppressed).toBe(false);
    });

    it("suppresses a cohort one below the minimum boundary", () => {
      const result = applyCohortPrivacy([segment("a", 4), segment("b", 7)], {
        minCohortSize: 5,
      });
      expect(result.segments.every((item) => item.status === "suppressed")).toBe(
        true,
      );
      expect(result.total.count).toBeNull();
    });

    it("suppresses the total for a single small cohort", () => {
      const result = applyCohortPrivacy([segment("only", 3)], {
        minCohortSize: 5,
      });
      expect(result.segments[0].status).toBe("suppressed");
      expect(result.total.suppressed).toBe(true);
      expect(result.total.reason).toBe("complementary_suppression");
    });

    it("releases an empty result without inventing a cohort", () => {
      const result = applyCohortPrivacy([], { minCohortSize: 5 });
      expect(result.segments).toEqual([]);
      expect(result.total).toMatchObject({ count: 0, suppressed: false });
    });

    it("rejects invalid segment input", () => {
      expect(() =>
        applyCohortPrivacy([segment("a", 5), segment("a", 6)], { minCohortSize: 5 }),
      ).toThrow(/Duplicate/);
      expect(() =>
        applyCohortPrivacy([{ key: "a", count: -1, values: {} }], { minCohortSize: 5 }),
      ).toThrow(/non-negative integer/);
      expect(() =>
        applyCohortPrivacy(
          [{ key: "a", count: 5, values: {}, members: ["x"] }],
          { minCohortSize: 5 },
        ),
      ).toThrow(/match its count/);
    });
  });

  describe("coarsening mode", () => {
    it("coarsens every count into bands and withholds small-cohort values", () => {
      const result = applyCohortPrivacy(
        [segment("small", 3), segment("mid", 7), segment("exact", 10)],
        { minCohortSize: 5, mode: "coarsen", coarsenBucketSize: 5 },
      );

      const small = result.segments.find((item) => item.key === "small")!;
      const mid = result.segments.find((item) => item.key === "mid")!;
      const exact = result.segments.find((item) => item.key === "exact")!;

      expect(small).toMatchObject({
        status: "coarsened",
        coarsened: true,
        band: "1-4",
        values: null,
      });
      expect(mid).toMatchObject({ band: "5-9", coarsened: true });
      expect(exact).toMatchObject({ band: "10-14", coarsened: true });
      expect(result.total).toMatchObject({
        suppressed: false,
        coarsened: true,
        band: "20-24",
      });
      expect(result.coarsenedSegmentCount).toBe(3);
    });

    it("coarsens a single small cohort without returning its exact count", () => {
      const result = applyCohortPrivacy([segment("small", 2)], {
        minCohortSize: 5,
        mode: "coarsen",
      });
      expect(result.segments[0].count).not.toBe(2);
      expect(result.segments[0].band).toBe("1-4");
      expect(result.segments[0].values).toBeNull();
      expect(result.total.count).not.toBe(2);
    });
  });

  describe("differencing and repeated-filter protection", () => {
    it("blocks differencing a small cohort out of the aggregate total", () => {
      const result = applyCohortPrivacy(
        [segment("a", 4), segment("b", 6), segment("c", 8)],
        { minCohortSize: 5 },
      );

      // a and b are both suppressed and the total is withheld, so no equation
      // combines released counts to recover a (4) or b (6).
      expect(result.segments.find((item) => item.key === "a")!.status).toBe("suppressed");
      expect(result.segments.find((item) => item.key === "b")!.status).toBe("suppressed");
      expect(result.total.count).toBeNull();
    });

    it("suppresses a follow-up filter that isolates a small difference", () => {
      const aggregator = new PrivacyPreservingAggregator({ minCohortSize: 5 });
      const first = aggregator.aggregate([
        segment("released", 6, "d"),
      ]);
      expect(first.segments[0].status).toBe("released");

      // Same six donors minus one: difference of 1 < threshold.
      const narrowed = aggregator.aggregate([
        segment("narrowed", 5, "d"),
      ]);
      expect(narrowed.segments[0].status).toBe("suppressed");
      expect(narrowed.segments[0].reason).toBe("reconstruction_risk");
      expect(narrowed.total.suppressed).toBe(true);
    });

    it("suppresses an overlapping filter whose intersection is below threshold", () => {
      const aggregator = new PrivacyPreservingAggregator({ minCohortSize: 5 });
      aggregator.aggregate([segment("first", 6, "d")]);

      const overlapping: CohortSegment<{ amount: number }> = {
        key: "overlap",
        count: 6,
        values: { amount: 60 },
        members: ["d-3", "d-4", "d-5", "d-6", "other-1", "other-2"],
      };
      const result = aggregator.aggregate([overlapping]);
      expect(result.segments[0].status).toBe("suppressed");
      expect(result.segments[0].reason).toBe("reconstruction_risk");
    });

    it("allows an identical repeated filter to return the same safe result", () => {
      const aggregator = new PrivacyPreservingAggregator({ minCohortSize: 5 });
      const query = [segment("north", 6, "n"), segment("south", 3, "s")];

      const first = aggregator.aggregate(query);
      const second = aggregator.aggregate(query);

      expect(second).toEqual(first);
      expect(second.segments.find((item) => item.key === "south")!.status).toBe(
        "suppressed",
      );
      expect(second.segments.find((item) => item.key === "north")!.status).toBe(
        "suppressed",
      );
    });

    it("allows a disjoint query and releases it when large enough", () => {
      const aggregator = new PrivacyPreservingAggregator({ minCohortSize: 5 });
      aggregator.aggregate([segment("first", 6, "a")]);

      const disjoint = aggregator.aggregate([segment("second", 6, "b")]);
      expect(disjoint.segments[0].status).toBe("released");
      expect(disjoint.segments[0].count).toBe(6);
    });

    it("tracks released cohorts and clears them on reset", () => {
      const aggregator = new PrivacyPreservingAggregator({ minCohortSize: 5 });
      aggregator.aggregate([segment("first", 6, "a")]);
      expect(aggregator.getReleasedCohortCount()).toBe(1);
      aggregator.reset();
      expect(aggregator.getReleasedCohortCount()).toBe(0);

      // After reset the previously blocked narrowing query is allowed again.
      const narrowed = aggregator.aggregate([
        segment("narrowed", 5, "a"),
      ]);
      expect(narrowed.segments[0].status).toBe("released");
    });

    it("accepts a stateless history for pure differencing checks", () => {
      const previous = [{ members: donors("x", 6), count: 6 }];
      const result = applyCohortPrivacy(
        [segment("followup", 5, "x")],
        { minCohortSize: 5 },
        previous,
      );
      expect(result.segments[0].status).toBe("suppressed");
      expect(result.segments[0].reason).toBe("reconstruction_risk");
    });
  });
});
