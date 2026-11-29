---
plan: almetia-v1
tier: programme
status: active
home: repo
tracker: none
delegate: off
checkpoints: report
owner-gates: [production merge, hosted migration, money, legal, accounts, secrets, client messages, destructive resets]
execute: none
reviewed: 2026-11-29
terms: [Space, Source, Document, Snapshot, Highlight, Recall Card, Review Log, Evergreen Note, Triage State, Brain State, Sync Cursor]
---

# Almetia replaces Readwise with a personal second brain across Web, Desktop, Mobile, and MCP

Almetia syncs Kindle reading and Highlights, caches saved links in the background for triage, and runs daily spaced recall. Four milestones keep the schema spine, daily personal use, offline mobile, and deep synthesis independently verifiable.

## Goal

Goal. Replace Readwise with Almetia (`almetia.com`, `@almetia/*`) for Kindle sync, background link caching, second-brain curation, and daily recall.
Decision. Can Almetia replace Readwise for daily reading, link triage, highlight recall, and second-brain retrieval across every client and MCP?
Done when. A Kindle sync, a cached link promoted to `evergreen`, a `ts-fsrs` review, and an MCP search all pass end to end.

## Scope

- In. Monorepo spine, `spaces` RLS with `pgvector`, Effect domain packages, and all-doors Hono API (`tRPC`, REST `/v1`, `/mcp`).
- In. Trigger.dev caching, Readwise import, Electron Kindle sync, Next.js 16 reader, `ts-fsrs` recall, Expo mobile app, and extra Sources.
- Out. Multi-user UI, shared Space invitations, Stripe billing UI, cloud-stored Amazon passwords, and public social Highlight feeds.

## Lanes

- a. Platform and API. Files. packages/supabase/, packages/db/, packages/schemas/, packages/runtime/, apps/api/.
- b. Ingestion and Desktop. Files. packages/connectors/, packages/domain-ingestion/, apps/tasks/, apps/desktop/.
- c. Recall, Brain, and Web. Files. packages/domain-recall/, packages/domain-retrieval/, packages/domain-ai/, packages/ui/, apps/app/.
- d. Mobile and Offline Sync. Files. packages/sqlite-sync/, apps/mobile/.

## Decisions

| # | Kind | Decision | Rejected | Door | Settled | Record |
|---|---|---|---|---|---|---|
| D1 | goal | Brand is Almetia (`almetia.com`, `@almetia/*`), built for personal use first with a future multi-tenant path | Multi-user SaaS UI on day one | one-way | user R1 | ADR 0001 D1 |
| D2 | tech | Every tenant table leads indexes and RLS with `space_id` via `private.space_ids_for_user()` returning `setof uuid` | Keying every table on `user_id` directly | one-way | user R1 | ADR 0001 D2 |
| D3 | tech | Effect orchestrates `packages/domain-*` and `packages/runtime`, and client apps never import Effect | Plain promises everywhere or Effect inside React clients | one-way | user R1 | ADR 0002 D1 |
| D4 | tech | Electron runs a thin native shell plus a loopback Hono and SQLite companion server and an isolated `persist:kindle` `BrowserWindow` | Server-side Amazon scraping or monolithic IPC logic | one-way | user R1 | ADR 0003 D1 |
| D5 | rule | Reading `reading_status` and second-brain `brain_status` are separate axes, and only `evergreen` Documents and Highlights enter default recall | Auto-enrolling every unread link into recall | one-way | user R1 | ADR 0004 D1 |
| D6 | goal | Milestone 1 includes a Readwise CSV and API JSON importer so existing Highlights enter Almetia immediately | Starting with an empty library | two-way | user R1 | plan |
| D7 | rule | Daily recall runs dual-track `ts-fsrs`: gentle passive Highlight review by default plus one-click AI-drafted Cloze and Q&A Recall Cards | Pure passive review only or mandatory active cards for all Highlights | two-way | user R1 | plan |
| D8 | tech | Deploy Next.js on Vercel, Hono on Fly.io, Supabase for Postgres and Auth, jobs on Trigger.dev Cloud, and LLMs via Vercel AI Gateway with `zeroDataRetention: true` | Single-VPS self-hosted Docker stack | two-way | user R1 | plan |
| D9 | tech | Toolchain uses Bun `catalog:`, Turborepo, `oxlint --deny-warnings`, `react-doctor`, `manypkg check`, `bun fmt`, and `lefthook` | Biome-only or pnpm | two-way | user R1 | plan |
| D10 | tech | Declarative SQL in `packages/supabase/supabase/schemas/` derives Drizzle types in `packages/db` guarded by `schema:drift` | Drizzle-first schema migrations | two-way | user R1 | plan |
| D11 | tech | Background URL caching runs `defuddle` first with Trigger.dev Playwright fallback and archives clean Markdown with rehosted images | Readability-only extraction | two-way | user R1 | plan |
| D12 | tech | Expo and Electron share `packages/sqlite-sync` with monotonic `sync_seq` delta pull and push endpoints | Separate mobile and desktop offline schemas | two-way | user R1 | plan |
| D13 | tech | Every capability ships on tRPC, REST `/v1`, and `/mcp` from one `.meta` registry and dispatches IDs-only Trigger.dev jobs | Hand-maintained separate routers or full-body job payloads | one-way | user R1 | ADR 0005 D1 |
| D14 | tech | Local stacks reserve port bases `3600` (apps) and `54920` (Supabase) to avoid sibling repository collisions | Default `3000` and `54321` ports | two-way | user R2 | plan |
| D15 | tech | `B02/S1` ships full OAuth2 endpoints alongside Supabase JWKS and PATs, plus bounded in-memory `hono-rate-limiter` with zero Redis | Deferring OAuth2 or adding Redis in M0 | two-way | user R2 | plan |

