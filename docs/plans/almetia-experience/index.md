---
plan: almetia-experience
tier: programme
status: active
home: repo
tracker: 128
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: none
reviewed: 2026-12-06
terms: [Space, Source, Document, Snapshot, Document Media, Highlight, Standalone Highlight, Project, Project Membership, Capture Event, Learning Enrolment, Review Event, Recall Card, Evergreen Note, Triage State, Brain State, Sync Cursor]
---

# Almetia delivers a cohesive web, media, extension, and mobile experience

The finished `almetia-pilot` proved core storage, sync, review, and ingestion, but live checks show major product gaps.
Today contradicts Review counts, the sidebar stays fixed, Markdown edits stay raw, and Readers strip every image.
Extensions support Chrome PAT paste only, and mobile uses an old light palette with a broken Share plugin.
Four milestones resolve these seams in order across Web, Media Storage, Extensions, and Mobile.

## Context

- Live `app.almetia.com` shows `0 due` on Today while `/recall` holds 8 entries, repeats `Later` and `Archived`, returns 404 on `/feeds`, and blocks `1` to `4` hotkeys.
- `note-editor.tsx` hides its partial preview by default (`showPreview = false`), and every other Markdown field displays raw text or plain inputs.
- `packages/schemas/src/reader-text.ts:94` strips Markdown images to alt text, `apps/tasks/src/trigger/documents.ts:658-662` keeps URL-slug titles after cache ready, and no media store exists.
- `apps/extension` builds unminified Chrome MV3 only with manual PAT paste and zero Project picker, DOM capture, or image capture.
- `apps/mobile` runs 3 light-only tabs with old hex colors, omits Sign in with Apple, and writes `TargetAttributes[undefined]` in `with-almetia-share-extension.cjs:316-319`.

## Goal

Goal. A daily reader triages, edits WYSIWYG Markdown, reads rehosted images, reviews via hotkeys, clips from browsers, and shares on Geist mobile.
Decision. Is Almetia ready for daily use across web, extensions, and mobile without UX, image, Markdown, or share blockers?
Done when. `bun run test:e2e:experience` passes all 4 milestone checks on trunk. Today 0 of 4 pass.

## Scope

- In. Web portal UI and navigation redesign, collapsible sidebar, `useHotkeys` Review, and default rendered plus WYSIWYG Markdown across Web and Mobile.
- In. Private Document Media across all Sources, Chrome, Edge, and Firefox extensions, and an iOS-primary Geist mobile app with fixed Share.
- Out. Safari Web Extension Xcode wrapper, full Android Reader highlights, Play Store release, and shared Spaces (`ADR 0001`).
- Out. WhatsApp (`ADR 0013` D1), `INSendMessageIntent` (`ADR 0013` D2), Google Drive `drive.readonly` (`ADR 0013` D3), and YouTube `timedtext` scraping (`ADR 0012` D3).

## Lanes

