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
reviewed: 2026-12-03
terms: [Space, Source, Document, Snapshot, Highlight, Standalone Highlight, Project, Project Membership, Capture Event, Recall Card, Review Log, Review Event, Learning Enrolment, Agent Grant, Evergreen Note, Triage State, Brain State, Sync Cursor]
supersedes: almetia-v1
---

# Almetia becomes a pilot-ready commonplace book with Projects, Highlights, daily review and scoped agents

The product spec adds Projects, standalone Highlights, capture, review modes, notes, export and agent grants to the finished `almetia-v1`.
M1 to M5 reach the paid pilot. M6 and M7 add P1 agents and channels. M8 settles the P2 gates, adapters, and non-endorsing semantic routing.
Each portal, site and clipper screen moves to a Geist kit built from UI SDK parts.

## Context

- Projects, standalone Highlights, capture events, review modes, agent grants, export and Space deletion do not exist.
- Saved links never cache, `sync.pull` can skip rows, a replayed review moves FSRS twice, and the fetcher has no SSRF guard.
- 3 of 7 `packages/ui` parts wrap UI SDK, no Geist token exists, and UI SDK has no React Native support.
- This map is spec ticket A01. See branches `research/almetia-pilot-ui-sdk-geist` and `sketch/almetia-pilot`.

## Goal

Goal. A pilot reader saves, reads offline, highlights, reviews and exports knowledge in Projects on web, desktop, iOS and MCP.
Decision. Do 7 of 10 pilot readers finish the loop, 6 return in three weeks, and 4 pay, so that Almetia launches in public?
Done when. `bun run test:e2e:pilot` passes 5 of 5 journey stages, from a share into a Project to a Markdown export. Today 5 of 5 pass on `main` (M1 to M7 exited, with `test:e2e:pilot-m6` and `test:e2e:pilot-m7` green and hosted M6/M7 live). M8 now closes `B28` at its policy/cost gate and ships `B29`, `B30`, and `B31`.

## Scope

- In. Spec tickets A02 to A14 (P0) in M1 to M5, and A15 to A23 (P1) in M6 and M7. M8 covers A24 to A27 (P2), closing `B28` with ADR `0013` D1 and shipping `B29` to `B31`.
- In. The defects that break the core loop, and the Geist kit on UI SDK for each screen.
- Out. Shared Spaces, collaboration, graph views, a podcast studio, a game engine, general AI chat and social feeds.
- Out. Android before pilot demand, pilot recruiting, launch marketing, WhatsApp (`B28`), iOS `INSendMessageIntent`, and Google Drive `drive.readonly` (ADR `0013`).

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
| D32 | | Graduated to ADR 0010 D1 | | | | |
| D33 | | Graduated to ADR 0010 D3 | | | | |
| D34 | | Graduated to ADR 0010 D2 | | | | |
| D35 | | Graduated to ADR 0010 D4 | | | | |
| D36 | | Graduated to ADR 0008 D1 | | | | |
| D37 | decision | Keep hosted `supabase db push` manual at the owner gate, exit M6, and ship M7 (`B23` to `B27`) sequentially through Merge Queue under `delegate: on` | Pushing production migrations automatically or stopping before `B23` | two-way | user R9 | plan |
| D38 | | Graduated to ADR 0012 D1 | | | | |
| D39 | | Graduated to ADR 0012 D2 | | | | |
| D40 | | Graduated to ADR 0012 D3 | | | | |
| D41 | | Graduated to ADR 0012 D3 | | | | |
| D42 | | Graduated to ADR 0012 D4 | | | | |
| D43 | decision | Close `B28` (`#30`) WhatsApp capture with a written policy and cost gate reason in ADR `0013` D1 and reopen only on paid user demand | Shipping a disabled WhatsApp webhook scaffold with no pilot demand | two-way | user R10 | ADR 0013 D1 |
| D44 | tech | Close iOS top-row `INSendMessageIntent` suggestions in ADR `0013` D2 for App Store rejection risk, and ship `B29` recent-Project quick picks plus passage Project routing in `ShareExtensionView.swift` | Donating `INSendMessageIntent` contacts or skipping passage Project selection | two-way | user R10 | ADR 0013 D2 |
| D45 | tech | Decline Google Drive `drive.readonly` OAuth for CASA audit cost, and ship `B30` with Play Books Note files (`.docx`, `.html`, `.md`), Pocket, Instapaper, Desktop Apple Books and Kobo SQLite scanners, portal `/import` tabs, and a shared fixture capability harness | Paying annual CASA audit fees or leaving Desktop SQLite and B16 deferred exports unbuilt | two-way | user R10 | ADR 0013 D3 |
| D46 | tech | Compute `B31` semantic routing on demand from `public.chunks` and `project_items` with cited matching Project sources, store dismissals in `public.project_routing_dismissals`, confirm via explicit `projects.addItems` with zero auto-endorsement, expose across 3 doors, and add Portal Inbox, Reader, and Project cards | Background Trigger.dev suggestion jobs or auto-endorsing Inbox items | two-way | user R10 | ADR 0013 D4 |
| D47 | decision | Exit M7, promote M8 to `now`, close `#30`, merge the M8 plan PR, execute `B29` to `B31` sequentially through Merge Queue under `delegate: on`, and stop at M8 exit before deleting `docs/plans/almetia-pilot/` | Deleting the programme plan without owner sign-off or pausing before M8 code | two-way | user R10 | plan |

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

