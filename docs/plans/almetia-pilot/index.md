---
plan: almetia-pilot
tier: programme
status: active
home: repo
tracker: 2
delegate: on
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: none
reviewed: 2026-11-30
terms: [Space, Source, Document, Snapshot, Highlight, Standalone Highlight, Project, Project Membership, Capture Event, Recall Card, Review Log, Review Event, Learning Enrolment, Agent Grant, Evergreen Note, Triage State, Brain State, Sync Cursor]
supersedes: almetia-v1
---

# Almetia becomes a pilot-ready commonplace book with Projects, Highlights, daily review and scoped agents

The product spec adds Projects, standalone Highlights, capture, review modes, notes, export and agent grants to the finished `almetia-v1`.
M1 to M5 reach the paid pilot. M6 and M7 add P1 agents and channels. M8 holds the P2 gates.
Each portal, site and clipper screen moves to a Geist kit built from UI SDK parts.

## Context

- Projects, standalone Highlights, capture events, review modes, agent grants, export and Space deletion do not exist.
- Saved links never cache, `sync.pull` can skip rows, a replayed review moves FSRS twice, and the fetcher has no SSRF guard.
- 3 of 7 `packages/ui` parts wrap UI SDK, no Geist token exists, and UI SDK has no React Native support.
- This map is spec ticket A01. See branches `research/almetia-pilot-ui-sdk-geist` and `sketch/almetia-pilot`.

## Goal

Goal. A pilot reader saves, reads offline, highlights, reviews and exports knowledge in Projects on web, desktop, iOS and MCP.
Decision. Do 7 of 10 pilot readers finish the loop, 6 return in three weeks, and 4 pay, so that Almetia launches in public?
Done when. `bun run test:e2e:pilot` passes 5 of 5 journey stages, from a share into a Project to a Markdown export. Today 0 of 5 pass.

## Scope

- In. Spec tickets A02 to A14 (P0) in M1 to M5, A15 to A23 (P1) in M6 and M7, and A24 to A27 (P2) in M8.
- In. The defects that break the core loop, and the Geist kit on UI SDK for each screen.
- Out. Shared Spaces, collaboration, graph views, a podcast studio, a game engine, general AI chat and social feeds.
- Out. Android before the pilot shows demand, pilot recruiting, and launch marketing.

## Lanes

- a. Platform. Files. packages/supabase/, packages/db/, packages/schemas/, packages/runtime/, apps/api/.
- b. Capture. Files. packages/connectors/, packages/domain-ingestion/, packages/jobs/, apps/tasks/, apps/extension/.
- c. Learning. Files. packages/domain-recall/, packages/domain-retrieval/, packages/domain-ai/.
- d. Web. Files. packages/ui/, apps/app/, apps/web/, apps/docs/.
- e. Device. Files. packages/sqlite-sync/, apps/mobile/, apps/desktop/.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Scope is reading, Highlights, digest and learning, agents stay external, and the core loop ships before new Sources | Agents or channels first | two-way | user R1 | spec section 14 |
| D2 | | Superseded by D20 | | | | |
| D3 | tech | Expo screens use `@expo/ui` and React Native with the same Geist token values | UI SDK in a WebView | two-way | evidence | research/almetia-pilot-ui-sdk-geist |
| D4 | tech | M1 fixes the four defects of the Context section before new features | Features on a path that never caches | two-way | user R2 | plan |
| D5 | | Graduated to ADR 0006 D1 | | | | |
| D6 | | Graduated to ADR 0006 D2 | | | | |
| D7 | | Graduated to ADR 0007 D1 | | | | |
| D8 | | Graduated to ADR 0008 D2 | | | | |
| D9 | | Graduated to ADR 0008 D3 | | | | |
| D10 | | Graduated to ADR 0008 D1 | | | | |
| D11 | | Graduated to ADR 0009 D1 | | | | |
| D12 | | Graduated to ADR 0010 D1 | | | | |
| D13 | tech | A Highlight anchor stores the Snapshot id, the exact text with its prefix and suffix, and text positions | Offsets only | two-way | user R2 | plan |
| D14 | tech | The iOS Share Extension is native Swift with an App Group queue and saves with no app launch | A deep link into the app | two-way | user R2 | spec section 6.3 |
| D15 | tech | Notes store canonical Markdown with typed references, and a round-trip spike picks the editor | Two editable formats | two-way | user R2 | spec section 9 |
| D16 | goal | A reader finishes the loop in a week with a capture or read, a Highlight, and one Recall or Reflect event | App opens as the metric | two-way | user R2 | spec section 13 |
| D17 | decision | The pilot costs 10 USD a month or 96 USD a year on Stripe, with a 14-day trial and no free tier | A free tier | two-way | user R2 | spec section 13 |
| D18 | tech | Device SQLite stays in app data under iOS data protection or desktop disk encryption, with a 500 MB cap that evicts the oldest read Snapshots | A custom cipher | two-way | user R2 | plan |
| D19 | decision | iOS ships first, and Android starts after the pilot shows demand | Android in M3 | two-way | user R2 | spec section 14 |
| D20 | rule | Portal, site, desktop and clipper UI use `@ui-sdk/react` parts from `packages/ui` with Geist tokens and fonts, and the Fumadocs site takes only the tokens and fonts | Hand-rolled controls or a second kit in an app | two-way | user R2 | B04 D11 |
| D21 | tech | The tracker is GitHub Issues on `vahaah/almetia`, which `astack plan export` writes | Linear | two-way | user R3 | plan |

