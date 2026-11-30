# B01/S1 capture and cache contract

- [criterion:B01-TRANSPORT] Production API startup exits with code 1 when `TRIGGER_SECRET_KEY` is missing, and tests pass an explicit in-memory transport.
- [criterion:B01-GUARD] `guardTarget` and `fetchPage` refuse blocked IP ranges, non-HTTP schemes, changed DNS answers, redirects past 5, and bodies over 5 MB.
- [criterion:B01-SANITIZE] `sanitize` cleans every Snapshot write in fetch and import to remove scripts, iframes, `on*` attributes, and `javascript:` links.
- [criterion:B01-CANONICAL] `canonicalizeUrl` normalizes saved URLs idempotently, matches older rows with raw URLs, and maps two forms to one Document.
- [criterion:B01-CACHE] `cacheDocumentUrlTask` writes a Snapshot and sets `ready` or records `failed` with `fetch_error` and attempts, and `sweepStalled` fails stalled rows.
- [criterion:B01-RETRY] `documents.retryCache` resets a failed Document to `pending` with a new idempotency key, refuses `blocked_target`, and the portal shows the reason.
- [criterion:B01-PREFLIGHT] Deploy preflight makes sure that `TRIGGER_SECRET_KEY` and schema migrations exist before API deploy, and CI runs the ChangeProof gate.
