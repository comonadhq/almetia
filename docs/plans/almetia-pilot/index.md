---
plan: almetia-pilot
tier: programme
status: draft
home: repo
tracker: none
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: none
reviewed: 2026-11-30
terms: [Space, Source, Document, Snapshot, Highlight, Recall Card, Review Log, Evergreen Note, Triage State, Brain State, Sync Cursor]
supersedes: almetia-v1
---

# Almetia becomes a pilot-ready commonplace book with Projects, Highlights, daily review and scoped agents

The product spec adds Projects, standalone Highlights, capture, review modes, notes, export and agent grants to the finished `almetia-v1`.
M1 to M5 reach the paid pilot. M6 and M7 add P1 agents and channels. M8 holds the P2 gates.
Each screen moves to a Geist kit built from UI SDK parts.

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
| D2 | rule | Web, desktop and extension UI use `@ui-sdk/react` parts from `packages/ui` with Geist tokens and Geist fonts | Hand-rolled controls or a second kit | two-way | user R1 | plan |
| D3 | tech | Expo screens use `@expo/ui` and React Native with the same Geist token values | UI SDK in a WebView | two-way | evidence | research/almetia-pilot-ui-sdk-geist |
| D4 | tech | M1 fixes the five found defects before new features | Features on a path that never caches | two-way | default | plan |
| D5 | decision | Projects are a third axis in one `project_items` table, and deleting a Project removes memberships only | Three join tables, `tags` | one-way | evidence | sketch/almetia-pilot |
| D6 | decision | A Project shows the Highlights of its member Documents as inherited at read time, apart from explicit membership | Stored inherited rows | one-way | evidence | sketch/almetia-pilot |
| D7 | tech | A standalone Highlight has no Document, and it has provenance, attribution and partial unique indexes | A separate table | one-way | evidence | sketch/almetia-pilot |
| D8 | rule | Rediscover and exposure events never move FSRS, and only Recall events carry a 1 to 4 rating | Passive FSRS cards of v1 D7 | one-way | default | plan |
| D9 | tech | `review_events` are unique by Space and client event id, and a pure FSRS fold is the only writer of the card cache | A card version column | two-way | evidence | sketch/almetia-pilot |
| D10 | tech | Learning enrolment lives in `learning_enrolments`, apart from `brain_status` and Project membership | Enrol by `evergreen` | one-way | evidence | sketch/almetia-pilot |
| D11 | tech | Each entry door writes a `capture_events` row first, with an idempotency key, a lease and replay | Dedupe in each door | two-way | evidence | sketch/almetia-pilot |
| D12 | tech | Agent grants use an `almetia_agent` role and a grant claim read by RLS, and owner sessions keep the whole Space | Checks in TypeScript only | one-way | evidence | sketch/almetia-pilot |
| D13 | tech | A Highlight anchor stores the Snapshot id, the exact text with its prefix and suffix, and text positions | Offsets only | two-way | default | plan |
| D14 | tech | The iOS Share Extension is native Swift with an App Group queue and saves with no app launch | A deep link into the app | two-way | default | spec section 6.3 |
| D15 | tech | Notes store canonical Markdown with typed references, and a round-trip spike picks the editor | Two editable formats | two-way | default | spec section 9 |

## Milestones

### M1 Saved links cache, sync and review stay correct, and the portal runs on a Geist kit

State. now
Demo. A clipped link reaches `ready`, a review sent twice moves its card once, and each portal route renders on kit parts.
Proof. `bun run test:e2e:pilot-m1 && bun run test:e2e:ui`
Depends on. None.
Blocks.
- B01 Saved links reach `ready` or `failed` through a real job transport and guarded fetches (A05). Lane. b. Brief. B01.md.
- B02 Sync pulls each committed row once, failed changes show, and sign-out wipes local data (A08). Lane. e. Brief. B02.md.
- B03 A replayed review moves its card once, keyed by a client event id (A11). Lane. c. Brief. B03.md.
- B04 A Geist kit on UI SDK runs each portal, web and extension screen (A03). Lane. d. Brief. B04.md.

### M2 Projects and a Highlights library that puts passages first

