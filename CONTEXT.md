# Almetia

Almetia is a personal reading, highlight recall, and second-brain system built around spaces, background-cached documents, highlights, and spaced repetition.

## Contexts

```domain
context Platform : packages/supabase/**, packages/db/**, packages/schemas/**, packages/runtime/**, apps/api/**
context Ingestion : packages/connectors/**, packages/domain-ingestion/**, apps/tasks/**, apps/desktop/**
context Recall : packages/domain-recall/**
context Brain : packages/domain-retrieval/**, packages/domain-ai/**, packages/sqlite-sync/**
context Surface : packages/ui/**, apps/app/**, apps/mobile/**, apps/extension/**
pure packages/schemas/**
pure packages/domain-recall/**
```

## Language

**Space**:
The single tenant boundary owned by one user, created automatically at sign-up, that owns all reading, highlight, recall, and note records.
_Avoid_: Team, organisation, workspace, account
_Code_: `spaces`

**Source**:
An external or local origin that supplies Documents and Highlights into a Space, such as Kindle Cloud, Kindle USB, Readwise, or a web link.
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
A passage from a Document or saved alone, with its anchor or provenance, content hash, and optional note.
_Avoid_: Clipping, excerpt, quote, annotation
_Code_: `highlights`

**Standalone Highlight**:
A Highlight with no Document that keeps its verbatim passage, a provenance status, and optional attribution to a person, work, URL, or locator.
_Avoid_: Quote, orphan highlight
_Code_: `highlights` with no `document_id`

**Project**:
An optional named collection inside a Space that groups Documents, Highlights, and Evergreen Notes by topic, apart from triage, curation, and learning.
_Avoid_: Collection, topic folder
_Code_: `projects`

**Project Membership**:
The link that puts one Document, Highlight, or Evergreen Note in one Project and never changes the linked record.
_Avoid_: Project item, project link
_Code_: `project_items`

**Capture Event**:
The first record of one capture from any entry door, which holds its idempotency key, destination Project, state, and retry count.
_Avoid_: Capture job, inbox entry
_Code_: `capture_events`

**Learning Enrolment**:
The choice to include one Highlight or Evergreen Note in daily review, independent of Brain State and Project Membership.
A pause keeps the schedule for later. Ending the enrolment retires the cards and keeps the text.
_Avoid_: Subscription, deck membership
_Code_: `learning_enrolments`

**Extra Practice**:
An optional round of questions that leaves due dates and the daily review count unchanged.
_Avoid_: Early review, bonus grade

**Review Event**:
An immutable record of one review in the Rediscover, Recall, Reflect, or exposure mode. Only a Recall event carries a rating that moves FSRS.
_Avoid_: Review attempt, review record
_Code_: `review_events`

**Agent Grant**:
A revocable permission with an end date for one external client in one Space.
It specifies which content the client can access and which actions it can take.
_Avoid_: Agent permission, token scope
_Code_: `agent_grants`

**Entire Library**:
The scope of an Agent Grant that covers current and future library content in one Space, including content outside Projects.
The grant still limits each operation.
_Avoid_: All Projects, owner access

**Agent Request**:
A proposal from an agent to delete content or end learning for a specific target.
Only the owner can approve the exact change in Almetia. A change to the affected records requires a new request.
_Avoid_: Background deletion, automatic approval
_Code_: `removal_requests`

**Recall Card**:
A schedulable Cloze or Q&A unit. Its FSRS state comes only from its Recall events.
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
The curation tier of a Document (`none`, `reference`, or `evergreen`).
It affects eligibility for daily review. It neither enrols a Highlight nor limits default library search to curated Documents.
_Avoid_: Library tier, retention tier
_Code_: `brain_status`

**Sync Cursor**:
One global sequence number and one writer transaction id on each synced record that Expo and Electron use to pull deltas in commit order.
_Avoid_: Watermark, checkpoint timestamp
_Code_: `sync_seq`, `sync_xid`

**Document Media**:
A private, tenant-scoped image file rehosted into Supabase Storage for one Snapshot and referenced by an opaque `almetia-media:<uuid>` URI so Readers display figures offline without link rot.
_Avoid_: Image asset, media blob, attachment file
_Code_: `document_media`

**Quote of the Day**:
The single Highlight or Evergreen Note pinned in a Space for the current calendar day to appear as a reminder on Today without changing FSRS state.
_Avoid_: Daily quote, featured quote, sticky highlight
_Code_: `daily_quotes`
