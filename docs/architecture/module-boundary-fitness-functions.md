# Architecture Fitness Functions for Module Boundary Violations

This specification defines the allowed dependency graph and import directions across workspace packages (`contracts/*`, `@fundable/sdk`, `@fundable/web`, `@fundable/mobile`) and the CI enforcement contract backed by `docs/architecture/module-boundary-rules.json`.

## 1. Directed Acyclic Layer Hierarchy

Dependencies flow strictly downward from presentation applications into the published SDK surface, and from generated bindings to compiled Soroban contracts:

```text
  @fundable/web (apps/web)      @fundable/mobile (apps/mobile)
               \                        /
                v                      v
              @fundable/sdk (packages/sdk)
                         |
            (WASM ABI / generated bindings)
                         v
               contracts/* (Soroban Rust)
```

## 2. Allowed & Forbidden Import Rules

| Workspace Unit | Allowed Workspace Dependencies | Forbidden Import Directions |
| :--- | :--- | :--- |
| `contracts/*` | Intra-workspace contract crates only | Any TypeScript workspace (`@fundable/sdk`, `@fundable/web`, `@fundable/mobile`) |
| `@fundable/sdk` | None (leaf TypeScript package; depends only on `@stellar/stellar-sdk`) | `@fundable/web`, `@fundable/mobile`, or relative imports outside `packages/sdk/` |
| `@fundable/web` | `@fundable/sdk` (public package entrypoint only) | `@fundable/mobile`, `apps/mobile/*`, or deep internal `packages/sdk/src/*` paths bypassing `exports` |
| `@fundable/mobile` | `@fundable/sdk` (public package entrypoint only) | `@fundable/web`, `apps/web/*`, or deep internal `packages/sdk/src/*` paths bypassing `exports` |

## 3. CI Enforcement Contract

1. **Manifest Graph Check:** Workspace `package.json` dependency sections (`dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`) MUST satisfy `allowedWorkspaceDependencies` in `docs/architecture/module-boundary-rules.json` with zero cycles (aligned with `scripts/validate-affected.mjs`).
2. **Deep-Import Gate:** Source files in `apps/web` and `apps/mobile` MUST consume `@fundable/sdk` via its declared package export map rather than reaching into `packages/sdk/src/*` or `contracts/*/target/*`.
3. **Failure Output:** Any boundary violation fails the PR check with the offending source file, imported specifier, violated rule ID, and remediation guidance.
