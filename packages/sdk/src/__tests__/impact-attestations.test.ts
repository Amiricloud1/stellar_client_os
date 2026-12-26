import { describe, expect, it } from "vitest";
import {
  ImpactAttestationRegistry,
  ImpactAttestationError,
  IMPACT_ATTESTATION_SCHEMA_VERSION,
} from "../impact-attestations.js";

describe("ImpactAttestationRegistry (#342)", () => {
  it("distinguishes creator-reported totals from independently attested and contested totals without mutating observations", () => {
    const registry = new ImpactAttestationRegistry(
      () => new Date("2026-06-10T12:00:00.000Z"),
    );

    const obs1 = registry.recordObservation({
      observationId: "obs-1",
      campaignId: "camp-1",
      creatorId: "creator-1",
      metricType: "trees_planted",
      reportedValue: 1000,
      unit: "trees",
      observedAt: "2026-06-01T00:00:00.000Z",
    });

    const obs2 = registry.recordObservation({
      observationId: "obs-2",
      campaignId: "camp-1",
      creatorId: "creator-1",
      metricType: "trees_planted",
      reportedValue: 500,
      unit: "trees",
      observedAt: "2026-06-05T00:00:00.000Z",
    });

    // Initially creator_reported_only
    const initialSummary = registry.getCampaignImpactSummary(
      "camp-1",
      "trees_planted",
    );
    expect(initialSummary.creatorReportedTotal).toBe(1500);
    expect(initialSummary.independentlyAttestedTotal).toBe(0);
    expect(initialSummary.contestedTotal).toBe(0);
    expect(initialSummary.provenance).toBe("creator_reported_only");
    expect(initialSummary.confidenceState).toBe("unverified");

    // Independent verifier attests obs-1 with a slightly lower verified count (950)
    const att1 = registry.submitAttestation({
      attestationId: "att-1",
      observationId: obs1.observationId,
      verifierId: "verifier-1",
      verifierOrganization: "OpenForest Auditors",
      methodologyVersion: "2.1.0",
      attestedValue: 950,
      evidenceRefs: [
        {
          evidenceId: "ev-1",
          uri: "ipfs://QmEvidence1",
          sha256: "abc123",
        },
      ],
    });
    expect(att1.schemaVersion).toBe(IMPACT_ATTESTATION_SCHEMA_VERSION);
    expect(att1.disputeStatus).toBe("undisputed");

    // Original observation is never overwritten
    expect(registry.getObservation("obs-1").reportedValue).toBe(1000);

    // Second verifier attests obs-2, which is then disputed
    registry.submitAttestation({
      attestationId: "att-2",
      observationId: obs2.observationId,
      verifierId: "verifier-2",
      verifierOrganization: "EarthVerify",
      methodologyVersion: "2.1.0",
      attestedValue: 480,
      evidenceRefs: [{ evidenceId: "ev-2", uri: "ipfs://QmEvidence2" }],
    });
    registry.openDispute("att-2", "auditor-3", "Cloud cover obscured plot B");

    const contestedSummary = registry.getCampaignImpactSummary(
      "camp-1",
      "trees_planted",
    );
    expect(contestedSummary.creatorReportedTotal).toBe(1500);
    expect(contestedSummary.independentlyAttestedTotal).toBe(950);
    expect(contestedSummary.contestedTotal).toBe(480);
    expect(contestedSummary.provenance).toBe("mixed");
    expect(contestedSummary.confidenceState).toBe("contested");

    // Resolve dispute as overturned -> no longer in contested or attested totals
    registry.resolveDispute(
      "att-2",
      "overturned",
      "arbitration-panel",
      "Imagery confirmed plot B was not planted",
    );
    const afterOverturn = registry.getObservationReport("obs-2");
    expect(afterOverturn.provenance).toBe("overturned");
    expect(afterOverturn.confidenceState).toBe("low");
    expect(afterOverturn.latestValidAttestedValue).toBeNull();
  });

  it("rejects self-attestation, missing evidence, duplicate observation overwrites, and invalid dispute transitions", () => {
    const registry = new ImpactAttestationRegistry();

    registry.recordObservation({
      observationId: "obs-sec",
      campaignId: "camp-2",
      creatorId: "creator-x",
      metricType: "carbon_sequestered",
      reportedValue: 42,
      unit: "tCO2e",
      observedAt: "2026-06-01T00:00:00.000Z",
    });

    // Cannot overwrite existing observation
    expect(() =>
      registry.recordObservation({
        observationId: "obs-sec",
        campaignId: "camp-2",
        creatorId: "creator-x",
        metricType: "carbon_sequestered",
        reportedValue: 99,
        unit: "tCO2e",
        observedAt: "2026-06-02T00:00:00.000Z",
      }),
    ).toThrowError(ImpactAttestationError);

    // Creator cannot self-attest
    expect(() =>
      registry.submitAttestation({
        attestationId: "att-self",
        observationId: "obs-sec",
        verifierId: "creator-x",
        verifierOrganization: "Self",
        methodologyVersion: "1.0.0",
        attestedValue: 42,
        evidenceRefs: [{ evidenceId: "ev-1", uri: "https://example.org/e1" }],
      }),
    ).toThrowError(/cannot independently attest/i);

    // Missing evidence refs rejected
    expect(() =>
      registry.submitAttestation({
        attestationId: "att-no-ev",
        observationId: "obs-sec",
        verifierId: "verifier-9",
        verifierOrganization: "AuditOrg",
        methodologyVersion: "1.0.0",
        attestedValue: 40,
        evidenceRefs: [],
      }),
    ).toThrowError(/evidence reference is required/i);

    // Cannot resolve a non-disputed attestation
    registry.submitAttestation({
      attestationId: "att-valid",
      observationId: "obs-sec",
      verifierId: "verifier-9",
      verifierOrganization: "AuditOrg",
      methodologyVersion: "1.0.0",
      attestedValue: 40,
      evidenceRefs: [{ evidenceId: "ev-1", uri: "https://example.org/e1" }],
    });
    expect(() =>
      registry.resolveDispute("att-valid", "upheld", "arb-1", "No dispute"),
    ).toThrowError(/not currently disputed/i);
  });
});