- a. Platform. Files. packages/supabase/, packages/db/, packages/schemas/, packages/runtime/, apps/api/.
- b. Ingestion. Files. packages/connectors/, packages/domain-ingestion/, apps/tasks/.
- c. Web. Files. packages/ui/, apps/app/, apps/web/.
- d. Extension. Files. apps/extension/, apps/docs/.
- e. Mobile. Files. packages/sqlite-sync/, apps/mobile/.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | `almetia-experience` runs as a 4-milestone programme ordered M1 Web UI, hotkeys, and Markdown, M2 media capture and display, M3 browser extensions, and M4 mobile Geist app and Share | M2 before M1 or separate standard plans | two-way | user R1 | plan |
| D2 | | Graduated to ADR 0014 D1 | | | | |
| D3 | tech | `@almetia/ui` exports a typed `HotkeyCatalog` plus `useHotkeys` over `@ui-sdk/react/shortcuts` and a `shift+?` help dialog | Installing `react-hotkeys-hook` or `@tanstack/react-hotkeys` | two-way | user R1 | sketch/almetia-experience |
| D4 | decision | Web portal uses a cookie-backed collapsible Geist sidebar (`⌘B`) and clean views (`Today`, `Inbox`, `Library`, `/feeds`, `Highlights`, `Notes`, `Projects`, `/review`, `/search`, `Import`, `Settings`) | Keeping 10 flat items and duplicate Inbox/Library tabs | two-way | user R1 | sketch/almetia-experience |
| D5 | | Graduated to ADR 0014 D3 | | | | |
| D6 | | Graduated to ADR 0014 D4 | | | | |
| D7 | rule | Planning keeps `delegate: off` until approval, exports to GitHub Issues after a dry run, and uses `approve ui` checkpoints for visual steps | Exporting or building without owner approval | two-way | user R1 | plan |
| D8 | tech | Lane `b` URL caching replaces derived URL-slug fallback titles with extracted Document titles in `apps/tasks/src/trigger/documents.ts` | Keeping slug titles after extraction | two-way | user R1 | plan |
| D9 | rule | Reflect save auto-links the source Highlight (including offline drafts), and portal copy removes internal terms (`none`, `capture_uploads`, `pgvector`, `Ghostreader`) | Requiring manual `@` links and exposing internal names | two-way | user R1 | plan |
| D10 | | Superseded by D13 | | | | |
| D11 | | Graduated to ADR 0014 D2 | | | | |
| D12 | tech | Mobile fixes `TargetAttributes[undefined]` in `with-almetia-share-extension.cjs`, shares one TS/Swift `classifySharedText` table, and enables plugin tests plus `lint:react-doctor` | Deferring confirmed Share and gate bugs | two-way | user R1 | sketch/almetia-experience |
| D13 | tech | Ratify Fork 1: `space`/`enter` yield on buttons/tabs, `1` to `4` and `s` fire, help snapshots `shortcuts.list()`, `today.summary` matches `/review`, `/recall` and `/brain` redirect, Reflect mentions lazy-load, skeletons and 404/links ship, no vim `g` chords | Eager mention queries, per-call `useHotkey`, or localStorage-only sidebar | two-way | user R2 | sketch/almetia-experience |
| D14 | decision | Hide `brain_status = none` pills (filter label "Unsorted") and show all non-discarded Documents in Library by default with filter chips | Exposing raw `none` pills or hiding Archived by default | two-way | user R2 | plan |
| D15 | tech | Ratify ADR 0014 D1 to D4: 600 s signed URLs plus on-demand older Snapshot rehost, storage CI split off `test-db-shard`, 180-day extension token plus `page_as_seen` default ON, mobile Reader `sepia`, `kind = 'image'` Document plus HEIC-to-JPEG Share | Next proxy egress, 30-day token, or removing sepia | one-way | user R2 | ADR 0014 D1 |
| D16 | tech | Ratify ADR 0014 D5: `@almetia/ui` ships `<MarkdownContent>` (`react-markdown` + `remark-gfm`) and Tiptap v3 `<MarkdownEditor>` WYSIWYG default across Notes, Reflect, Projects, and Highlight notes; Mobile uses native AST display plus offline WebView Tiptap WYSIWYG | Lexical, Milkdown, or plain `Textarea` default | one-way | user R3 | ADR 0014 D5 |

## Milestones

### M1 Web portal navigation, Today, collapsible sidebar, Review hotkeys, and WYSIWYG Markdown

State. now
Ticket. 9
Demo. A reader collapses the sidebar with `⌘B`, sees real Today counts, edits WYSIWYG Markdown by default, and finishes Review using `useHotkeys` and `shift+?`.
Proof. `bun run test:e2e:experience-m1`
Depends on. None.
Blocks.
- B01 Export `useHotkeys`, `ShortcutHelpDialog`, collapsible sidebar primitives, and Geist `AppShell` navigation shell. Lane. c. Brief. B01.md. Ticket. 129.
- B02 Add `today.summary`, redesign Today, Inbox, Library, `/feeds`, and `/search`, and fix URL-slug titles. Lane. c. Depends on. B01. Brief. B02.md. Ticket. 130.
- B03 Rebuild `/review` (`/recall` redirect) on `useHotkeys` with `shift+?` help, lazy Reflect mentions, Reflect auto-links, and Reader polish. Lane. c. Depends on. B01. Brief. B03.md. Ticket. 131.
- B04 Ship `@almetia/ui` `<MarkdownContent>` and Tiptap v3 `<MarkdownEditor>` WYSIWYG across Notes, Reflect, Projects, Highlights, Review, and AI cards. Lane. c. Depends on. B01, B03. Brief. B04.md. Ticket. 132.
- B05 Clean Highlights, Notes, Projects, Import, and Settings layouts, strip internal copy, and prove M1 end to end. Lane. c. Depends on. B02, B04. Brief. B05.md. Ticket. 133.

### M2 Imported Documents preserve images across storage, ingestion, Readers, and offline sync

