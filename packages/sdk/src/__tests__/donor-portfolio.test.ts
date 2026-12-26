import { describe, expect, it } from "vitest";
import {
  DONOR_PORTFOLIO_SCHEMA_VERSION,
  buildDonorPortfolioReport,
  type BuildPortfolioReportInput,
} from "../donor-portfolio.js";

describe("buildDonorPortfolioReport (#369)", () => {
  it("separates confirmed principal, historical estimates, current valuations, and ecological outcomes across multiple decimals", () => {
    const input: BuildPortfolioReportInput = {
      donorId: "donor-001",
      quoteCurrency: "USD",
      reportTimestamp: "2026-01-15T12:00:00.000Z",
      maxPriceStalenessSeconds: 3600,
      donations: [
        {
          donationId: "don-1",
          campaignId: "camp-1",
          assetCode: "XLM",
          decimals: 7,
          amountAtomic: "1000000000", // 100.0000000 XLM
          confirmedAt: "2026-01-01T10:00:00.000Z",
          txHash: "txhash-1",
          historicalEstimate: {
            quoteCurrency: "USD",
            unitPrice: "0.10",
            priceSource: "coingecko-historical",
            valuationTimestamp: "2026-01-01T10:00:00.000Z",
          },
        },
        {
          donationId: "don-2",
          campaignId: "camp-1",
          assetCode: "USDC",
          decimals: 6,
          amountAtomic: "50500000", // 50.500000 USDC
          confirmedAt: "2026-01-05T10:00:00.000Z",
          txHash: "txhash-2",
        },
        {
          donationId: "don-3",
          campaignId: "camp-2",
          assetCode: "WETH",
          decimals: 18,
          amountAtomic: "500000000000000000", // 0.5 WETH
          confirmedAt: "2026-01-10T10:00:00.000Z",
          txHash: "txhash-3",
        },
      ],
      priceFeeds: [
        {
          assetCode: "XLM",
          quoteCurrency: "USD",
          unitPrice: "0.15",
          priceSource: "stellar-dex-oracle",
          valuationTimestamp: "2026-01-15T11:30:00.000Z", // 1800s old -> fresh
        },
        {
          assetCode: "USDC",
          quoteCurrency: "USD",
          unitPrice: "1.00",
          priceSource: "circle-nav",
          valuationTimestamp: "2026-01-15T09:00:00.000Z", // 10800s old -> stale
        },
        // WETH price feed intentionally missing
      ],
      ecologicalOutcomes: [
        {
          recordId: "eco-1",
          campaignId: "camp-1",
          metricType: "carbon_sequestered",
          value: 12.5,
          unit: "tCO2e",
          methodologyVersion: "2.0.0",
          verificationState: "verified",
          measurementDate: "2026-01-12T00:00:00.000Z",
        },
      ],
    };

    const report = buildDonorPortfolioReport(input);

    expect(report.schemaVersion).toBe(DONOR_PORTFOLIO_SCHEMA_VERSION);
    expect(report.confirmedDonations).toHaveLength(3);
    expect(report.confirmedDonations[0].label).toBe("confirmed_principal");
    expect(report.confirmedDonations[0].principalFormatted).toBe("100.0000000");

    // Historical estimates labeled separately
    expect(report.historicalEstimates).toHaveLength(1);
    expect(report.historicalEstimates[0].label).toBe("historical_estimate");
    expect(report.historicalEstimates[0].isEstimate).toBe(true);
    expect(report.historicalEstimates[0].estimatedValueFormatted).toBe(
      "10.000000",
    );

    // Current valuations: fresh, stale, missing
    const xlmVal = report.currentValuations.find((v) => v.assetCode === "XLM")!;
    expect(xlmVal.status).toBe("fresh");
    expect(xlmVal.currentValueFormatted).toBe("15.000000");
    expect(xlmVal.priceSource).toBe("stellar-dex-oracle");
    expect(xlmVal.valuationTimestamp).toBe("2026-01-15T11:30:00.000Z");

    const usdcVal = report.currentValuations.find(
      (v) => v.assetCode === "USDC",
    )!;
    expect(usdcVal.status).toBe("stale");
    expect(usdcVal.currentValueFormatted).toBe("50.500000");

    const wethVal = report.currentValuations.find(
      (v) => v.assetCode === "WETH",
    )!;
    expect(wethVal.status).toBe("missing_price_feed");
    expect(wethVal.currentValueFormatted).toBeNull();

    expect(report.valuationWarnings.length).toBe(2);
    expect(report.ecologicalOutcomes).toHaveLength(1);
    expect(report.ecologicalOutcomes[0].totalValue).toBe(12.5);
  });

  it("produces byte-identical reproducible reports and digests regardless of input ordering", () => {
    const base: BuildPortfolioReportInput = {
      donorId: "donor-repro",
      quoteCurrency: "USD",
      reportTimestamp: "2026-01-15T12:00:00.000Z",
      donations: [
        {
          donationId: "don-b",
          campaignId: "camp-1",
          assetCode: "XLM",
          decimals: 7,
          amountAtomic: "200000000",
          confirmedAt: "2026-01-02T00:00:00.000Z",
          txHash: "tx-b",
        },
        {
          donationId: "don-a",
          campaignId: "camp-1",
          assetCode: "XLM",
          decimals: 7,
          amountAtomic: "100000000",
          confirmedAt: "2026-01-01T00:00:00.000Z",
          txHash: "tx-a",
        },
      ],
      priceFeeds: [
        {
          assetCode: "XLM",
          quoteCurrency: "USD",
          unitPrice: "0.20",
          priceSource: "oracle-1",
          valuationTimestamp: "2026-01-15T11:55:00.000Z",
        },
      ],
    };

    const report1 = buildDonorPortfolioReport(base);
    const report2 = buildDonorPortfolioReport({
      ...base,
      donations: [...base.donations].reverse(),
    });

    expect(report1.canonicalDigest).toBe(report2.canonicalDigest);
    expect(report1).toEqual(report2);
  });
});
