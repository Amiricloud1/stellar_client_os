import { describe, expect, it } from "vitest";
import {
  SatelliteEvidenceRegistry,
  SatelliteEvidenceError,
  SATELLITE_EVIDENCE_SCHEMA_VERSION,
} from "../satellite-evidence.js";

const VALID_DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("SatelliteEvidenceRegistry (#347)", () => {
  it("registers provider-neutral satellite observations and keeps them distinct from human approval", () => {
    const registry = new SatelliteEvidenceRegistry(
      () => new Date("2026-06-15T00:00:00.000Z"),
    );

    const obs = registry.registerObservation({
      observationId: "sat-1",
      campaignId: "camp-1",
      provider: "sentinel-2",
      sceneId: "S2A_MSIL2A_20260601T073621",
      capturedAt: "2026-06-01T07:36:21.000Z",
      retrievedAt: "2026-06-02T10:00:00.000Z",
      spatialResolutionMeters: 10,
      cloudCoverPct: 8,
      integrityDigest: VALID_DIGEST,
      availabilityStatus: "available",
      canopyCoverPct: 68,
      ndviDelta: 0.14,
      limitations: ["10m pixel size cannot resolve individual saplings"],
    });

    expect(obs.schemaVersion).toBe(SATELLITE_EVIDENCE_SCHEMA_VERSION);
    expect(obs.limitations).toHaveLength(1);

    const assessment = registry.assessObservation("sat-1");
    expect(assessment.canSupplementVerification).toBe(true);
    expect(assessment.grantsHumanApproval).toBe(false);
    expect(assessment.isStale).toBe(false);
    expect(assessment.isUnavailable).toBe(false);

    // Attempting to require human approval without humanApproved=true fails
    expect(() =>
      registry.buildVerificationBundle(
        {
          claimId: "claim-1",
          campaignId: "camp-1",
          reportedCanopyCoverPct: 70,
          humanApproved: false,
        },
        undefined,
        true,
      ),
    ).toThrow(SatelliteEvidenceError);

    // With explicit human approval, bundle succeeds and separates human vs satellite evidence
    const bundle = registry.buildVerificationBundle(
      {
        claimId: "claim-1",
        campaignId: "camp-1",
        reportedCanopyCoverPct: 70,
        verifierId: "verifier-human-1",
        verifiedAt: "2026-06-14T12:00:00.000Z",
        humanApproved: true,
      },
      undefined,
      true,
    );

    expect(bundle.humanApproval.approved).toBe(true);
    expect(bundle.satelliteEvidence.usableObservationIds).toEqual(["sat-1"]);
    expect(bundle.requiresHumanReview).toBe(false);
  });

  it("flags stale, unavailable, and contradictory observations", () => {
    const registry = new SatelliteEvidenceRegistry(
      () => new Date("2026-06-15T00:00:00.000Z"),
    );

    // Stale observation (> 30 days old)
    registry.registerObservation({
      observationId: "sat-stale",
      campaignId: "camp-2",
      provider: "landsat-9",
      sceneId: "LC09_L2SP_20260401",
      capturedAt: "2026-04-01T00:00:00.000Z",
      retrievedAt: "2026-04-02T00:00:00.000Z",
      spatialResolutionMeters: 30,
      cloudCoverPct: 5,
      integrityDigest: VALID_DIGEST,
      availabilityStatus: "available",
      canopyCoverPct: 60,
    });

    // Unavailable observation
    registry.registerObservation({
      observationId: "sat-unavail",
      campaignId: "camp-2",
      provider: "planetscope",
      sceneId: "PS_20260610_UNAVAIL",
      capturedAt: "2026-06-10T00:00:00.000Z",
      retrievedAt: "2026-06-11T00:00:00.000Z",
      spatialResolutionMeters: 3,
      cloudCoverPct: 95,
      integrityDigest: VALID_DIGEST,
      availabilityStatus: "unavailable",
      unavailableReason: "Persistent monsoon cloud cover",
    });

    // Contradictory observation (field claims 85% canopy, satellite sees 30%)
    registry.registerObservation({
      observationId: "sat-contra",
      campaignId: "camp-2",
      provider: "sentinel-2",
      sceneId: "S2B_20260612",
      capturedAt: "2026-06-12T00:00:00.000Z",
      retrievedAt: "2026-06-13T00:00:00.000Z",
      spatialResolutionMeters: 10,
      cloudCoverPct: 4,
      integrityDigest: VALID_DIGEST,
      availabilityStatus: "available",
      canopyCoverPct: 30,
    });

    const bundle = registry.buildVerificationBundle({
      claimId: "claim-2",
      campaignId: "camp-2",
      reportedCanopyCoverPct: 85,
      verifierId: "verifier-human-2",
      verifiedAt: "2026-06-14T00:00:00.000Z",
      humanApproved: true,
    });

    expect(bundle.satelliteEvidence.staleObservationIds).toEqual(["sat-stale"]);
    expect(bundle.satelliteEvidence.unavailableObservationIds).toEqual([
      "sat-unavail",
    ]);
    expect(bundle.satelliteEvidence.contradictoryObservationIds).toEqual([
      "sat-contra",
    ]);
    expect(bundle.requiresHumanReview).toBe(true);
  });

  it("rejects invalid digests and inverted timestamps", () => {
    const registry = new SatelliteEvidenceRegistry();

    expect(() =>
      registry.registerObservation({
        observationId: "sat-bad-digest",
        campaignId: "camp-1",
        provider: "sentinel-2",
        sceneId: "S2_1",
        capturedAt: "2026-06-01T00:00:00.000Z",
        retrievedAt: "2026-06-02T00:00:00.000Z",
        spatialResolutionMeters: 10,
        cloudCoverPct: 5,
        integrityDigest: "not-a-sha256",
        availabilityStatus: "available",
      }),
    ).toThrow(SatelliteEvidenceError);

    expect(() =>
      registry.registerObservation({
        observationId: "sat-bad-time",
        campaignId: "camp-1",
        provider: "sentinel-2",
        sceneId: "S2_2",
        capturedAt: "2026-06-05T00:00:00.000Z",
        retrievedAt: "2026-06-01T00:00:00.000Z",
        spatialResolutionMeters: 10,
        cloudCoverPct: 5,
        integrityDigest: VALID_DIGEST,
        availabilityStatus: "available",
      }),
    ).toThrow(SatelliteEvidenceError);
  });
});
