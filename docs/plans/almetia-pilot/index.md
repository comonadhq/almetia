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
reviewed: 2026-12-02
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
Done when. `bun run test:e2e:pilot` passes 5 of 5 journey stages, from a share into a Project to a Markdown export. Today 5 of 5 pass on `main` (M1 to M5 exited). M6 now adds scoped Agent Grants and MCP verification.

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
| D5 | | Graduated to ADR 0006 D1 | | | | |
| D6 | | Graduated to ADR 0006 D2 | | | | |
| D7 | | Graduated to ADR 0007 D1 | | | | |
| D8 | | Graduated to ADR 0008 D2 | | | | |
| D9 | | Graduated to ADR 0008 D3 | | | | |
| D10 | | Graduated to ADR 0008 D1 | | | | |
| D11 | | Graduated to ADR 0009 D1 | | | | |
| D12 | | Graduated to ADR 0010 D1 | | | | |
| D16 | goal | A reader finishes the loop in a week with a capture or read, a Highlight, and one Recall or Reflect event | App opens as the metric | two-way | user R2 | spec section 13 |
| D17 | decision | The pilot costs 10 USD a month or 96 USD a year on Stripe, with a 14-day trial and no free tier | A free tier | two-way | user R2 | spec section 13 |
| D18 | tech | Device SQLite stays in app data under iOS data protection or desktop disk encryption, with a 500 MB cap that evicts the oldest read Snapshots | A custom cipher | two-way | user R2 | plan |
| D19 | decision | iOS ships first, and Android starts after the pilot shows demand | Android in M3 | two-way | user R2 | spec section 14 |
| D20 | rule | Portal, site, desktop and clipper UI use `@ui-sdk/react` parts from `packages/ui` with Geist tokens and fonts, and the Fumadocs site takes only the tokens and fonts | Hand-rolled controls or a second kit in an app | two-way | user R2 | B04 D11 |
| D21 | tech | The tracker is GitHub Issues on `comonadhq/almetia`, which `astack plan export` writes | Linear | two-way | user R3 | plan |
| D23 | rule | Borderless tonal form fields keep tonal fill contrast rather than a 3:1 outline while preserving visible focus rings | Re-add 3:1 box borders | two-way | user R4 | plan |
| D28 | | Graduated to ADR 0011 D1 | | | | |
| D29 | | Graduated to ADR 0011 D2 | | | | |
| D31 | decision | Exit M5, ship one CI PR for `#76` and `update-test-timings`, then run M6 (`B19` to `B22`) sequentially through Merge Queue under `delegate: on`, stopping at owner gates | Running M7 first or manual merge approval per PR | two-way | user R8 | plan |
| D32 | tech | Prove `B19` locally with pgTAP and E2E first, then run the hosted Supabase `set local role almetia_agent` check at the `B19` merge gate | Blocking `B19` coding or deferring until post-merge | two-way | user R8 | ADR 0010 |
| D33 | tech | Require `expires_at` on grants (`90`-day default, `365`-day cap), block agent writes to `projects` and `learning_enrolments`, expose Document metadata without `source:read`, and log calls plus writes for `90` days | Non-expiring grants or writes-only audit | two-way | user R8 | ADR 0010 D1, D3 |
| D34 | tech | Ship browser `/oauth/authorize` consent with share preview in `B19`, and add shared citations plus `@modelcontextprotocol/sdk` client tests in `B20` | Deferring browser OAuth consent to `B20` | two-way | user R8 | ADR 0010 D2, D3 |
| D35 | tech | Require structured `evidence` on agent `recall` events, apply clear grades immediately, queue unclear grades in `pending_agent_reviews` on `/recall` (`30`-day expiry), and block agents on `recall.submitReview` | Queuing clear grades or mutating `review_events` | two-way | user R8 | ADR 0010 D4 |
| D36 | tech | Ship MCP `registerPrompt` recipes and Fumadocs guides in `B22` for a quiz game (`recall` or `reflect`) and podcast brief (`exposure`, zero FSRS change), proven by `test:e2e:pilot-m6` | Docs-only recipes with zero MCP prompts | two-way | user R8 | ADR 0008, ADR 0010 |

## Milestones

### M1 Saved links cache, sync and review stay correct, and the portal runs on a Geist kit

State. exited
Ticket. 1
Demo. A clipped link reaches `ready`, a review sent twice moves its card once, and each portal route renders on kit parts.

### M2 Projects and a Highlights library that puts passages first

State. exited
Ticket. 2
Demo. One Document sits in two Projects, a standalone Highlight sits in a third, and removing one membership keeps the others.

