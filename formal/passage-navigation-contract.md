# Saved passages and the route back

Open a visible Highlight at its anchor. When the Document is unavailable, show the stored words and attribution.
A result row has its own identity even when two matches lead to the same Document.
Keep the query, filters, selected row and scroll position in the current tab.
A Note with unsaved text opens a citation in a new tab so the original tab keeps the draft.

An unchanged retry uses the original capture key. Show the existing Document or Highlight after a duplicate.
Keep direct Project membership independent of membership through a Document. A citation or membership change never starts practice.

The passage model uses two rows, an optional parent and one retry. Browser tests cover focus, filters and the actual reading position.

## Acceptance checks

- [criterion:SAVE] Open the actual stored link or Highlight after capture. Keep the draft on failure and the same key on retry.
- [criterion:OPEN] Open a linked or standalone passage for reading. Preserve purposeful Edit and handle unavailable content.
- [criterion:RETURN] Restore the exact search row, query, filters and position. Reject unsafe return destinations.
- [criterion:NOTE] Start an Evergreen Note from a saved passage, cancel without a write, or save and follow the citation both ways.
- [criterion:PROJECT] Add a passage to a Project. Distinguish direct and inherited membership. Opening a passage never changes its learning state.
