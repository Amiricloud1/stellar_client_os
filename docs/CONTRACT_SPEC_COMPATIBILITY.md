# Contract Spec Compatibility (SDK)

This repo enforces a compatibility gate between generated SDK contract bindings and a reviewed baseline so breaking Soroban contract interface drift is caught before an SDK release is published.

## Scope

- **Baseline:** `packages/sdk/contract-spec-baselines/baseline.json` (versioned, committed)
- **Source of truth:** `packages/sdk/src/generated/*/src/index.ts` (generated bindings)
- **Checker:** `packages/sdk/scripts/check-contract-spec-compat.js`
- **CI gate:** `pnpm validate:affected --area sdk` runs `check:spec-compat` for the SDK package

## What is checked

The checker extracts a deterministic spec snapshot per generated contract:

- contract method names, argument shapes/types, and return types
- contract error codes/messages (`Errors` map)
- exported contract types/interfaces and their fields
- embedded Soroban `ContractSpec` XDR entries

It compares the current snapshot to the baseline and reports each diff as:

- **Additive (non-breaking):** new methods, new optional args, new error codes, new exported types/fields, new spec entries.
- **Breaking:** removed/renamed methods, removed/changed args, arg type/requiredness changes, return type changes, removed/changed error codes or meanings, removed/changed type fields, removed spec entries, removed contract binding.

## Commands

```bash
# CI/local check (fails on breaking drift)
pnpm --filter @fundable/sdk check:spec-compat

# Refresh baseline after an intentional, reviewed interface change
pnpm --filter @fundable/sdk check:spec-compat:write-baseline
```

## Release guidance

- **No drift:** no action.
- **Additive-only drift:** review the diff, refresh the baseline in the same PR, and bump `@fundable/sdk` minor version (or patch if your release policy says so) with a changeset/release note.
- **Breaking drift:** do not merge silently. Review and approve the contract/API change, refresh the baseline in the same PR, bump `@fundable/sdk` **major** version, and document migration notes. CI will fail until the baseline is intentionally updated.

## Updating the baseline

Only update the baseline when the generated bindings change intentionally:

1. Regenerate bindings (`pnpm --filter @fundable/sdk generate` / `generate:wasm`).
2. Run `pnpm --filter @fundable/sdk check:spec-compat` and review the diff.
3. If the change is approved, run `pnpm --filter @fundable/sdk check:spec-compat:write-baseline`.
4. Commit the baseline and the binding changes together with the appropriate version bump.

Do **not** update the baseline to hide accidental breaking drift.