State. next
Ticket. 10
Demo. A saved web Document, newsletter, feed entry, and EPUB each display rehosted images in Web Reader without hotlinks or shifted Highlight offsets.
Proof. `bun run test:e2e:experience-m2`
Depends on. M1.
Blocks.
- B06 Add private Supabase Storage `document-media`, `document_media` RLS table, JSON-only media doors, storage CI split, export, and out-of-cascade purge. Lane. a. Brief. stub. Ticket. 134.
- B07 Fix `extract.ts` redirect and binary decode overhead, rehost media across all Sources, and wire `renderedFallback` plus on-demand rehost. Lane. b. Depends on. B06. Brief. stub. Ticket. 135.
- B08 Add zero-drift `ReaderProjection.media` (`assertProjectionParity`), render signed images in Web Reader, and sync media into SQLite LRU cache. Lane. c. Depends on. B06, B07. Brief. stub. Ticket. 136.

### M3 Chrome, Edge, and Firefox extensions sign in cleanly and clip pages with images and Highlights

State. later
Ticket. 11
Demo. A reader signs into the extension from the portal, clips a cookie-gated page with images into a Project, and highlights text.
Depends on. M2.
Fog. Chrome Web Store, Edge Add-ons, and Firefox AMO credentials and review screenshots wait on owner accounts.
Blocks.
- B09 Add `/extension/connect` PKCE S256 handoff to 180-day scoped revocable PAT and `captures.page` DOM plus media door. Lane. a. Depends on. B06. Brief. stub. Ticket. 137.
- B10 Ship Chrome, Edge, and Firefox WebExtensions with `page_as_seen` default ON, Project picker, offline queue, sidepanel, and page Highlights. Lane. d. Depends on. B09. Brief. stub. Ticket. 138.
- B11 Add dark-toolbar icons, privacy disclosures, Playwright MV3 E2E, and store zip CI. Lane. d. Depends on. B10. Brief. stub. Ticket. 139.

### M4 iOS app matches Geist style in light and dark modes with core parity, images, WYSIWYG, and Share

State. later
Ticket. 12
Demo. A reader signs in with Apple or Google, uses Geist themes across 5 tabs, edits WYSIWYG Markdown, reads offline images, and shares into a Project.
Depends on. M2.
Fog. Physical iPhone Xcode signing credentials, Apple Sign-In service ID, and TestFlight release keys wait on owner accounts.
Blocks.
- B12 Generate mobile Geist light and dark tokens (`TS` and `Swift`), isolate `@expo/ui/swift-ui` to `.ios.tsx`, and add Sign in with Apple. Lane. e. Brief. stub. Ticket. 140.
- B13 Build 5-tab mobile navigation, core parity screens, offline Reader images, and mobile rendered plus WebView Tiptap WYSIWYG Markdown. Lane. e. Depends on. B08, B12. Brief. stub. Ticket. 141.
- B14 Fix iOS Share target UUID, shared `classifySharedText`, `kind = 'image'` Document plus HEIC-to-JPEG Share, Android intent duplicates, and EAS checks. Lane. e. Depends on. B12. Brief. stub. Ticket. 142.

## Not yet specified

- M2 to M4 block briefs (`B06` to `B14`) stay stubbed until M1 exits.
- Store publishing credentials for Chrome Web Store, Firefox AMO, Edge Add-ons, and Apple TestFlight remain at owner gates.

## Premises

- Enabling `storage-api` on `supabase:start:ui` and a dedicated storage CI job keeps `test-db-shard` inside `tooling/ci/budgets.json` (`140s`). Falsified if CI DB jobs exceed `140s`.
- `@ui-sdk/react` `0.1.0-beta.13` `Collapsible`, `shortcuts`, and `TriggerMenu` `TextEditorAdapter` work cleanly with Tiptap v3 without upgrading UI SDK. Falsified if a `0.1.0-beta.13` bug blocks `useHotkeys` or `@` mentions.
- Side-channel `ReaderProjection.media` keeps all stored UTF-16 Highlight offsets byte-identical across Web and iOS `UITextView`. Falsified if `assertProjectionParity` finds any offset shift.

## Risks

- Changing `reader-text.ts` text projection could break stored Highlight offsets across Web and iOS if image slots alter UTF-16 character counts.
- Private media routes could leak tenant images if any storage policy, signed URL, or purge queue misses `space_id` checks (`ADR 0001`).
- Tiptap v3 AST serialization normalizes CRLF to LF unless users open the raw Markdown source toggle (`ADR 0014` D5).
- Omitting Sign in with Apple while offering Google OAuth risks App Store Guideline 4.8 rejection.

## Unresolved questions

None.
