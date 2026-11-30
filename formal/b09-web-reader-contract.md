# B09 Web Reader contract

This contract defines the acceptance criteria for the shared Markdown plain-text projection, anchored Highlight persistence across split marks and repeated passages, deterministic Snapshot re-anchoring, reading progress sync across three doors, and Playwright axe verification.

- [criterion:B09-ANCHOR-1] Shared Markdown projection across headings, links, lists, code, and emoji keeps `plainText.slice(startOffset, endOffset) === exact` across split `<mark>` nodes, avoids lone UTF-16 surrogates, and separates repeated passages via `offset:<startOffset>`.
- [criterion:B09-REANCHOR-1] Edited Snapshots with repeated matches resolve deterministically by prefix and suffix score with nearest-offset tie-breaker to `"reanchored"`, or fall back to `"unanchored"` with visible badges and zero crashes.
- [criterion:B09-PROGRESS-1] `documents.updateProgress` persists finite `0..1` progress across REST, tRPC, and MCP under `documents:write`, `documents.get` returns `readingProgress`, `sanitizedHtml`, `contentHash`, `syncSeq`, and `syncXid`, and invalid or deleted calls return `400` or `404`.
- [criterion:B09-UI-1] `/documents/[id]` restores saved progress before arming scroll writes, guards short Documents against `0` or `NaN`, cancels pending timers on route switch, and iterates every Find match across the Document over `/trpc` only.
- [criterion:B09-AXE-1] Playwright light and dark runs at 1440 px and 375 px verify preferences, Find bar, selection-to-Highlight popover, re-anchor badges, zero left accent borders, zero raw controls, zero `/v1` calls, and zero serious axe violations.
