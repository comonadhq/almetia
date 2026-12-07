# B04 web Markdown and WYSIWYG contract

This contract defines the acceptance criteria for `<MarkdownContent>`, `<MarkdownEditor>`, portal Markdown wiring, and zero-drift Web Reader inline style spans.

- [criterion:B04-CONTENT-1] `<MarkdownContent>` allows valid `almetia://<type>/<uuid>`, `http:`, `https:`, `mailto:`, and safe fragments, blocks `//`, `javascript:`, `data:`, `vbscript:`, and remote images (`D3`), and uses zero `dangerouslySetInnerHTML`.
- [criterion:B04-EDITOR-1] `<MarkdownEditor>` passes the B15 corpus, skips no-op writes, opens lossy Markdown in raw mode with a status notice, preserves rapid controlled keystrokes, guards `@` inside code, and supports `Mod-Enter` and single-step undo.
- [criterion:B04-EDIT-1] Notes, `ReflectCard`, Project descriptions, and Highlight reflection notes edit in WYSIWYG mode by default, while verbatim Highlight passages and raw import inputs stay plain text.
- [criterion:B04-RENDER-1] Read-only portal Markdown views render formatted Markdown while `reader-text.ts` and `reader-anchors.ts` keep Web Reader UTF-16 DOM selection offsets byte-identical across inline styles, emoji, Highlight, and Find marks.
