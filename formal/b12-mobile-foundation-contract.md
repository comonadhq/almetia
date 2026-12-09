# B12 mobile Geist tokens, SwiftUI boundary, and Sign in with Apple contract

## Criteria

- [criterion:B12-TOKENS-1] `packages/ui/src/tokens.ts` defines `SEMANTIC_COLOR_ROLES`, and `tooling/ui-tokens.ts` converts opaque and alpha HSL tokens via `hslToHex` and generates `apps/mobile/src/theme/geist-tokens.generated.ts` plus `apps/mobile/ios-extensions/ShareExtension/GeistTokens.generated.swift` with matching SHA-256 source hash.
- [criterion:B12-TOKENS-2] `bun tooling/ui-tokens.ts --check` detects single-byte or hash drift across CSS, React Native TS, and iOS Swift outputs, `with-almetia-share-extension.cjs` registers `GeistTokens.generated.swift`, and `xcrun swiftc -typecheck` passes on `ShareExtension` Swift files.
- [criterion:B12-THEME-1] `MobileThemeProvider` and `useMobileTheme()` resolve system `useColorScheme()` plus persisted `"system" | "light" | "dark"` override, derive Reader `light` and `dark` palettes from generated tokens while retaining `sepia`, and remove hardcoded hex literals from `_layout.tsx`, `login.tsx`, `auth/callback.tsx`, and `(tabs)/_layout.tsx`.
- [criterion:B12-SWIFTUI-1] `tooling/boundaries.ts` rejects any `@expo/ui/swift-ui` or `@expo/ui/swift-ui/*` import outside `.ios.tsx` adapters while allowing `.ios.tsx` adapters.
- [criterion:B12-SWIFTUI-2] `ReaderPreferencesSheet.tsx`, `apps/mobile/src/ui/native/controls.{ios.tsx,tsx}`, and `apps/mobile/widgets/daily-recall.{ios.tsx,tsx}` pass `boundaries:check` and TypeScript typecheck with zero non-`.ios.tsx` SwiftUI imports.
- [criterion:B12-APPLE-1] `apps/mobile/app.json` enables `ios.usesAppleSignIn: true` and `"expo-apple-authentication"`, and `signInWithAppleToken` hashes a 32-byte CSPRNG raw nonce for Apple while passing the raw nonce and `identityToken` to Supabase `signInWithIdToken`.
- [criterion:B12-APPLE-2] Apple sign-in returns `null` cleanly on `ERR_REQUEST_CANCELED`, rejects unavailable devices or missing tokens, renders `AppleSignInButton` on iOS beside Google OAuth in `login.tsx`, and formats signed-in sessions safely when email is omitted.