## Milestones

### M0 Monorepo spine, Space RLS, and all-doors API run green locally

State. now
Demo. A signed-in user calls `/trpc`, `/v1`, and `/mcp` on the local stack while `pgTAP` proves cross-Space isolation and door parity passes.
Proof. `bun run test && bun run parity:doors`
Depends on. None.
Target. 2026-12-06
Blocks.
- B01 Scaffold Turborepo, Bun catalog, declarative Space SQL with pgvector, derived Drizzle DB, and Effect runtime. Lane. a. Brief. B01.md.
- B02 Ship Hono API with tRPC v11, REST v1, stateless Streamable HTTP MCP, OAuth and PATs, and Trigger.dev v4 host. Lane. a. Depends on. B01. Brief. B02.md.

### M1 Daily personal use works across Web, Electron Kindle sync, link cache, recall, and MCP

State. next
Demo. You import Readwise data, sync Kindle through Electron, cache and promote a link, complete a `ts-fsrs` review, and search via MCP.
Proof. `bun run test:e2e:m1`
Depends on. M0.
Target. 2026-12-20
Blocks.
- B03 Ship Readwise importer and Trigger.dev URL background caching with defuddle, Playwright fallback, image archival, and AI SDK v7 enrichment. Lane. b. Depends on. B02. Brief. stub.
- B04 Ship Next.js 16 web app with UI SDK, Triage Queue, Markdown Reader with highlighting, and evergreen promotion. Lane. c. Depends on. B02, B03. Brief. stub.
- B05 Ship dual-track ts-fsrs recall engine, hybrid FTS and pgvector RRF retrieval, and second-brain MCP tools. Lane. c. Depends on. B03, B04. Brief. stub.
- B06 Ship Electron desktop app with local companion server, sqlite-sync, isolated Kindle Cloud sync, and USB My Clippings watcher. Lane. b. Depends on. B02, B03. Brief. stub.

### M2 Expo mobile app adds one-tap link sharing, offline reading, and a daily recall widget

State. later
Demo. You share a link from mobile Safari, read the cached Snapshot offline on Expo, save a Highlight, and view a Recall Card widget.
Depends on. M1.
Fog. Apple Developer App Group provisioning for iOS Share Extension, local offline media eviction cap, and push notification cadence.

### M3 Deep second brain adds live related Highlights, Ghostreader cards, and extra Sources

State. later
Demo. Reading a Document shows related Kindle Highlights in the margin, Ghostreader renders `@json-render/react` cards, and Apple Books, Kobo, and newsletters sync.
Depends on. M2.
Fog. Graph visualization library, Kobo and Apple Books SQLite schema edge cases, YouTube transcript fallback, and future shared Space invitations.

## Not yet specified

- Electron SQLite driver choice between Node built-in `node:sqlite` and `better-sqlite3` under Bun and `electron-builder` packaging.
- Expo iOS Share Extension App Group identifier and EAS project binding.
- Inbound newsletter domain DNS records (`inbox.almetia.com`) and Resend webhook secret.

## Premises

- Amazon keeps `read.amazon.com/notebook` reachable from a standard interactive Electron Chromium session. Falsified if Amazon blocks Chromium webviews behind non-solvable challenges, forcing USB `My Clippings.txt` as the primary path.
- Verisign RDAP 404 on `almetia.com` holds until registrar purchase completes. Falsified if `almetia.com` registers before purchase.

## Risks

- Amazon DOM shifts can break Kindle Cloud selectors in `packages/connectors`. Guard with recorded HTML fixture tests and keep USB `My Clippings.txt` import active.
- Paywalled or script-heavy pages can return empty bodies from `fetch` plus `defuddle`. Mitigate with Trigger.dev Playwright fallback and later desktop-session fetch.
- Scope across four clients can delay daily use. Enforce vertical slices so M1 reaches daily personal use before Expo mobile starts.

## Unresolved questions

1. Use `node:sqlite` in Electron before falling back to `better-sqlite3`? Recommended. Prototype `node:sqlite` with Drizzle in B06 first, because zero native C++ rebuilds avoid `electron-builder` failures in Bun monorepos (principle `foundational-thinking`). Rejected. Defaulting to `better-sqlite3` immediately, which adds `node-gyp` rebuild friction on every Electron upgrade. Binds. B06. Decide by. M1.
