# 0014. Private Document Media, zero-drift images, extension PKCE auth, mobile Geist codegen, and WYSIWYG Markdown

Status: Accepted
Date: 2026-12-06
Supersedes: none
Amends: 0012 D2
Amended by: 0016

## Context

`almetia-pilot` finished Milestones M1 to M8, but live checks across `app.almetia.com`, `apps/extension`, `apps/mobile`, and `packages/domain-ingestion` expose five architectural gaps.
First, no private media store exists (`package.json` excludes `storage-api`, `document_snapshots.storage_key` is unused), so every imported Document strips images to raw alt text in `packages/schemas/src/reader-text.ts:94`.
Second, changing `reader-text.ts` text output would shift stored UTF-16 `HighlightAnchor` offsets across Web and iOS `UITextView`.
Third, `apps/extension` pastes permanent PATs manually because MCP OAuth (`alm_oat_`) binds `almetia_agent` and fails owner-only doors.
Fourth, `apps/mobile` hardcodes pre-Geist hex colors with zero `useColorScheme()` support, imports `@expo/ui/swift-ui` unconditionally across Android paths, and loses passages containing URLs in `ShareViewController.swift`.
Fifth, `apps/app` and `apps/mobile` show raw Markdown across views and default `note-editor.tsx` to a plain `Textarea` (`showPreview = false`), while users expect rendered Markdown and WYSIWYG editing by default.

The design sketch on branch `sketch/almetia-experience` (`3b068b90`) and cross-model arena review settled these five one-way contracts.

## Decisions

### D1. Private Supabase Storage `document-media` stores rehosted Document Media with `space_id` RLS and out-of-cascade purge

Rehosted Document images live in a private Supabase Storage container named `document-media` tracked by `public.document_media` with `FORCE ROW LEVEL SECURITY`, composite `(space_id, id)` foreign keys, and a check constraint enforcing `storage_key = space_id || '/' || id`.
A `storage.objects` policy restricts reads to rows whose first path segment is in `private.space_ids_for_user()`, honoring `ADR 0001`.
All media control doors (`media.createUpload`, `media.finalize`, `media.resolve`) remain JSON-only across tRPC, REST `/v1`, and `/mcp` (`ADR 0005`), returning short-lived signed upload URLs and 600 s signed read URLs (auto-refreshed on `403`).
`media.finalize` verifies magic bytes, byte caps, decoded dimensions, SHA-256 deduplication per Space, and rejects SVG payloads and 1px tracking pixels.
Server-side rehosting runs as an IDs-only Trigger.dev job (`document.rehost_media`, `ADR 0005`) using the existing SSRF-pinned fetch in `packages/domain-ingestion/src/extract.ts`, propagating post-redirect `finalUrl` out of `fetchGuardedHtml` (matching `fetchGuardedBinaryResource`) and supporting on-demand rehosting for older Snapshots.
Because Storage writes can race with `public.spaces` cascade deletes (`ADR 0011`), upload reservation records keys before upload, checks Space liveness at publish, and enqueues deleted keys into a durable out-of-cascade purge table.
Space export (`ExportSnapshotSchema`) includes media manifests and blobs.
To preserve the `140s` `test-db-shard` CI budget (`tooling/ci/budgets.json`), `storage-api` runs on `supabase:start:ui` and a dedicated storage CI job (updating `tooling/ci-supabase.ts` and `tooling/ci-workflow.test.ts` for the storage profile) while fast DB shards stay without `kong`.
This decision amends `ADR 0012` D2 by enabling Supabase Storage for Document Media while keeping inline email attachment text extraction unchanged.

### D2. Reader image anchors live in side-channel `ReaderProjection.media` with zero UTF-16 Highlight offset drift

Snapshot Markdown references rehosted images through opaque `![alt](almetia-media:<uuid>)` URIs.
`projectMarkdownToReaderText` keeps `plainText` and `blocks` byte-identical to the existing projection (never inserting a zero-width block into `blocks`, which join on `\n\n`) and emits ordered side-channel `ReaderProjection.media` entries anchored at UTF-16 offsets.
A CI corpus check (`assertProjectionParity`) proves byte-identical `plainText` and block offsets across stored Snapshots.
Web and iOS both split block rendering through one shared `segmentReaderBlock` helper.
On iOS, where each `NSTextAttachment` inserts `U+FFFC` into `UITextView`, `buildAttachmentOffsetMap` maps native selection ranges back to `plainText` offsets.
Mobile offline eviction (`evictSnapshotsToCap` in `packages/sqlite-sync/src/store.ts`) accounts for Document Media bytes within the 500 MB cap and evicts media files with their Document, displaying alt text at stored aspect ratio when evicted.

### D3. Browser extensions authenticate through portal PKCE handoff to a 180-day scoped revocable PAT and clip through Capture Event doors

Chrome, Edge, and Firefox extensions run from one WebExtension codebase using `identity.launchWebAuthFlow` to open portal `/extension/connect` with S256 PKCE and an exact redirect URI allowlist matching each browser's published extension ID.
Owner approval mints a 120 s hashed one-time code, which `POST /v1/extension/token` consumes atomically to issue a scoped, revocable `alm_pat_` token (`EXTENSION_TOKEN_SCOPES`, 180-day expiry, revocable in Settings, silent re-connect on expiry), reusing existing owner-scoped PAT verification without breaking `owner_only` doors while keeping manual PAT paste as fallback.
`captures.page` (`POST /v1/captures/page`) writes a `capture_events` row first (`ADR 0009`), defaults `page_as_seen` DOM plus media capture ON (with a per-save URL-only toggle), accepts up to 5 MB sanitized DOM HTML plus pre-uploaded `document_media` IDs and remote image URLs, and dispatches an IDs-only Trigger.dev job (`ADR 0005`).

