# B14 Share Extension, image Document, Android share deduplication, and EAS contract

## Criteria

- [criterion:B14-IMAGE-1] Postgres `documents.kind` permits `'image'`, `schema:drift` passes, Web Library filters `Image`, and 3-door `captures.image` records a Capture Event first before creating one image Document plus Snapshot linked to ready tenant Document Media.
- [criterion:B14-XCODE-1] `with-almetia-share-extension.cjs` binds ShareExtension `DevelopmentTeam` to `target.uuid` with zero `TargetAttributes["undefined"]` keys, stays idempotent on repeat runs, and passes `eas.json` plus `expo config --json` validation.
- [criterion:B14-CLASSIFY-1] TypeScript `share-classify.ts` and Swift `ShareTextClassifier.swift` pass every shared fixture in `classify-shared-text-fixtures.json` identically, preserving passages that mention inline URLs.
- [criterion:B14-SHARE-1] `AppGroupShareItemSchema` (`version: 1`) accepts `kind: "image"`, `ShareViewController.swift` converts HEIC via `ImageIO` under the memory cap, `drainAppGroupShareQueue` keeps staged images offline, `drainPendingImageShares` uploads online before ack deletion, and wipe purges `pending-media/`.
- [criterion:B14-ANDROID-1] `app.json` declares zero duplicate manual Android `ACTION_SEND` filters, `_layout.tsx` routes Android intents once per fingerprint, `share-intent-guard.ts` plus `app/share.tsx` prevent double-tap duplicate captures and preserve retries, and `AlmetiaReaderTextView.swift` fixes empty-text progress and portrait scaling.
