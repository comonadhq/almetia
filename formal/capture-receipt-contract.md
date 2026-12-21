# Find a saved passage after a disconnect

A Capture Event identifies one request. A browser queue entry identifies the work that remains on this device.
The extension uses the returned Document and Highlight IDs to open the passage. Two passages can have identical text.

## Acceptance checks

- [criterion:RESULT] Save a page, a linked passage and a Standalone Highlight. Open the exact link for a Project, an Inbox fallback and a duplicate.
- [criterion:RETRY] Lose a reply and retry only the unfinished step. Keep one Capture Event for each request. Preserve drafts on rejection.
- [criterion:ISOLATION] Switch tabs or Spaces during a save. Reject stale results. Keep the original queue entry with its owner.
- [criterion:SHORTCUT] Open Save in a live or recreated desktop window. Escape returns focus. Choose either destination. Keep Kindle separate.
- [criterion:ACCESSIBLE] Use a keyboard, narrow view, large text and reduced motion in both themes. Announce each result once.
- [criterion:CONTINUE] Clip a passage, change learning offline and sync. The web and a permitted assistant show the same passage. Deny a second client.

## Recover the original request

The browser submits the page once with its key. It reads progress by Capture Event ID.
A video can have a Document ID before extraction finishes. A failed copy offers Retry. A discarded copy stops.

A repeated page can still have a new passage. Only the Highlight response determines whether the passage already exists.

The queue records a successful transcript before it sends the Highlight.
After a lost reply, it repeats the unfinished request with its original key.
Overlapping requests with the same key share one save in that Space.
If the popup loses the worker reply, the worker finds the entry or recent result by key in the original Space.
It does not read a changed page or upload the images again.
After a failed local receipt write, it repeats only the local write.
The tests compare the result, first error and order of calls before and after a simulated commit.

Only the original host and Space can see queued work. Recovery of an unknown Space requires the same token or a previously confirmed Space.
The browser stops after eight automatic checks of the Space or copy. The reader can try again.

A change of Space hides the other queue. Disconnect removes queued work, recent results and the connection together.
The browser then deletes each page copy. It reports any copies that remain. Reconnection cannot resume those saves.
The browser keeps up to 20 recent results across connections. A receipt excludes text, notes and credentials.

The reader can restore a failed passage on its original page. An existing draft stays intact.

## Follow the passage

The Chromium journey clips a page into a Project. It reads the exact link after a reload and tests an offline page.
The mobile sync client opens the same Highlight in SQLite. The test checks for zero enrolments and cards.

After explicit practice, the client queues its removal offline. Sync retires the card and preserves the passage.
An approved MCP client reads the same citation. The web Reader opens that passage.

A separate test closes and reopens the phone store before sync.
It gives each of two clients a different Project with the same quotation. Both find their own source.
The test compares Highlight IDs, links, attribution, enrolment and both cards before and after sync.
The share, feed and import tests also check replay and identity.

## Model and limits

[CaptureReceipt](CaptureReceipt.tla) uses two Spaces, two tabs and two possible IDs for identical text.
One original owner submits one page or passage. A second tab can replace the visible draft.
A missing reply and a failed history write can occur after the server commit.
The server counts a second passage only if the retry uses a different key.

Two checks represent the polling limit. One explicit retry starts another bounded round.
The shortcut model covers two presses before or after readiness, one dialog and Escape.

The model checks safety. It cannot guarantee delivery, browser storage availability or operating system shortcut registration.
Electron tests invoke the registered callback. Chromium tests use a local API, disposable data and a test extension identity.
The mobile client uses SQLite. These checks exclude physical devices, external assistant accounts and store publication.

Run `astack check spec-drift formal/capture-receipt-links.json` for the [coverage map](capture-receipt-links.json).
Run `bun test --isolate apps/extension/src/ apps/desktop/src/ apps/app/src/test/app-shell.test.tsx tooling/e2e/pilot-m6/mcp-client.test.ts`.
Build the extension before `bun run test:e2e:ui tooling/e2e/ui-smoke-experience-m3.spec.ts`.