State. next
Demo. One Document sits in two Projects, a standalone Highlight sits in a third, and removing one membership keeps the others.
Proof. `bun run test:e2e:pilot-m2`
Depends on. M1.
Blocks.
- B05 Projects ship with RLS, pgTAP, three doors and search filters (A02, A04). Lane. a. Depends on. B02. Brief. stub.
- B06 Standalone Highlights and text anchors ship in SQL, doors, sync and search (A10). Lane. a. Depends on. B05. Brief. stub.
- B07 Projects, Highlights and Today screens ship on the kit (A03, A10). Lane. d. Depends on. B04, B06. Brief. stub.

### M3 Capture into Projects and read offline on a phone

State. later
Demo. On an iPhone, you share into a Project with no app launch, read offline, and see one anchored Highlight on the web.
Proof. `bun run test:e2e:pilot-m3`
Depends on. M2.
Blocks.
- B08 Each entry door writes a capture event first, with retry, a failed list and replay (A05). Lane. b. Depends on. B01, B05. Brief. stub.
- B09 The web reader adds preferences, progress, find, and selection to anchored Highlights (A07). Lane. d. Depends on. B07. Brief. stub.
- B10 The Expo reader turns native selection into anchored Highlights and labels download state (A07). Lane. e. Depends on. B11. Brief. stub.
- B11 A `sync.push` door with op ids and conflict rules syncs Projects, Highlights and events (A08). Lane. e. Depends on. B06. Brief. stub.
- B12 A native iOS Share Extension saves into Inbox or a Project, and a deleted Project falls back to Inbox (A09). Lane. e. Depends on. B08, B11. Brief. stub.

### M4 Daily review runs Rediscover, Recall and Reflect, and notes cite Highlights

State. later
Demo. A five-minute session mixes Rediscover and Recall offline, a replay moves once, and a Reflect answer becomes a Note that cites two Highlights.
Proof. `bun run test:e2e:pilot-m4`
Depends on. M3.
Blocks.
- B13 Learning enrolments and review events replace passive FSRS cards, with Project review and pause (A11). Lane. c. Depends on. B03, B06. Brief. stub.
- B14 Web and mobile review run Rediscover, Recall and Reflect offline (A11). Lane. d. Depends on. B13, B10. Brief. stub.
- B15 Markdown notes keep typed references, @ mentions and offline drafts (A12). Lane. d. Depends on. B06. Brief. stub.

### M5 A paying pilot reader finishes the whole loop

State. later
Demo. A new reader signs up, imports Readwise, reads, reviews, exports a Project, starts a trial, and can delete the Space.
Proof. `bun run test:e2e:pilot`
Depends on. M4.
Blocks.
- B16 Repeat imports keep IDs, edits and annotations (A06). Lane. b. Depends on. B08. Brief. stub.
- B17 Export restores with the same ids, and Space deletion has a tested cascade (A13). Lane. a. Depends on. B13, B15. Brief. stub.
- B18 Onboarding, a Stripe trial, privacy, backups, loop metrics and `test:e2e:pilot` ship (A14). Lane. d. Depends on. B16, B17. Brief. stub.

### M6 Agents read and write only the Projects that a grant names

State. later
Demo. A grant for one Project lists its due Highlights, and ids, search, related items and counts from other Projects show nothing.
Proof. `bun run test:e2e:pilot-m6`
Depends on. M5.
Blocks.
- B19 Project grants ship with the agent role, a share preview, audit and revocation (A19). Lane. a. Depends on. B08. Brief. stub.
- B20 MCP tools return cited, scoped results on verified clients (A20). Lane. a. Depends on. B19, B13. Brief. stub.
- B21 Agents submit observed review results (A21). Lane. c. Depends on. B20. Brief. stub.
- B22 Game and podcast recipes run on verified clients (A23). Lane. c. Depends on. B21. Brief. stub.

### M7 Feeds, email, Telegram and YouTube land in Inbox, and digests go out

State. later
Demo. A feed entry, an email, a Telegram forward and a YouTube link each land in Inbox once, and a digest changes no review state.
Proof. `bun run test:e2e:pilot-m7`
Depends on. M5.
Blocks.
- B23 RSS, Atom and OPML feeds land in Inbox (A15). Lane. b. Depends on. B08. Brief. stub.
- B24 Email capture adds attachments, an allowlist and Project aliases (A16). Lane. b. Depends on. B08. Brief. stub.
- B25 A linked Telegram bot captures forwards (A17). Lane. b. Depends on. B08. Brief. stub.
- B26 YouTube links save with metadata and a permitted transcript path (A18). Lane. b. Depends on. B08. Brief. stub.
- B27 Digests follow preferences and change no learning state (A22). Lane. c. Depends on. B13. Brief. stub.

