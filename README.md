![Almetia](github.png)

<p align="center">
  <h1 align="center"><b>Almetia</b></h1>
  <p align="center">
    Read deliberately. Keep what lasts.
    <br />
    Personal reading inbox, highlight recall, and Evergreen Second Brain across Web, Desktop, Mobile, and MCP.
    <br />
    <br />
    <a href="https://almetia.com">Website</a>
    ·
    <a href="https://app.almetia.com">Portal</a>
    ·
    <a href="https://api.almetia.com/v1/openapi.json">OpenAPI</a>
    ·
    <a href="https://github.com/comonadhq/almetia/issues">Issues</a>
  </p>
</p>

<p align="center">
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-AGPL--3.0-111111?style=for-the-badge" alt="License: AGPL-3.0" />
  </a>
  <a href="https://supabase.com">
    <img src="https://img.shields.io/badge/Supabase-3ECF8E?style=for-the-badge&logo=supabase&logoColor=white" alt="Supabase" />
  </a>
  <a href="https://bun.sh">
    <img src="https://img.shields.io/badge/Bun-000000?style=for-the-badge&logo=bun&logoColor=white" alt="Bun" />
  </a>
  <a href="https://www.typescriptlang.org">
    <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  </a>
</p>

## About Almetia

Almetia is a personal commonplace book, reading inbox, and spaced-repetition Second Brain built for readers who want their archive to stay calm, private, and durable. It models every Document across independent reading triage (`reading_status`) and long-term knowledge curation (`brain_status`) axes so unread links never pollute recall or AI search.

