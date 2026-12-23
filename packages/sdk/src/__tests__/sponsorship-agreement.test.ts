import { describe, expect, it } from "vitest";
import {
  SponsorshipAgreementRegistry,
  SponsorshipAgreementError,
  SPONSORSHIP_AGREEMENT_SCHEMA_VERSION,
} from "../sponsorship-agreement.js";

describe("SponsorshipAgreementRegistry (#336)", () => {
  it("creates a signed agreement and distinguishes pledged, funded, and settled totals", () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const registry = new SponsorshipAgreementRegistry(() => now);

    const created = registry.createAgreement({
      agreementId: "agr-1",
      campaignId: "camp-1",
      sponsorAddress: "GSPONSOR1",
      pledgedAmount: 1000n,
      asset: { code: "USDC", issuer: "GISSUER" },
      matchingTerms: { type: "ratio", ratioBps: 10_000, capAmount: 1000n },
      expiresAt: "2026-02-01T00:00:00.000Z",
      signature: "sig-v1",
    });

    expect(created.schemaVersion).toBe(SPONSORSHIP_AGREEMENT_SCHEMA_VERSION);
    expect(created.version).toBe(1);
    expect(created.status).toBe("active");

    registry.recordFunding("agr-1", 600n);
    registry.recordSettlement("agr-1", {
      txHash: "tx-abc",
      ledgerSequence: 12345,
      settledAmount: 400n,
      settledAt: "2026-01-10T00:00:00.000Z",
      verifiedBy: "GAUDITOR",
    });

    const totals = registry.getCampaignFundingTotals("camp-1");
    expect(totals.pledged).toBe(1000n);
    expect(totals.funded).toBe(600n);
    expect(totals.settled).toBe(400n);
    expect(totals.activeAgreementCount).toBe(1);
  });

  it("records versioned amendments and enforces sponsor authorization", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const registry = new SponsorshipAgreementRegistry(() => now);

    registry.createAgreement({
      agreementId: "agr-2",
      campaignId: "camp-1",
      sponsorAddress: "GSPONSOR1",
      pledgedAmount: 500n,
      asset: { code: "XLM" },
      matchingTerms: { type: "fixed" },
      expiresAt: "2026-03-01T00:00:00.000Z",
      signature: "sig-v1",
    });

    expect(() =>
      registry.amendAgreement({
        agreementId: "agr-2",
        newPledgedAmount: 800n,
        reason: "Increase match",
        amendedBy: "GATTACKER",
        signature: "bad-sig",
      }),
    ).toThrow(SponsorshipAgreementError);

    const amended = registry.amendAgreement({
      agreementId: "agr-2",
      newPledgedAmount: 800n,
      newExpiresAt: "2026-04-01T00:00:00.000Z",
      reason: "Expanded sponsor commitment",
      amendedBy: "GSPONSOR1",
      signature: "sig-v2",
    });

    expect(amended.version).toBe(2);
    expect(amended.pledgedAmount).toBe(800n);
    expect(amended.amendmentHistory).toHaveLength(1);
    expect(amended.amendmentHistory[0]?.previousAmount).toBe(500n);
    expect(amended.amendmentHistory[0]?.newAmount).toBe(800n);
  });

  it("handles expiry and cancellation boundaries deterministically", () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const registry = new SponsorshipAgreementRegistry(() => now);

    registry.createAgreement({
      agreementId: "agr-exp",
      campaignId: "camp-2",
      sponsorAddress: "GSPONSOR1",
      pledgedAmount: 300n,
      asset: { code: "USDC" },
      matchingTerms: { type: "fixed" },
      expiresAt: "2026-01-15T00:00:00.000Z",
      signature: "sig-1",
    });

    registry.createAgreement({
      agreementId: "agr-can",
      campaignId: "camp-2",
      sponsorAddress: "GSPONSOR2",
      pledgedAmount: 400n,
      asset: { code: "USDC" },
      matchingTerms: { type: "fixed" },
      expiresAt: "2026-02-15T00:00:00.000Z",
      signature: "sig-2",
    });

    registry.cancelAgreement("agr-can", "GSPONSOR2", "Campaign scope changed");
    now = new Date("2026-01-20T00:00:00.000Z");

    const expired = registry.getAgreement("agr-exp");
    expect(expired.status).toBe("expired");

    expect(() => registry.recordFunding("agr-exp", 100n)).toThrow(
      SponsorshipAgreementError,
    );
    expect(() => registry.recordFunding("agr-can", 100n)).toThrow(
      SponsorshipAgreementError,
    );

    const totals = registry.getCampaignFundingTotals("camp-2");
    expect(totals.pledged).toBe(0n);
    expect(totals.expiredAgreementCount).toBe(1);
    expect(totals.cancelledAgreementCount).toBe(1);
  });
});