### M8 Gated channels pass their policy, cost and API checks

State. later
Demo. Each P2 channel ships with capability tests or closes with a written reason.
Depends on. M7.
Fog. WhatsApp cost and policy, iOS suggestion APIs, Google Play Books access, and routing quality.
Blocks.
- B28 WhatsApp capture after a policy and cost gate (A24). Lane. b. Depends on. B08. Brief. stub.
- B29 A spike on iOS direct share suggestions (A25). Lane. e. Depends on. B12. Brief. stub.
- B30 More book adapters with capability tests (A26). Lane. b. Depends on. B16. Brief. stub.
- B31 Semantic routing with sources and no auto-endorsement (A27). Lane. c. Depends on. B23, B20. Brief. stub.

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

1. Ratify the domain shape on `sketch/almetia-pilot`? Recommended. Yes, because each fork beat two or more candidates and 31 SQL checks pass (principle exhaust-the-design-space). Rejected. Three join tables. Settles. D5, D6, D7, D9, D10, D11, D12. Binds. B05, B06, B08, B13, B19. Decide by. M2.
2. Reverse v1 D7 so only graded Recall moves FSRS, with an ADR that supersedes ADR 0004 D2? Recommended. Yes, because spec section 8 says exposure is not recall (principle model-the-domain). Rejected. Passive FSRS cards. Settles. D8, D10. Binds. B13. Decide by. M4.
3. Keep the defaults D4, D13, D14 and D15? Recommended. Yes, because each is cheap to reverse (principle fix-root-causes). Rejected. Features on a path that never caches. Settles. D4, D13, D14, D15.
4. Do PATs made before M6 keep whole-Space access, while each new MCP consent creates a Project grant? Recommended. Yes, so the desktop and clipper keep working (principle experience-first). Rejected. Revoke all PATs. Binds. B19. Decide by. M6.
5. Does a Project grant share Highlights only, with full source text as a second permission? Recommended. Yes, as spec section 5 proposes, with a preview (principle experience-first). Rejected. Full text by default. Binds. B19. Decide by. M6.
6. Can a grant with `learning:write` submit Recall ratings with evidence, with unclear grades held for you? Recommended. Yes, because recipe A23 reports real answers (principle model-the-domain). Rejected. Agents never grade. Binds. B21. Decide by. M6.
7. Keep the Highlights of a deleted Document as standalone Highlights with their provenance? Recommended. Yes, because deletion must not lose knowledge silently (principle experience-first). Rejected. A cascade delete. Binds. B06, B17. Decide by. M2.
8. Define "finish the loop" as a capture or read plus a Highlight plus one Recall or Reflect event in a week? Recommended. Yes, as spec section 13 asks (principle prove-it-works). Rejected. App opens as the metric. Binds. B18. Decide by. M5.
9. Price the Stripe pilot at 10 USD a month or 96 USD a year, with a 14-day trial and no free tier? Recommended. Yes, as the spec experiment (principle experience-first). Rejected. A free tier. Binds. B18. Decide by. M5.
10. Keep device SQLite in app data with OS encryption, under a 500 MB cap that evicts the oldest read Snapshots? Recommended. Yes, because iOS encrypts app data at rest (principle subtract-before-you-add). Rejected. A custom cipher. Binds. B11. Decide by. M3.
11. Purge raw capture payloads 30 days after completion? Recommended. Yes, because they hold private text (principle subtract-before-you-add). Rejected. Keep them. Binds. B08. Decide by. M3.
12. Add Project, Project Membership, Standalone Highlight, Capture Event, Learning Enrolment, Review Event and Agent Grant to `CONTEXT.md`? Recommended. Yes, with the sketch definitions (principle model-the-domain). Rejected. A term for each spec word. Binds. B05. Decide by. M2.
13. Build iOS first and Android after the pilot? Recommended. Yes, as the spec proposes (principle experience-first). Rejected. Android in M3. Binds. B10, B12. Decide by. M3.
14. Carry the `almetia-v1` delegation grant here, and export the blocks to Linear after a dry run? Recommended. Yes, because you asked only for big questions (principle never-block-on-the-human). Rejected. A round for each agent call.
15. Activate the plan and grant `execute` for B01/S1, B02/S1, B03/S1 and B04/S1? Recommended. Yes, because they run in four lanes and merge in a fixed order (principle never-block-on-the-human). Rejected. Wait for M2 answers.
