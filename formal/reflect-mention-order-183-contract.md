# Reflect Mention Order and Editor Append Determinism (#183)

## Criteria

- [criterion:BUG-183-1] Sequential `@` mentions and trailing text in `ReflectCard` and `MarkdownEditor` preserve `[HIGHLIGHT_1, HIGHLIGHT_2]` order and full body order without synthetic `(0, 0)` clicks collapsing JSDOM ProseMirror selection to offset 0 under parallel load, and `NoteEditor` appends keep text at the end of populated drafts.
