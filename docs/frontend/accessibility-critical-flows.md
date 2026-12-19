# Accessibility Critical Flows

Issue: #375

## Mobile

The mobile audits in `apps/mobile/src/a11y/accessibility.ts` are pure TypeScript functions. They do not render React Native views, inspect the DOM, or depend on a native toolchain, so they can run in CI.

### Fixed critical flow order

Successful donation focus order:

1. `wallet-connect`
2. `donation-amount`
3. `review-donation`
4. `confirm-donation`
5. `donation-status`

Insufficient-funds recovery focus order:

1. `donation-amount`
2. `insufficient-funds-alert`
3. `change-donation-amount`
4. `retry-donation`
5. `donation-status`

Labels come from `CRITICAL_FLOW_LABELS`, with amount and asset added by `donationAmountLabel`. `auditFocusOrder` fails on a missing interactive label or any deviation from these sequences. Announcements are derived from `live-region`, `status`, or `alert` state via `criticalFlowAnnouncement`; failure recovery uses an alert announcement.

### Contrast and Dynamic Type

`FINANCIAL_FLOW_DESIGN_TOKENS` hardcodes the foreground/background values audited by `auditFinancialFlowContrast` at WCAG AA thresholds (4.5:1 normal text, 3:1 large text). Tokens are values only; no rendering is involved.

`FINANCIAL_FLOW_DYNAMIC_TYPE_SCALE` is `2`: every critical-flow text style must scale to 200% without hitting the font-size clamp. `auditFinancialFlowFontScaling` verifies that requirement using the fixed `FINANCIAL_FLOW_FONT_SCALES` list.

### Reduced motion

`resolveScreenUpdate` maps animated critical screen updates to `instant` when Reduce Motion is enabled. `auditReducedMotionUpdates` verifies that all resolved updates are instant and still carry an announcement, so visual motion is never required to understand a state change.

Run the deterministic audit tests with:

```bash
node --experimental-strip-types --test apps/mobile/src/a11y/__tests__/financial-flows.test.ts
```