Every Space is tenant-isolated with PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`), runs with zero third-party behavioral trackers, routes AI enrichment with `zeroDataRetention: true`, and exports losslessly as Markdown plus a structured `manifest.json` archive at any time.

## Features

**Two-Axis Reading & Curation**: Separates `reading_status` (`inbox`, `later`, `archived`, `discarded`) from `brain_status` (`none`, `reference`, `evergreen`) so your daily reading queue stays fast while your Second Brain stays clean.<br/>
**Multi-Source Capture & Import**: Saves web links with background `Defuddle` extraction and immutable Snapshots, routes forwarded newsletters via `inbox.almetia.com`, clips from Chrome, shares from iOS, and imports Kindle USB/Cloud, Readwise CSV/API, Kobo, and Apple Books.<br/>
**Highlights & Topical Projects**: Keeps document-anchored and Standalone Highlights with provenance, reflection notes, and optional `Projects` that group Documents, Highlights, and Notes without mutating triage or learning state.<br/>
**Daily Review & Dual-Track FSRS**: Runs structured five-minute Rediscover, Recall (Cloze and Q&A scheduled with `ts-fsrs`), and Reflect sessions with explicit `Learning Enrolment` and per-Project pause controls.<br/>
**Evergreen Notes & Hybrid Search**: Writes canonical Markdown Notes with typed `@` mentions and backlinks, searchable through PostgreSQL full-text search combined with `pgvector` embeddings via Reciprocal Rank Fusion.<br/>
**Offline-First Desktop & Mobile**: Syncs deltas in commit order (`sync_seq`, `sync_xid`) to local SQLite on Expo iOS (with Share Extension and SwiftUI Daily Recall widget) and Electron Desktop (with an isolated local Kindle session so Amazon credentials never touch cloud servers).<br/>
**Three Open Doors (`tRPC`, REST `/v1`, MCP `/mcp`)**: Registers every capability once and exposes it across typed tRPC, OpenAPI 3.1 REST, and stateless Streamable HTTP MCP with Personal Access Tokens, OAuth2 PKCE, and Project-scoped Agent Grants.<br/>
**Lossless Export & Restore**: Downloads your full Space or any single Project as readable Markdown plus a lossless `manifest.json` ZIP archive, and restores atomically inside one transaction with IDs intact.<br/>

## Get Started

### Prerequisites

- [Bun](https://bun.sh) `1.4.4+`
- [Node.js](https://nodejs.org) `>= 22.22.0`
- [Docker](https://www.docker.com) and [Supabase CLI](https://supabase.com/docs/guides/cli) for local PostgreSQL, `pgvector`, and Auth

### Local Development

```bash
git clone https://github.com/comonadhq/almetia.git
cd almetia
cp .env.example .env
bun install
bun run supabase:start
bun run dev
```

### Verification Commands

```bash
bun run lint
bun run typecheck
bun run test
bun run test:e2e:ui
```

### Local Ports

Almetia reserves port bases `3600` (apps) and `54920` (Supabase) to avoid collisions with sibling repositories.

| Service                             | Port                                  |
| ----------------------------------- | ------------------------------------- |
| Marketing site (`apps/web`)         | `3600`                                |
| Web portal (`apps/app`)             | `3601`                                |
| Hono API (`apps/api`)               | `3602`                                |
| Docs site (`apps/docs`)             | `3603`                                |
| Supabase shadow / API / DB / Studio | `54920` / `54921` / `54922` / `54923` |
| Mailpit UI / SMTP                   | `54924` / `54925`                     |

## App Architecture

- Monorepo (Turborepo)
- Bun
- TypeScript
- React 19 & Next.js 16
- Hono & tRPC
- Effect (domain & runtime packages only)
- Supabase (PostgreSQL, pgvector, Auth, RLS)
- Drizzle ORM
- Tailwind CSS v4, Geist & `@ui-sdk/react`
- Electron (Desktop companion & local Kindle sync)
- Expo & React Native (iOS offline client & SwiftUI widget)
- Fumadocs (Documentation)
- `ts-fsrs` (Spaced repetition)

### Workspace Layout

| Path                               | Responsibility                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| `apps/app`                         | Authenticated web portal (`app.almetia.com`)                                  |
| `apps/web`                         | Marketing site (`almetia.com`)                                                |
| `apps/api`                         | Hono server exposing tRPC, OpenAPI 3.1 REST `/v1`, and MCP `/mcp`             |
| `apps/tasks`                       | Trigger.dev v4 background workers (IDs-only payloads)                         |
| `apps/desktop`                     | Electron companion shell, Kindle USB watcher, and isolated local Kindle sync  |
| `apps/mobile`                      | Offline-first Expo iOS client, Share Extension, and Daily Recall widget       |
| `apps/extension`                   | Chrome web clipper extension                                                  |
| `apps/docs`                        | Fumadocs documentation site                                                   |
| `packages/ui`                      | Shared Geist + `@ui-sdk/react` component library and design tokens            |
| `packages/domain-*`                | Core Effect & pure domain modules (`ingestion`, `recall`, `retrieval`, `ai`)  |
| `packages/supabase`, `packages/db` | Declarative PostgreSQL schemas, RLS policies, pgTAP tests, and Drizzle client |
| `packages/schemas`                 | Shared Zod contracts across all apps and doors                                |
| `packages/connectors`              | Kindle, Readwise, Kobo, Apple Books, and newsletter parsers                   |
| `packages/sqlite-sync`             | Commit-ordered local SQLite delta sync engine and offline outbox              |

### Hosting

- **Supabase** (PostgreSQL, `pgvector`, Auth, backups)
- **Fly.io** (Hono API at `api.almetia.com`)
- **Vercel** (Web portal, marketing site, docs)
- **Cloudflare** (DNS)

### Services

- **Trigger.dev v4** (Background caching and enrichment jobs)
- **Vercel AI Gateway** (LLM enrichment and embeddings with `zeroDataRetention: true`)
- **Resend** (Transactional sign-in email and inbound newsletter receiving)
- **Stripe** (Subscriptions and Customer Portal)
- **GitHub Actions** (Sharded CI, Playwright axe smoke, pgTAP, and formal ChangeProof verification)

### Documentation

- [CONTEXT.md](./CONTEXT.md): Domain glossary and bounded contexts.
- [docs/adr/README.md](./docs/adr/README.md): Architecture Decision Records (`ADR 0001`–`0011`).
- [docs/plans/almetia-pilot/index.md](./docs/plans/almetia-pilot/index.md): Pilot programme plan and milestones.

## License

This project is licensed under the **[AGPL-3.0](./LICENSE)** (`GNU Affero General Public License v3.0`).

### Commercial Use

For commercial licensing inquiries or custom deployments, contact Comonad at [support@comonad.co.uk](mailto:support@comonad.co.uk).

By using this software, you agree to the terms of the license.
