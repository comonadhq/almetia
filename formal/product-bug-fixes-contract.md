# Product Bug Fixes Contract (#152, #155, #157, #161)

- [criterion:BUG-152-1] Signed-in portal requests to `/login` with a safe `next` query return HTTP 307 with an absolute same-origin `Location` URL and preserve refreshed auth cookies without throwing `TypeError: Invalid URL`.
- [criterion:BUG-155-1] `projectMarkdownToReaderText` classifies headings, ordered lists, unordered lists, and fenced code blocks containing `U+2028` or `U+2029` without falling through to paragraph mode or hanging.
- [criterion:BUG-161-1] `projectMarkdownToReaderText` parses unordered, ordered, tight, tab-indented, and bare list-item fenced code blocks without treating their closing fence as a new code block opener and keeps legacy `7397a2a` Highlight anchors resolving.
- [criterion:BUG-161-2] `rewriteMarkdownPreservingParity` rewrites images after list-item fenced code blocks with `paritySkippedCount: 0` while preserving Reader projection parity.
- [criterion:BUG-157-1] `ReaderSurface` defers `selectionchange` capture during primary mouse or pen drags, mounts `[data-slot="selection-highlight-popover"]` out of document flow (`fixed`), and preserves immediate keyboard, touch, and programmatic selection.
- [criterion:BUG-157-2] Real Chromium mouse-drag selection on multi-paragraph prose keeps `[data-slot="reader-prose"]` top offset stationary (`<= 0.5px`) before, during, and after drag and saves the exact dragged UTF-16 anchor text.
