# B04 Geist UI contract

This contract defines the acceptance criteria for the Geist UI kit of B04.

## Acceptance criteria

- [criterion:B04-TOKENS] `packages/ui/src/styles/tokens.css` matches the writer output of `packages/ui/src/tokens.ts`. Web styles and components outside `tokens.ts` hold zero hex colors.
- [criterion:B04-IDEMPOTENT] Two runs of `writeTokenCss` on the same token table write identical bytes.
- [criterion:B04-CONTROLS] `apps/app`, `apps/web`, and `apps/extension` hold zero raw controls for forms or dialogs. The fixture holds two raw controls.
- [criterion:B04-SMOKE] A seeded user visits each portal route in light and dark mode with zero serious axe issues. Each route has zero horizontal overflow at 375 px.
