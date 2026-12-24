# SEP-41 Asset Registry & Token Conformance Policy

This document records the approved SEP-41 token classes, capabilities, required exceptions, and conformance enforcement rules implemented in `packages/sdk/src/sep41-conformance.ts` and `docs/schemas/sep41-conformance-report-v1.schema.json`.

## Approved Token Classes

| Token Class | Allowed Decimals | Fee-on-Transfer | Rebasing | Strict Auth | Required Exceptions |
| --- | --- | --- | --- | --- | --- |
| `SAC_NATIVE` | `7` | Prohibited | Prohibited | Required | Native XLM SAC always uses 7 decimals; `burn` is not supported on native XLM. |
| `SAC_ISSUED` | `7` | Prohibited | Prohibited | Required | Classic Stellar issued assets wrapped via SAC use 7 decimals; issuer clawback/freeze flags must be audited before onboarding. |
| `CUSTOM_SEP41` | `0..18` | Prohibited | Prohibited | Required | Must pass full conformance suite with immutable decimals, exact balance conservation, and no hidden transfer fees. |

## Conformance Suite Categories

Every token must pass `runSep41ConformanceSuite()` before entering financial flows:

1. **Decimals & Metadata**: Integer decimals within class bounds, immutable across calls, non-empty `name()` and `symbol()`.
2. **Authorization**: `transfer()`, `approve()`, and `transferFrom()` must reject unauthorized callers.
3. **Transfer Semantics**: Exact balance conservation (`senderDelta == recipientDelta == amount`), self-transfer conservation, and exact allowance decrement on `transferFrom()`.
4. **Failure Behavior**: Negative amounts rejected, insufficient balance fails atomically without partial state mutation, and expired allowances are rejected.