### M3 Capture into Projects and read offline on a phone

State. exited
Ticket. 3
Demo. On an iPhone, you share into a Project with no app launch, read offline, and see one anchored Highlight on the web.

### M4 Daily review runs Rediscover, Recall and Reflect, and notes cite Highlights

State. exited
Ticket. 4
Demo. A five-minute session mixes Rediscover and Recall offline, a replay moves once, and a Reflect answer becomes a Note that cites two Highlights.

### M5 A paying pilot reader finishes the whole loop

State. exited
Ticket. 5
Demo. A new reader signs up, imports Readwise, reads, reviews, exports a Project, starts a trial, and can delete the Space.

### M6 Agents read and write only the Projects that a grant names

State. now
Ticket. 6
Demo. A grant for one Project lists its due Highlights, and ids, search, related items and counts from other Projects show nothing.
Proof. `bun run test:e2e:pilot-m6`
Depends on. M5.
Blocks.
- B19 Project grants ship with the agent role, a share preview, audit and revocation (A19). Lane. a. Brief. B19.md. Ticket. 21.
- B20 MCP tools return cited, scoped results on verified clients (A20). Lane. a. Depends on. B19. Brief. B20.md. Ticket. 22.
- B21 Agents submit observed review results (A21). Lane. c. Depends on. B20. Brief. B21.md. Ticket. 23.
- B22 Game and podcast recipes run on verified clients (A23). Lane. c. Depends on. B21. Brief. B22.md. Ticket. 24.

### M7 Feeds, email, Telegram and YouTube land in Inbox, and digests go out

State. later
Ticket. 7
Demo. A feed entry, an email, a Telegram forward and a YouTube link each land in Inbox once, and a digest changes no review state.
Proof. `bun run test:e2e:pilot-m7`
Depends on. M5.
Blocks.
- B23 RSS, Atom and OPML feeds land in Inbox (A15). Lane. b. Brief. stub. Ticket. 25.
- B24 Email capture adds attachments, an allowlist and Project aliases (A16). Lane. b. Brief. stub. Ticket. 26.
- B25 A linked Telegram bot captures forwards (A17). Lane. b. Brief. stub. Ticket. 27.
- B26 YouTube links save with metadata and a permitted transcript path (A18). Lane. b. Brief. stub. Ticket. 28.
- B27 Digests follow preferences and change no learning state (A22). Lane. c. Brief. stub. Ticket. 29.

### M8 Gated channels pass their policy, cost and API checks

State. later
Ticket. 8
Demo. Each P2 channel ships with capability tests or closes with a written reason.
Depends on. M7.
Fog. WhatsApp cost and policy, iOS suggestion APIs, Google Play Books access, and routing quality.
Blocks.
- B28 WhatsApp capture after a policy and cost gate (A24). Lane. b. Brief. stub. Ticket. 30.
- B29 A spike on iOS direct share suggestions (A25). Lane. e. Brief. stub. Ticket. 31.
- B30 More book adapters with capability tests (A26). Lane. b. Brief. stub. Ticket. 32.
- B31 Semantic routing with sources and no auto-endorsement (A27). Lane. c. Depends on. B23, B20. Brief. stub. Ticket. 33.

## Not yet specified

- Hosted support for `set local role almetia_agent` is verified at the `B19` merge gate per `D32`.

## Premises

- Trigger.dev accepts task triggers from Fly `almetia-api`. Falsified if a triggered `document.cache_url` run does not show within 60 s.
- UI SDK 0.1.0-beta.13 covers each spec screen except the editor body. Falsified if a screen needs a control with no part.
- A Share Extension can queue in an App Group and finish with no host launch. Falsified if the B12 device test opens the app.
- Hosted Supabase PostgreSQL allows `set local role almetia_agent` under the API database role. Falsified if the `B19` merge-gate hosted check returns a permission error.

## Risks

- UI SDK is in beta. Pin both packages to one exact version and move them together with the kit tests.
- B01, B02 and B03 each add a migration. Merge them in that order, and rerun `schema:drift` and pgTAP after each merge.
- FK checks ignore RLS. B05, B06, B08, B13 and B19 use composite `(space_id, id)` keys, and pgTAP expects 23503 for a cross-Space row.
- The sketch lets a client write capture state, bind another Space token, or name another Space upload. B08, B16 and B19 test for 42501, 23503 and not found.
- A simulator does not prove device readiness. M3 and M4 also need a recorded walk on a physical iPhone.
- Live MCP client verification (Claude Desktop, Cursor, Windsurf, Codex CLI) stays at an owner gate at M6 exit alongside hosted Supabase migrations.

## Unresolved questions

None.