### D4. Mobile Geist tokens generate from `packages/ui/src/tokens.ts`, SwiftUI stays in `.ios` adapters, and image-only Share creates a Document

`packages/ui/src/tokens.ts` defines `SEMANTIC_COLOR_ROLES`, and `tooling/ui-tokens.ts` generates both `geist-tokens.generated.ts` (for React Native) and `GeistTokens.generated.swift` (for iOS Share Extension and widgets) with source-hash drift checks in CI.
Every mobile screen reads colors through `useMobileTheme()` following `useColorScheme()` plus user override, while mobile Reader retains `sepia` as a Reader-only palette.
`tooling/boundaries.ts` restricts `@expo/ui/swift-ui` imports strictly to `.ios.tsx` adapters so Android bundles never import native SwiftUI modules.
`AppGroupShareItemSchema` (`apps/mobile/src/lib/share-queue.ts`) stays at `version: 1`, widens its union with an `image` kind (preserving backward compatibility across mixed producers/consumers) that creates a `Document` (`kind = 'image'`) with one Snapshot holding the rehosted image and optional caption in Inbox and the chosen Project, converts HEIC to JPEG inside `ShareExtension`, and validates `classifySharedText` across TypeScript and Swift with one shared fixture table in CI.

### D5. Markdown renders by default everywhere and editable Markdown uses WYSIWYG by default

Read-only Markdown surfaces on Web render through `@almetia/ui` `<MarkdownContent>` backed by `react-markdown` and `remark-gfm` (AST-to-React with zero `dangerouslySetInnerHTML`, custom `almetia://` `HoverCard` links), while `ReaderSurface` stays on `projectMarkdownToReaderText` with zero-drift inline style spans so Highlight anchors never move.
Editable Markdown surfaces on Web (Evergreen Notes, Review `ReflectCard`, Project descriptions, and Highlight reflection notes) use `@almetia/ui` `<MarkdownEditor>` backed by Tiptap v3 (`@tiptap/react`, `@tiptap/starter-kit`, `@tiptap/markdown`, `@tiptap/extension-table`) in WYSIWYG mode by default, using Geist `@almetia/ui` `Toolbar`/`Toggle`, `@ui-sdk/react` `TriggerMenu` via `TextEditorAdapter` for `@` `almetia://` links, and an optional raw Markdown toggle for verbatim or CRLF edits.
Verbatim Highlight passages and raw CSV, OPML, and transcript import inputs stay plain text.
On Mobile, read-only Markdown renders natively by default through a React Native AST renderer styled with generated Geist tokens (plain text on SwiftUI widgets), and editable Notes, Reflect, and Highlight notes use an offline local WebView Tiptap WYSIWYG editor styled with generated Geist tokens.
This decision supersedes the `Textarea`-only default in `docs/research/b15-note-editor-spike.md`.

## Domain and effects

Terms. Space, Source, Document, Snapshot, Document Media, Highlight, Standalone Highlight, Project, Capture Event, Evergreen Note, Triage State, Brain State, Sync Cursor

None. Blocks B04 and B06 to B14 of `almetia-experience` hold the code and `domain` fences as each session lands.

## Consequences

- `packages/supabase` adds `public.document_media`, durable storage purge records, and `storage.objects` RLS policies verified by pgTAP and a dedicated storage CI job.
- `packages/ui` adds `useHotkeys`, `ShortcutHelpDialog`, `Collapsible`, `Separator`, `MarkdownContent`, and Tiptap v3 `MarkdownEditor`, keeping `apps/app`, `apps/web`, and `apps/extension` free of raw HTML controls (`tooling/ui-controls.test.ts`).
- `apps/mobile` derives light and dark themes from one token file, adds Sign in with Apple alongside Google OAuth, fixes iOS Share Extension Xcode UUID and passage-with-URL loss, and stays crash-free on Android.
- `apps/extension` builds Chrome, Edge, and Firefox WebExtensions from one codebase without needing MCP `almetia_agent` OAuth or unscoped Supabase refresh tokens.
- AST-based WYSIWYG editing normalizes CRLF to LF unless the user switches to the raw Markdown source toggle.

## Alternatives considered

- Cloudflare R2 or PostgreSQL bytea storage for Document Media. Rejected because R2 adds a new vendor account and secrets gate while Postgres bytea inflates database size and backups.
- Same-origin Next.js `/api/media/[id]` byte proxy for Web images. Rejected because it doubles proxy egress and complicates Range and cache handling compared to 600 s signed URLs from JSON-only doors.
- Zero-width `image` block kind inside `ReaderProjection.blocks` or offset migration v2. Rejected because blocks join on `\n\n` and changing offsets breaks stored Highlight anchors across Web and offline SQLite clients.
- MCP OAuth (`alm_oat_`) or Supabase session refresh tokens in `apps/extension`. Rejected because MCP OAuth fails owner-only doors and Supabase refresh tokens lack scope and per-device revocation.
- Runtime TypeScript imports for mobile tokens or `Platform.OS` dynamic SwiftUI guards. Rejected because Swift targets cannot read TypeScript and Metro still bundles static SwiftUI imports for Android.
- Lexical or Milkdown headless for Web WYSIWYG, or keeping raw `Textarea` as default. Rejected because Lexical lacks built-in GFM table round-trip, Milkdown doubles bundle size, and raw `Textarea` fails the default WYSIWYG user experience requirement.