State. exited
Ticket. 6
Demo. A grant for one Project lists its due Highlights, and ids, search, related items and counts from other Projects show nothing.

### M7 Feeds, email, Telegram and YouTube land in Inbox, and digests go out

State. exited
Ticket. 7
Demo. A feed entry, an email, a Telegram forward and a YouTube link each land in Inbox once, and a digest changes no review state.

### M8 Gated channels pass their policy, cost and API checks

State. now
Ticket. 8
Demo. Each P2 channel ships with capability tests or closes with a written reason.
Proof. `bun run test:e2e:pilot-m8`
Depends on. M7.
Blocks.
- B28 WhatsApp capture closed at policy and cost gate (A24, ADR 0013 D1). Lane. b. Brief. done. Ticket. 30.
- B29 Safe iOS Share Extension recent-Project quick picks and passage Project routing after closing `INSendMessageIntent` (A25). Lane. e. Brief. B29.md. Ticket. 31.
- B30 Zero-CASA book and highlight adapters, Desktop SQLite scanners, and shared capability tests (A26). Lane. b. Depends on. B29. Brief. B30.md. Ticket. 32.
- B31 On-demand semantic Project routing with cited sources, zero auto-endorsement, and M8 E2E proof (A27). Lane. c. Depends on. B30. Brief. B31.md. Ticket. 33.

## Not yet specified

- Hosted `supabase db push` for M8 migrations (`B30` check constraints and `B31` `public.project_routing_dismissals`) and final programme plan cleanup (`docs/plans/almetia-pilot/` deletion) stay at the owner gate.

## Premises

- Trigger.dev accepts task triggers from Fly `almetia-api`. Falsified if a triggered `document.cache_url` run does not show within 60 s.
- UI SDK 0.1.0-beta.13 covers each spec screen except the editor body. Falsified if a screen needs a control with no part.
- A Share Extension can queue in an App Group and finish with no host launch. Falsified if the B12 device test opens the app.
- Hosted Supabase PostgreSQL allows `set local role almetia_agent` under the API database role. Falsified if the `B19` merge-gate hosted check returns a permission error.

## Risks

- UI SDK is in beta. Pin both packages to one exact version and move them together with the kit tests.
- B01, B02, B03, B30 and B31 add migrations. Merge them in order, and rerun `schema:drift` and pgTAP after each merge.
- FK checks ignore RLS. B05, B06, B08, B13, B19 and B31 use composite `(space_id, id)` keys, and pgTAP expects 23503 for a cross-Space row.
- A simulator does not prove device readiness. M3, M4, and B29 iOS Share Extension changes need Xcode/TestFlight verification on an iPhone before public release.
- Bounded `.docx` extraction in `B30` must enforce the same `20 MB` decompressed cap, entry cap, and zip-traversal guards as `B24` attachments.
- `B31` semantic routing must never expose ungranted Projects or unassigned Inbox items to `almetia_agent`, and must never alter `reading_status`, `brain_status`, or FSRS state.

## Unresolved questions

None.
