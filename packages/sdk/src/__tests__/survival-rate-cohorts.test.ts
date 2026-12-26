import { describe, expect, it } from "vitest";
import {
  SurvivalCohortTracker,
  SurvivalCohortError,
  SURVIVAL_COHORT_SCHEMA_VERSION,
} from "../survival-rate-cohorts.js";

const BASE_PROVENANCE = {
  sourceType: "field_survey" as const,
  collectorId: "auditor-1",
  evidenceUri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
  contentDigest: "sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
  capturedAt: "2026-01-10T00:00:00.000Z",
};

describe("SurvivalCohortTracker (#345)", () => {
  it("tracks census (measured) vs partial sampling (estimated) survival and missing windows", () => {
    const tracker = new SurvivalCohortTracker(
      () => new Date("2026-08-01T00:00:00.000Z"),
    );

    const cohort = tracker.createCohort({
      cohortId: "cohort-1",
      campaignId: "camp-1",
      species: "Acacia tortilis",
      siteId: "site-ke-01",
      plantedAt: "2026-01-01T00:00:00.000Z",
      initialPlantedCount: 1000,
      scheduledWindows: [
        {
          windowId: "m3",
          label: "3-Month Check",
          dueAt: "2026-04-01T00:00:00.000Z",
          gracePeriodEndAt: "2026-04-15T00:00:00.000Z",
        },
        {
          windowId: "m6",
          label: "6-Month Check",
          dueAt: "2026-07-01T00:00:00.000Z",
          gracePeriodEndAt: "2026-07-15T00:00:00.000Z",
        },
        {
          windowId: "m12",
          label: "12-Month Check",
          dueAt: "2027-01-01T00:00:00.000Z",
          gracePeriodEndAt: "2027-01-15T00:00:00.000Z",
        },
      ],
      provenance: BASE_PROVENANCE,
    });

    expect(cohort.schemaVersion).toBe(SURVIVAL_COHORT_SCHEMA_VERSION);
    expect(cohort.initialPlantedCount).toBe(1000);

    // Record partial sample at m6, leaving m3 missing and m12 pending
    const obs = tracker.recordObservation({
      observationId: "obs-m6",
      cohortId: "cohort-1",
      windowId: "m6",
      observedAt: "2026-07-05T00:00:00.000Z",
      samplingMethod: "stratified_sample",
      sampledCount: 200,
      survivingCount: 170,
      evidenceProvenance: {
        ...BASE_PROVENANCE,
        capturedAt: "2026-07-05T00:00:00.000Z",
      },
    });

    expect(obs.basis).toBe("estimated");
    expect(obs.survivalRate).toBe(0.85);
    expect(obs.samplingCoverageRatio).toBe(0.2);

    const summary = tracker.getSurvivalSummary(
      "cohort-1",
      new Date("2026-08-01T00:00:00.000Z"),
    );
    expect(summary.latestBasis).toBe("estimated");
    expect(summary.measuredSurvivalRate).toBeNull();
    expect(summary.estimatedSurvivalRate).toBe(0.85);
    expect(summary.projectedSurvivingTrees).toBe(850);
    expect(summary.missingWindowIds).toEqual(["m3"]);
    expect(
      summary.windowStatuses.find((w) => w.windowId === "m12")?.status,
    ).toBe("pending");

    // Record full census at m12
    const census = tracker.recordObservation({
      observationId: "obs-m12",
      cohortId: "cohort-1",
      windowId: "m12",
      observedAt: "2027-01-05T00:00:00.000Z",
      samplingMethod: "census",
      sampledCount: 1000,
      survivingCount: 820,
      evidenceProvenance: {
        ...BASE_PROVENANCE,
        capturedAt: "2027-01-05T00:00:00.000Z",
      },
    });

    expect(census.basis).toBe("measured");
    const finalSummary = tracker.getSurvivalSummary(
      "cohort-1",
      new Date("2027-01-10T00:00:00.000Z"),
    );
    expect(finalSummary.latestBasis).toBe("measured");
    expect(finalSummary.measuredSurvivalRate).toBe(0.82);
    expect(finalSummary.estimatedSurvivalRate).toBeNull();
    expect(finalSummary.projectedSurvivingTrees).toBe(820);
  });

  it("supports append-only cohort corrections and enforces denominator invariants", () => {
    const tracker = new SurvivalCohortTracker(
      () => new Date("2026-05-01T00:00:00.000Z"),
    );

    tracker.createCohort({
      cohortId: "cohort-2",
      campaignId: "camp-2",
      species: "Rhizophora mangle",
      siteId: "site-mz-02",
      plantedAt: "2026-01-01T00:00:00.000Z",
      initialPlantedCount: 500,
      scheduledWindows: [
        {
          windowId: "m3",
          label: "3-Month Check",
          dueAt: "2026-04-01T00:00:00.000Z",
          gracePeriodEndAt: "2026-04-15T00:00:00.000Z",
        },
      ],
      provenance: BASE_PROVENANCE,
    });

    tracker.recordObservation({
      observationId: "obs-1",
      cohortId: "cohort-2",
      windowId: "m3",
      observedAt: "2026-04-05T00:00:00.000Z",
      samplingMethod: "random_plot_sample",
      sampledCount: 100,
      survivingCount: 80,
      evidenceProvenance: BASE_PROVENANCE,
    });

    const correction = tracker.applyCohortCorrection({
      correctionId: "corr-1",
      cohortId: "cohort-2",
      correctedBy: "ops-lead",
      reason: "Nursery delivery sheet recounted to 480 saplings",
      revisedPlantedCount: 480,
      evidenceRef: "ipfs://recount-sheet-1",
    });

    expect(correction.previousPlantedCount).toBe(500);
    expect(correction.revisedPlantedCount).toBe(480);

    const summary = tracker.getSurvivalSummary("cohort-2");
    expect(summary.initialPlantedCount).toBe(500);
    expect(summary.effectivePlantedCount).toBe(480);
    expect(summary.projectedSurvivingTrees).toBe(384);
    expect(summary.correctionCount).toBe(1);

    // Rejecting correction below previously sampled count
    expect(() =>
      tracker.applyCohortCorrection({
        correctionId: "corr-2",
        cohortId: "cohort-2",
        correctedBy: "ops-lead",
        reason: "Invalid shrinkage",
        revisedPlantedCount: 50,
        evidenceRef: "ipfs://bad",
      }),
    ).toThrow(SurvivalCohortError);
  });

  it("rejects denominator violations and duplicate observations", () => {
    const tracker = new SurvivalCohortTracker(
      () => new Date("2026-05-01T00:00:00.000Z"),
    );

    tracker.createCohort({
      cohortId: "cohort-3",
      campaignId: "camp-3",
      species: "Pinus sylvestris",
      siteId: "site-eu-01",
      plantedAt: "2026-01-01T00:00:00.000Z",
      initialPlantedCount: 100,
      scheduledWindows: [
        {
          windowId: "m3",
          label: "3-Month Check",
          dueAt: "2026-04-01T00:00:00.000Z",
          gracePeriodEndAt: "2026-04-15T00:00:00.000Z",
        },
      ],
      provenance: BASE_PROVENANCE,
    });

    // survivingCount > sampledCount
    expect(() =>
      tracker.recordObservation({
        observationId: "obs-bad-1",
        cohortId: "cohort-3",
        windowId: "m3",
        observedAt: "2026-04-02T00:00:00.000Z",
        samplingMethod: "random_plot_sample",
        sampledCount: 20,
        survivingCount: 25,
        evidenceProvenance: BASE_PROVENANCE,
      }),
    ).toThrow(SurvivalCohortError);

    // census with partial sampledCount
    expect(() =>
      tracker.recordObservation({
        observationId: "obs-bad-2",
        cohortId: "cohort-3",
        windowId: "m3",
        observedAt: "2026-04-02T00:00:00.000Z",
        samplingMethod: "census",
        sampledCount: 50,
        survivingCount: 40,
        evidenceProvenance: BASE_PROVENANCE,
      }),
    ).toThrow(SurvivalCohortError);
  });
});
