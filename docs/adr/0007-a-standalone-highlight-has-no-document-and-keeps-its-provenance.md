# 0007. A standalone Highlight has no Document and keeps its provenance

Status: Accepted
Date: 2026-11-30
Supersedes: none
Amends: none
Amended by: 0018

## Context

Readers save passages that have no Document in Almetia, such as a line from a talk or a quote that a friend sends.
Today `highlights.document_id` is `not null`, so these passages have no home.
Recall Cards, chunks and sync reference one `highlight_id` today.
The planned Project Memberships, Review Events and export each reference one too.
The design sketch on branch `sketch/almetia-pilot` compared a nullable column, a separate table and a synthetic Document.

## Decisions

### D1. A standalone Highlight is a `highlights` row with no Document and with a provenance

`highlights.document_id` becomes nullable.
A check needs a Document or a provenance, never both and never neither.
The provenance values are `unverified`, `verified`, `secondhand` and `disputed`.
The optional attribution columns hold the person, the work, the URL and the locator, and only standalone Highlights carry them.
Dedupe uses `(space_id, document_id, content_hash)` for Document Highlights and `(space_id, content_hash)` for direct standalone Highlights with no `converted_from_document_id`, with partial unique indexes.
Each door computes `content_hash` with one function.

### D2. Deleting a Document keeps its Highlights as standalone Highlights

A Document delete sets `document_id` to null and records the deleted Document id in `converted_from_document_id` (with no foreign key) on each Highlight.
The same change sets provenance `verified`, and copies the title, the author, the URL and the location into the attribution columns.
Converted rows sit outside the unique index for direct standalone Highlights, so matching passages never block Document deletion.
Each converted Highlight keeps its id, attribution, notes and dependent records.
The delete never removes knowledge with no warning.

## Domain and effects

Terms. Highlight, Standalone Highlight, Document

None. No code exists yet. Block B06 adds the domain block when its tests declare the controls.
Its laws are that a row has exactly one origin, and that a Document delete keeps the count of its Highlights.

## Consequences

Every consumer keeps one `highlight_id`.
The offline SQLite schema, related Highlights and search must accept a null Document, because the type check does not catch that change.
The foreign key from `highlights` to `documents` changes from `on delete cascade` to a conversion in the delete path.
Screens can label a standalone Highlight as a quote, while the glossary term stays Standalone Highlight.

## Alternatives considered

- A separate `quotes` table. Rejected because Recall Cards, chunks, memberships, events, export and sync then each need a second id.
- A synthetic Document for each passage. Rejected because triage, fetch and curation then apply to a Document that does not exist.
- Delete Highlights with their Document. Rejected because a reader then loses passages with no warning.