## Milestones

### M1 Saved links cache, sync and review stay correct, and the portal runs on a Geist kit

State. now
Ticket. 1
Demo. A clipped link reaches `ready`, a review sent twice moves its card once, and each portal route renders on kit parts.
Proof. `bun run test:e2e:pilot-m1 && bun run test:e2e:ui`
Depends on. None.
Blocks.
- B01 Saved links reach `ready` or `failed` through a real job transport and guarded fetches (A05). Lane. b. Brief. B01.md. Ticket. 3.
- B02 Sync pulls each committed row once, failed changes show, and sign-out wipes local data (A08). Lane. e. Brief. B02.md. Ticket. 4.
- B03 A replayed review moves its card once, keyed by a client event id (A11). Lane. c. Brief. B03.md. Ticket. 5.
- B04 A Geist kit on UI SDK runs each portal, web and extension screen (A03). Lane. d. Brief. B04.md. Ticket. 6.

### M2 Projects and a Highlights library that puts passages first

State. next
Ticket. 2
Demo. One Document sits in two Projects, a standalone Highlight sits in a third, and removing one membership keeps the others.
Proof. `bun run test:e2e:pilot-m2`
Depends on. M1.
Blocks.
- B05 Projects ship with RLS, pgTAP, three doors and search filters (A02, A04). Lane. a. Depends on. B02. Brief. stub. Ticket. 7.
- B06 Standalone Highlights and text anchors ship in SQL, doors, sync and search (A10). Lane. a. Depends on. B05. Brief. stub. Ticket. 8.
- B07 Projects, Highlights and Today screens ship on the kit (A03, A10). Lane. d. Depends on. B04, B06. Brief. stub. Ticket. 9.

### M3 Capture into Projects and read offline on a phone

State. later
Ticket. 3
Demo. On an iPhone, you share into a Project with no app launch, read offline, and see one anchored Highlight on the web.
Proof. `bun run test:e2e:pilot-m3`
Depends on. M2.
Blocks.
- B08 Each entry door writes a capture event first, with retry, a failed list and replay (A05). Lane. b. Depends on. B01, B05. Brief. stub. Ticket. 10.
- B09 The web reader adds preferences, progress, find, and selection to anchored Highlights (A07). Lane. d. Depends on. B07. Brief. stub. Ticket. 11.
- B10 The Expo reader turns native selection into anchored Highlights, labels download state, and evicts Snapshots past 500 MB (A07). Lane. e. Depends on. B11. Brief. stub. Ticket. 13.
- B11 A `sync.push` door with op ids and conflict rules syncs Projects, Highlights and events (A08). Lane. e. Depends on. B06. Brief. stub. Ticket. 12.
- B12 A native iOS Share Extension saves into Inbox or a Project, and a deleted Project falls back to Inbox (A09). Lane. e. Depends on. B08, B11. Brief. stub. Ticket. 14.

### M4 Daily review runs Rediscover, Recall and Reflect, and notes cite Highlights

State. later
Ticket. 4
Demo. A five-minute session mixes Rediscover and Recall offline, a replay moves once, and a Reflect answer becomes a Note that cites two Highlights.
Proof. `bun run test:e2e:pilot-m4`
Depends on. M3.
Blocks.
- B13 Learning enrolments and review events replace passive FSRS cards, with Project review and pause (A11). Lane. c. Depends on. B03, B06. Brief. stub. Ticket. 15.
- B14 Web and mobile review run Rediscover, Recall and Reflect offline (A11). Lane. d. Depends on. B13, B10. Brief. stub. Ticket. 16.
- B15 Markdown notes keep typed references, @ mentions and offline drafts (A12). Lane. d. Depends on. B06. Brief. stub. Ticket. 17.

### M5 A paying pilot reader finishes the whole loop

