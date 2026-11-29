# Almetia

Almetia is a personal reading, highlight recall, and second-brain system built around spaces, background-cached documents, highlights, and spaced repetition.

## Contexts

```domain
context Platform : packages/supabase/**, packages/db/**, packages/schemas/**, packages/runtime/**, apps/api/**
context Ingestion : packages/connectors/**, packages/domain-ingestion/**, apps/tasks/**, apps/desktop/**
context Recall : packages/domain-recall/**
context Brain : packages/domain-retrieval/**, packages/domain-ai/**, packages/sqlite-sync/**
context Surface : packages/ui/**, apps/app/**, apps/mobile/**
pure packages/schemas/**
pure packages/domain-recall/**
```

## Language

**Space**:
The single tenant boundary owned by one user, created automatically at sign-up, that owns all reading, highlight, recall, and note records.
_Avoid_: Team, organisation, workspace, account
_Code_: `spaces`

**Source**:
An external or local origin that supplies documents and highlights into a Space, such as Kindle Cloud, Kindle USB clippings, Readwise export, or a web link.
_Avoid_: Integration, connector config, provider
_Code_: `sources`

**Document**:
A unified container for one book, cached web article, PDF, EPUB, or transcript inside a Space.
_Avoid_: Item, bookmark, article, book record
_Code_: `documents`

**Snapshot**:
An immutable archived copy of a Document's extracted Markdown, sanitized HTML, and rehosted media assets stored to prevent link rot.
_Avoid_: Cache blob, page archive, raw body
_Code_: `document_snapshots`

**Highlight**:
A passage captured from a Document together with its passage anchor, content hash, optional note, and tags.
_Avoid_: Clipping, excerpt, quote, annotation
_Code_: `highlights`

**Recall Card**:
A schedulable unit governed by FSRS memory parameters in either passive resurface mode or active Cloze and Q&A mode.
_Avoid_: Flashcard, prompt, review item
_Code_: `recall_cards`

**Review Log**:
An immutable record of one recall grading event used to audit schedule changes and tune FSRS weights.
_Avoid_: Review history, attempt
_Code_: `review_logs`

**Evergreen Note**:
A user-authored Markdown synthesis note inside a Space that links to Documents, Highlights, and other Evergreen Notes.
_Avoid_: Memo, wiki page, scratchpad
_Code_: `notes`

**Triage State**:
The reading queue position of a Document (`inbox`, `later`, `archived`, or `discarded`), separate from second-brain curation.
_Avoid_: Folder, bucket, queue status
_Code_: `reading_status`

**Brain State**:
The second-brain curation tier of a Document (`none`, `reference`, or `evergreen`) that controls recall inclusion and default AI retrieval scope.
_Avoid_: Library tier, retention tier
_Code_: `brain_status`

**Sync Cursor**:
A monotonic per-Space sequence number attached to every synced record so Expo and Electron pull exact deltas without clock drift.
_Avoid_: Watermark, checkpoint timestamp
_Code_: `sync_seq`
