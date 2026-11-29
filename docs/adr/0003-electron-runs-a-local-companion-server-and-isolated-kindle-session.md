# 0003. Electron runs a local companion server and an isolated Kindle session

Status: Accepted
Date: 2026-11-29
Supersedes: none
Amends: none

## Context

Amazon provides no public API for Kindle highlights. Scraping `read.amazon.com/notebook` from a cloud server breaks on MFA, passkeys, and bot challenges, and forces the backend to store user Amazon credentials. At the same time, Electron must support offline reading, USB `My Clippings.txt` import for sideloaded books, and future macOS Apple Books and Kobo SQLite sync while sharing UI with the web app.

## Decisions

### D1. Electron isolates native OS work from a local loopback companion server

The Electron main process manages only native surfaces: window lifecycle, global quick-capture shortcut, USB Kindle watcher, and an isolated `BrowserWindow` (`persist:kindle`) for interactive `read.amazon.com/notebook` login and delta extraction. A local loopback Hono and SQLite companion server on `127.0.0.1` with a per-launch bearer token owns offline reads, local mutation queuing, and delta sync to the remote API.

### D2. Zero Amazon credentials leave the user device

Amazon session cookies live exclusively inside Electron's local `persist:kindle` partition. Only normalized Document and Highlight deltas upload to the remote Almetia API.

## Domain and effects

Terms. Source, Document, Highlight, Sync Cursor

```domain
context Ingestion
agg  KindleSync @ apps/desktop/src/main/kindle-sync.ts: SyncState
inv  KS1 KindleSync: re-syncing a book never duplicates or overwrites user highlight notes
cap  KindleSession [network] @ apps/desktop/src/main/kindle-window.ts: fetchNotebook(read)
cap  LocalFs [fs-read] @ apps/desktop/src/main/clippings-watcher.ts: readClippings(read)
step syncKindleDeltas : SyncCursor -> Eff<KindleSession.fetchNotebook, SyncError, HighlightDelta[]>
step importClippingsFile : string -> Eff<LocalFs.readClippings, ParseError, HighlightDelta[]>
law  L1 KS1 repeated sync produces identical highlight rows by content_hash   check: prop kindle-sync-idempotent
rung R3
```

## Consequences

Kindle Cloud authentication handles MFA and CAPTCHAs natively without server-side credential risk, sideloaded books sync cleanly via USB, and the Electron renderer speaks the same tRPC contract offline and online. Amazon DOM changes still require maintaining selectors in `packages/connectors`, guarded by recorded HTML fixture tests.

## Alternatives considered

- Run a headless Playwright scraper on the cloud backend with stored Amazon cookies. Rejected because of credential exposure, IP blocks, and frequent MFA breakage.
- Put all database queries and business logic directly in Electron IPC handlers. Rejected because it duplicates backend logic and diverges from the web transport contract.