State. later
Ticket. 5
Demo. A new reader signs up, imports Readwise, reads, reviews, exports a Project, starts a trial, and can delete the Space.
Proof. `bun run test:e2e:pilot`
Depends on. M4.
Blocks.
- B16 Repeat imports keep IDs, edits and annotations (A06). Lane. b. Depends on. B08. Brief. stub. Ticket. 18.
- B17 Export restores with the same ids, and Space deletion has a tested cascade (A13). Lane. a. Depends on. B13, B15. Brief. stub. Ticket. 19.
- B18 Onboarding, a Stripe trial, privacy, backups, loop metrics and `test:e2e:pilot` ship (A14). Lane. d. Depends on. B16, B17. Brief. stub. Ticket. 20.

### M6 Agents read and write only the Projects that a grant names

State. later
Ticket. 6
Demo. A grant for one Project lists its due Highlights, and ids, search, related items and counts from other Projects show nothing.
Proof. `bun run test:e2e:pilot-m6`
Depends on. M5.
Blocks.
- B19 Project grants ship with the agent role, a share preview, audit and revocation (A19). Lane. a. Depends on. B08. Brief. stub. Ticket. 21.
- B20 MCP tools return cited, scoped results on verified clients (A20). Lane. a. Depends on. B19, B13. Brief. stub. Ticket. 22.
- B21 Agents submit observed review results (A21). Lane. c. Depends on. B20. Brief. stub. Ticket. 23.
- B22 Game and podcast recipes run on verified clients (A23). Lane. c. Depends on. B21. Brief. stub. Ticket. 24.

### M7 Feeds, email, Telegram and YouTube land in Inbox, and digests go out

State. later
Ticket. 7
Demo. A feed entry, an email, a Telegram forward and a YouTube link each land in Inbox once, and a digest changes no review state.
Proof. `bun run test:e2e:pilot-m7`
Depends on. M5.
Blocks.
- B23 RSS, Atom and OPML feeds land in Inbox (A15). Lane. b. Depends on. B08. Brief. stub. Ticket. 25.
- B24 Email capture adds attachments, an allowlist and Project aliases (A16). Lane. b. Depends on. B08. Brief. stub. Ticket. 26.
- B25 A linked Telegram bot captures forwards (A17). Lane. b. Depends on. B08. Brief. stub. Ticket. 27.
- B26 YouTube links save with metadata and a permitted transcript path (A18). Lane. b. Depends on. B08. Brief. stub. Ticket. 28.
- B27 Digests follow preferences and change no learning state (A22). Lane. c. Depends on. B13. Brief. stub. Ticket. 29.

### M8 Gated channels pass their policy, cost and API checks

State. later
Ticket. 8
Demo. Each P2 channel ships with capability tests or closes with a written reason.
Depends on. M7.
Fog. WhatsApp cost and policy, iOS suggestion APIs, Google Play Books access, and routing quality.
Blocks.
- B28 WhatsApp capture after a policy and cost gate (A24). Lane. b. Depends on. B08. Brief. stub. Ticket. 30.
- B29 A spike on iOS direct share suggestions (A25). Lane. e. Depends on. B12. Brief. stub. Ticket. 31.
- B30 More book adapters with capability tests (A26). Lane. b. Depends on. B16. Brief. stub. Ticket. 32.
- B31 Semantic routing with sources and no auto-endorsement (A27). Lane. c. Depends on. B23, B20. Brief. stub. Ticket. 33.

## Not yet specified

- Native text selection on Expo needs a spike in B10 that compares a WebView reader with a native module.
- Hosted support for `set local role almetia_agent` needs a branch database test in B19.

## Premises

- Trigger.dev accepts task triggers from Fly `almetia-api`. Falsified if a triggered `document.cache_url` run does not show within 60 s.
- UI SDK 0.1.0-beta.13 covers each spec screen except the editor body. Falsified if B04 needs a control with no part.
- A Share Extension can queue in an App Group and finish with no host launch. Falsified if the B12 device test opens the app.

## Risks

- UI SDK is in beta. Pin both packages to one exact version and move them together with the kit tests.
- B01, B02 and B03 each add a migration. Merge them in that order, and rerun `schema:drift` and pgTAP after each merge.
- FK checks ignore RLS. B05, B06, B08, B13 and B19 use composite `(space_id, id)` keys, and pgTAP expects 23503 for a cross-Space row.
- The sketch lets a client write capture state, bind another Space token, or name another Space upload. B08, B16 and B19 test for 42501, 23503 and not found.
- A simulator does not prove device readiness. M3 and M4 also need a recorded walk on a physical iPhone.

## Unresolved questions

None.
