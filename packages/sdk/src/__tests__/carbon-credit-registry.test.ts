import { describe, expect, it } from "vitest";
import {
  CarbonCreditRegistry,
  CarbonCreditRegistryError,
  CARBON_CREDIT_SCHEMA_VERSION,
} from "../carbon-credit-registry.js";

describe("CarbonCreditRegistry (#349)", () => {
  it("supports partial issuance, retirement, and prevents duplicate source-outcome issuance", () => {
    const registry = new CarbonCreditRegistry(
      () => new Date("2026-07-01T00:00:00.000Z"),
    );

    registry.registerVerifiedOutcome({
      outcomeId: "out-1",
      campaignId: "camp-1",
      verifiedTonnesCO2e: 100,
      verifiedAt: "2026-06-20T00:00:00.000Z",
      verifierId: "verra-auditor-1",
      verificationEvidenceRef: "ipfs://audit-report-1",
      verificationStatus: "verified",
    });

    // Partial issuance 1 (60 of 100 tCO2e)
    const issuance1 = registry.issueCredits({
      issuanceId: "iss-1",
      serialId: "VCS-2026-KE-0001-0060",
      idempotencyKey: "req-1",
      sourceOutcomeId: "out-1",
      registryName: "Verra VCS",
      registryReference: "VCS-PROJ-1234",
      registryEvidenceUri: "https://registry.example/vcs/1234",
      issuedTonnesCO2e: 60,
    });

    expect(issuance1.schemaVersion).toBe(CARBON_CREDIT_SCHEMA_VERSION);
    expect(issuance1.automaticCertification).toBe(false);
    expect(issuance1.status).toBe("active");

    // Duplicate idempotency key for same outcome rejected
    expect(() =>
      registry.issueCredits({
        issuanceId: "iss-dup",
        serialId: "VCS-2026-KE-0061-0100",
        idempotencyKey: "req-1",
        sourceOutcomeId: "out-1",
        registryName: "Verra VCS",
        registryReference: "VCS-PROJ-1234",
        registryEvidenceUri: "https://registry.example/vcs/1234",
        issuedTonnesCO2e: 40,
      }),
    ).toThrow(CarbonCreditRegistryError);

    // Partial issuance 2 (remaining 40 tCO2e)
    const issuance2 = registry.issueCredits({
      issuanceId: "iss-2",
      serialId: "VCS-2026-KE-0061-0100",
      idempotencyKey: "req-2",
      sourceOutcomeId: "out-1",
      registryName: "Verra VCS",
      registryReference: "VCS-PROJ-1234",
      registryEvidenceUri: "https://registry.example/vcs/1234",
      issuedTonnesCO2e: 40,
    });
    expect(issuance2.issuedTonnesCO2e).toBe(40);

    // Further issuance against fully issued outcome rejected as duplicate issuance
    expect(() =>
      registry.issueCredits({
        issuanceId: "iss-3",
        serialId: "VCS-2026-KE-0101-0110",
        idempotencyKey: "req-3",
        sourceOutcomeId: "out-1",
        registryName: "Verra VCS",
        registryReference: "VCS-PROJ-1234",
        registryEvidenceUri: "https://registry.example/vcs/1234",
        issuedTonnesCO2e: 10,
      }),
    ).toThrow(CarbonCreditRegistryError);

    // Partial and full retirement
    const partialRetire = registry.retireCredits({
      issuanceId: "iss-1",
      retirementId: "ret-1",
      retiredTonnesCO2e: 25,
      beneficiaryId: "corp-a",
      reason: "2026 Q2 emissions offset",
    });
    expect(partialRetire.status).toBe("partially_retired");
    expect(partialRetire.remainingTonnesCO2e).toBe(35);

    const fullRetire = registry.retireCredits({
      issuanceId: "iss-1",
      retirementId: "ret-2",
      retiredTonnesCO2e: 35,
      beneficiaryId: "corp-b",
      reason: "2026 Q3 emissions offset",
    });
    expect(fullRetire.status).toBe("retired");
    expect(fullRetire.remainingTonnesCO2e).toBe(0);

    // Retiring already retired issuance fails
    expect(() =>
      registry.retireCredits({
        issuanceId: "iss-1",
        retirementId: "ret-3",
        retiredTonnesCO2e: 1,
        beneficiaryId: "corp-c",
        reason: "Over-retire",
      }),
    ).toThrow(CarbonCreditRegistryError);
  });

  it("flags affected issuances when a verified outcome is corrected downward or revoked", () => {
    const registry = new CarbonCreditRegistry(
      () => new Date("2026-07-01T00:00:00.000Z"),
    );

    registry.registerVerifiedOutcome({
      outcomeId: "out-2",
      campaignId: "camp-2",
      verifiedTonnesCO2e: 50,
      verifiedAt: "2026-06-20T00:00:00.000Z",
      verifierId: "gold-standard-1",
      verificationEvidenceRef: "ipfs://audit-report-2",
      verificationStatus: "verified",
    });

    registry.issueCredits({
      issuanceId: "iss-200",
      serialId: "GS-2026-0001",
      idempotencyKey: "req-200",
      sourceOutcomeId: "out-2",
      registryName: "Gold Standard",
      registryReference: "GS-999",
      registryEvidenceUri: "https://registry.example/gs/999",
      issuedTonnesCO2e: 50,
    });

    const result = registry.recordOutcomeCorrection("out-2", {
      revisedVerifiedTonnesCO2e: 30,
      reason: "Post-audit wildfire reduced surviving biomass",
    });

    expect(result.outcome.verificationStatus).toBe("corrected");
    expect(result.flaggedIssuanceIds).toEqual(["iss-200"]);
    expect(registry.getIssuance("iss-200").status).toBe("flagged_for_review");

    // Corrected outcome is no longer eligible for new issuance
    const eligibility = registry.checkIssuanceEligibility("out-2", 5);
    expect(eligibility.eligible).toBe(false);
  });
});
