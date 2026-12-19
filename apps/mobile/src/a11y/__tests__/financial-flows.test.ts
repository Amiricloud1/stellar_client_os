import { describe, expect, it } from "vitest";
import type { AnnouncementState } from "../accessibility";
import {
  auditCriticalFlowAnnouncements,
  auditFinancialFlowContrast,
  auditFinancialFlowFontScaling,
  auditFocusOrder,
  auditReducedMotionUpdates,
  criticalFlowAnnouncement,
  CRITICAL_FLOW_LABELS,
  CRITICAL_FINANCIAL_FLOW_ORDER,
  CRITICAL_FLOW_RECOVERY_ORDER,
  CRITICAL_FLOW_SCREEN_UPDATES,
  criticalFlowElements,
  donationAmountLabel,
  FINANCIAL_FLOW_DYNAMIC_TYPE_SCALE,
  FINANCIAL_FLOW_FONT_SCALES,
  resolveScreenUpdate,
  scaledFont,
} from "../accessibility";

describe("critical financial flow accessibility", () => {
  it("audits the successful flow order and stable labels", () => {
    const elements = criticalFlowElements("5");

    expect(elements.map((element) => element.id)).toEqual([
      ...CRITICAL_FINANCIAL_FLOW_ORDER,
    ]);
    expect(auditFocusOrder(elements, CRITICAL_FINANCIAL_FLOW_ORDER)).toEqual({
      ok: true,
      problems: [],
    });
    expect(elements[0].label).toBe(CRITICAL_FLOW_LABELS.walletConnect);
    expect(elements[1].label).toBe("Donation amount, 5 XLM");
    expect(elements[2].label).toBe(CRITICAL_FLOW_LABELS.reviewDonation);
    expect(elements[3].label).toBe(CRITICAL_FLOW_LABELS.confirmDonation);
    expect(donationAmountLabel("2.5", "USDC")).toBe(
      "Donation amount, 2.5 USDC"
    );
  });

  it("announces insufficient funds and fixes the recovery focus order", () => {
    const alert: AnnouncementState = {
      source: "alert",
      text: CRITICAL_FLOW_LABELS.insufficientFunds,
    };
    const elements = criticalFlowElements("5", alert, true);

    expect(criticalFlowAnnouncement(alert)).toBe(
      "Insufficient funds. Donation not submitted."
    );
    expect(auditCriticalFlowAnnouncements([alert])).toEqual({
      ok: true,
      problems: [],
    });
    expect(elements.map((element) => element.id)).toEqual([
      ...CRITICAL_FLOW_RECOVERY_ORDER,
    ]);
    expect(auditFocusOrder(elements, CRITICAL_FLOW_RECOVERY_ORDER)).toEqual({
      ok: true,
      problems: [],
    });
    expect(elements[1].label).toBe(CRITICAL_FLOW_LABELS.insufficientFunds);
    expect(
      criticalFlowAnnouncement({
        source: "status",
        text: " Done ",
        hidden: true,
      })
    ).toBe("");
  });

  it("flags a missing label in the critical flow", () => {
    const elements = criticalFlowElements("5").map((element, index) =>
      index === 1 ? { ...element, label: "" } : element
    );

    expect(auditFocusOrder(elements, CRITICAL_FINANCIAL_FLOW_ORDER)).toEqual({
      ok: false,
      problems: ['interactive element "donation-amount" has no label'],
    });
  });

  it("flags insufficient contrast with deterministic design tokens", () => {
    expect(auditFinancialFlowContrast()).toEqual([]);
    const failures = auditFinancialFlowContrast([
      {
        where: "low contrast",
        foreground: "#cccccc",
        background: "#ffffff",
      },
    ]);

    expect(failures).toHaveLength(1);
    expect(failures[0].where).toBe("low contrast");
    expect(failures[0].ratio).toBeLessThan(4.5);
  });

  it("scales critical text at 200% Dynamic Type", () => {
    expect(FINANCIAL_FLOW_DYNAMIC_TYPE_SCALE).toBe(2);
    expect(auditFinancialFlowFontScaling()).toEqual([]);
    FINANCIAL_FLOW_FONT_SCALES.forEach((style) => {
      expect(
        scaledFont(style.baseSize, FINANCIAL_FLOW_DYNAMIC_TYPE_SCALE)
      ).toBe(style.baseSize * 2);
    });
  });

  it("keeps screen updates instant and announced with reduced motion", () => {
    expect(auditReducedMotionUpdates()).toEqual({ ok: true, problems: [] });

    CRITICAL_FLOW_SCREEN_UPDATES.forEach((update) => {
      expect(resolveScreenUpdate(update, true).motion).toBe("instant");
      expect(
        criticalFlowAnnouncement(resolveScreenUpdate(update, true).announcement)
          .length
      ).toBeGreaterThan(0);
    });

    const silent = [
      {
        id: "donation-failed",
        motion: "instant" as const,
        announcement: { source: "alert" as const, text: "" },
      },
    ];
    expect(auditReducedMotionUpdates(silent)).toEqual({
      ok: false,
      problems: ['screen update "donation-failed" has no announcement'],
    });
  });
});
