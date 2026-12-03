# 0013. M8 P2 channel gates, zero-CASA book adapters, and non-endorsing semantic routing

Status: Accepted
Date: 2026-12-03
Supersedes: none
Amends: 0006 D1, 0008 D2, 0009 D1

## Context

Milestone M8 evaluates the four P2 channels and intelligence blocks (`B28` to `B31`, spec tickets A24 to A27) against strict policy, cost, App Store guideline, and architectural gates before shipping or closing each one with a written reason.
Without these gates, Almetia would incur recurring Meta business verification and messaging fees during a 10-user pilot, risk App Store rejection from misusing `INSendMessageIntent`, pay annual CASA security audit fees for Google Drive OAuth, or violate ADR 0004 and ADR 0008 by silently endorsing Inbox items into Projects or daily learning.

## Decisions

### D1. Close `B28` WhatsApp capture at the policy and cost gate

Almetia closes `B28` (`#30`, spec ticket A24) without shipping WhatsApp Cloud API capture during the pilot.
WhatsApp Cloud API requires Meta Business Verification with legal entity documentation, a dedicated phone number outside personal WhatsApp, a WhatsApp Business Account with payment on file, and per-message billing outside the 24-hour service window (above the 1,000 free monthly service replies cap).
`@almetia_bot` Telegram capture (`B25`, ADR 0012 D3) already ships live in production at zero monthly messaging cost and covers private mobile message forwarding.
Almetia will reopen WhatsApp only if paying post-pilot users justify Meta verification and ongoing messaging spend.

### D2. Close iOS top-row `INSendMessageIntent` suggestions and add safe in-sheet Share Extension quick picks

Almetia closes iOS top-row Share Sheet conversation suggestions (`INSendMessageIntent` and `INInteraction` contact-row donations) with a written App Store guideline reason.
Apple reserves `INSendMessageIntent` share suggestions strictly for people-to-people messaging and communication apps; Almetia is a single-user personal commonplace book with no shared Spaces, so donating synthetic Project contacts creates high App Store Review rejection risk under Guidelines 2.3, 2.5.1, and 4.0.
Instead, `B29` (`#31`, spec ticket A25) improves the existing native Swift Share Extension (`apps/mobile/ios-extensions/ShareExtension/ShareExtensionView.swift`) inside the App Group (`group.com.almetia.shared`) with zero host app launch:

- Store up to `4` recently chosen Project IDs per Space in atomic `recent-projects.json` (`{ version: 1, spaceId, updatedAt, projectIds }`, MRU order) inside `group.com.almetia.shared`. Prune archived or deleted IDs on snapshot sync, ignore corrupt or foreign-Space files safely, and delete `recent-projects.json` in `wipeQueue()`, `clearProjectsSnapshot()`, and `syncProjectsSnapshot(spaceId: null)`.
- Render one-tap recent-Project quick-pick chips alongside the full Project picker for both `.url` and `.passage` shares, keeping `Inbox` as the default when no Project is picked, preserving the 4-argument `ShareExtensionView` initializer signature, and never failing capture save if updating `recent-projects.json` fails.
- Forward optional `projectId` and optional `fallbackToInbox` (no Zod `.default()`, preserving replay hashes) through `PendingPassageCaptureRecord`, `buildSyncOpFromShareItem`, `requiredScopesForSyncPushOp` (`highlights:write` + `projects:write` when `projectId` is set), and `apps/api/src/services/sync.ts` `highlight.standalone.create`. Check `projects` (`deleted_at IS NULL FOR SHARE`) before insert and attach via `attachHighlightToProject` on both fresh and deduplicated creates.

### D3. Decline Google Drive `drive.readonly` OAuth for CASA cost and ship zero-CASA adapters with a shared capability harness

Almetia declines automated Google Play Books cloud sync through the Google Drive API (`drive.readonly`) because Google classifies `drive.readonly` as a Restricted Scope requiring an annual paid CASA security assessment ($499 to $1,800+ per year plus multi-week review).
Instead, `B30` (`#32`, spec ticket A26) ships zero-cost, ToS-clean file and local SQLite adapters backed by a shared fixture capability test harness in `packages/connectors/`:

- **Google Play Books exported Notes** (`google_play_books`): parses user-exported `.html`, `.md`, and `.docx` Play Books Note documents. `.docx` travels as strict base64 UTF-8 text (fitting `MAX_CAPTURE_UPLOAD_BYTES` with `<= 15 MB` raw wire bytes, read via `file.arrayBuffer()` in portal `/import`) and reuses exported bounded ZIP/XML decompression helpers (`<= 20 MB` decompressed total, `<= 5 MB`/entry, `<= 500` entries, path-traversal and OOXML bounds).
- **Pocket and Instapaper** (`pocket`, `instapaper`, deferred from `B16` in `R7 Q1`): parses Pocket HTML (`ril_export.html`) and CSV exports plus Instapaper CSV and HTML exports, dropping non-`http:`/`https:` URLs, avoiding bulk `document.cache_url` fetch storms, and mapping unread saves to `reading_status = 'inbox'` + `brain_status = 'none'`, Instapaper custom non-Archive folders to `'later'` + `'none'`, and archived entries without highlights to `'archived'` + `'reference'` per ADR 0004.
- **Unified 3-door routes**: registers `ingestion.importGooglePlayBooks`, `ingestion.importPocket`, and `ingestion.importInstapaper` under single scope `"documents:write"`, `owner_only`, and `lapsedAccess: "block"`, matching all 6 existing `ingestion.import*` routes and `DoorScopeRequirement`.
- **Desktop local SQLite scanners**: extends `apps/desktop/src/companion/server.ts` with authenticated `POST /apple-books/scan-local` (`BKLibrary` + `AEAnnotation`) and `POST /kobo/scan-usb` (`KoboReader.sqlite`), opening databases strictly read-only across Bun (`bun:sqlite` `readonly: true`) and Electron Node (`node:sqlite` `readOnly: true`, zero `WAL` pragma), hashing `.sqlite` plus optional `-wal` sidecar, updating `lastSha256` only after upstream `2xx`, and returning clean `missing` / `403` / `500` responses on missing files or macOS `EACCES`/`EPERM`.
- **Unified capability test harness**: tests all 8 shipped book and highlight adapters (`readwise`, `kindle_clippings`, `kindle_cloud`, `apple_books`, `kobo`, `google_play_books`, `pocket`, `instapaper`) for deterministic hashing, idempotency, malformed-input safety, and ADR 0004 invariants.

