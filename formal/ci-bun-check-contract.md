# CI bun check typecheck switch contract

- [criterion:CI-TYPECHECK-CONFIG] All 21 workspace typecheck scripts run `bun check --no-script` with explicit `"types": ["bun"]` in `tsconfig.json`.
- [criterion:CI-TYPECHECK-PARITY] `bun check --no-script` catches strict TypeScript defects with diagnostic parity against `tsc --noEmit`.