### D4. Compute semantic Project routing on demand with cited Project sources and zero auto-endorsement

`B31` (`#33`, spec ticket A27) computes Project routing suggestions on demand from existing `public.chunks` (`vector(1536)` HNSW cosine similarity plus Postgres FTS `tsvector`) and `public.project_items` without background suggestion queues or stale precomputed rows:

- Score any visible active Document or Highlight (including 0-chunk cold-start Inbox Documents using `title`, `author`, and Highlights, degrading cleanly to FTS-only with a minimum score floor when embeddings are unavailable) against active, non-deleted Projects in the same Space using existing chunks of each Project's explicit members plus the Project's `name` and `description_markdown`.
- Exclude archived Projects, discarded Documents (returning `{ suggestions: [] }` and rejecting dismiss with `400`), Projects the subject already belongs to (explicitly or via parent Document), and `(space_id, subject, project_id)` pairs dismissed in `public.project_routing_dismissals`.
- Require at least one concrete cited source on every returned suggestion using a discriminated union of hydrated `Citation` (`document`, `highlight`, `note` via `resolveVisibleCitations` with unhydrated null-title stubs dropped) plus `project_description` (`projectId`, `projectName`, `snippet`).
- Enforce strict non-endorsement: viewing or dismissing a suggestion mutates zero `project_items`, zero `documents.reading_status`, zero `documents.brain_status`, and zero `learning_enrolments` or `recall_cards`; confirming a suggestion explicitly calls `projects.addItems` and leaves `reading_status`, `brain_status`, and learning untouched.
- Expose `projects.suggestForItem` (`GET`), `projects.suggestInboxItems` (`GET`, supporting optional `projectId` or `documentIds`/`limit`), and `projects.dismissSuggestion` (`POST`, idempotent `ON CONFLICT DO NOTHING`) across `/trpc`, `/v1`, and `/mcp` using flat `z.strictObject(...).refine(...)` schemas for REST `GET` and MCP compatibility.
- Strictly isolate `almetia_agent`: `project_routing_dismissals` grants `authenticated` `SELECT, INSERT, DELETE` (with `AS RESTRICTIVE` entitled write policies) and `almetia_agent` `SELECT` only where BOTH `project_id in private.granted_project_ids('projects:read')` AND the subject is in `private.grant_document_ids('documents:read')` or `private.grant_highlight_ids('highlights:read')`; deleted or invisible subjects return `404 NOT_FOUND` with zero existence oracle; `project_routing_dismissals` is excluded from `ExportManifestV1` and cascades on `public.spaces` delete.

## Domain and effects

Terms. Space, Source, Document, Highlight, Standalone Highlight, Project, Project Membership, Capture Event, Triage State, Brain State, Sync Cursor

Blocks B29 to B31 own the Share Extension quick-pick and passage routing laws, adapter capability laws, and non-endorsing semantic routing laws.

## Consequences

- `B28` (`#30`) closes with a written ADR reason; zero WhatsApp webhook routes or `private.whatsapp_*` tables are added during the pilot.
- `sources_kind_check`, `SourceKindSchema`, `capture_events_provider_check`, `CAPTURE_PROVIDERS`, `capture_uploads_provider_check`, `CAPTURE_UPLOAD_PROVIDERS`, and `executeCaptureReplay` widen cleanly for `google_play_books`, `pocket`, and `instapaper`.
- `public.project_routing_dismissals` adds one new tenant-scoped table (`24` `public` FORCE RLS tables, `29` `space_id` tables, `33` Space E rows in `spaces.test.sql`) with composite `(space_id, id)` FKs, Space cascade, `AS RESTRICTIVE` entitled write policies, and `almetia_agent` subject-plus-project read-only isolation.
- `bun run test:e2e:pilot-m8` proves all shipped M8 capabilities and gates end-to-end.

## Alternatives considered

- Shipping a disabled WhatsApp Cloud API webhook scaffold before pilot demand. Rejected because Meta verification, WABA billing, and unexercised webhook code add maintenance drag when `@almetia_bot` Telegram already covers mobile message forwarding.
- Donating `INSendMessageIntent` Project contacts into the iOS Share Sheet top row. Rejected because Apple restricts that API to people-to-people messaging apps and misusing it risks App Store rejection.
- Integrating Google Drive `drive.readonly` OAuth for automated Google Play Books sync. Rejected because annual CASA security assessment fees ($499 to $1,800+/year) fail the pilot cost gate.
- Precomputing persisted `project_routing_suggestions` in Trigger.dev on every capture. Rejected because background queues create stale suggestions whenever Projects or Highlights change.
