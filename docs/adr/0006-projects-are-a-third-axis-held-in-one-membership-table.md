# 0006. Projects are a third axis held in one membership table

Status: Accepted
Date: 2026-11-30
Supersedes: none
Amends: none
Amended by: 0013

## Context

Readers want to group sources, Highlights and Evergreen Notes by topic, such as Philosophy or a book in progress.
The same Document can serve two topics, and a single Highlight can serve a third.
`reading_status` and `brain_status` already describe reading and curation (ADR 0004), so a topic cannot be one more status value.
`tags` has no join table and no reader, and `knowledge_links` has no foreign key on its `from_id` or `to_id` ends and keeps duplicate rows.
The design sketch on branch `sketch/almetia-pilot` compared four shapes for this axis.

## Decisions

### D1. Projects and their memberships live in `projects` and one `project_items` table

Each `project_items` row links one Project to exactly one Document, Highlight or Evergreen Note through typed foreign key columns and `num_nonnulls(...) = 1`.
Project membership never changes `reading_status`, `brain_status` or learning enrolment.
Removing a membership or deleting a Project never deletes the Document, Highlight or Evergreen Note.
Every reference between these tables uses a composite `(space_id, id)` key, so a row of one Space cannot point at a row of another.

### D2. A Project shows the Highlights of its member Documents as inherited, computed at read time

No table stores inherited Highlights.
A read marks each Highlight of a Project as explicit, inherited, or both, so the two kinds stay distinct.
A user cannot hide one inherited Highlight from a Project in the pilot.

## Domain and effects

Terms. Project, Project Membership, Document, Highlight, Evergreen Note, Space

None. No code exists yet. Block B05 adds the domain block when its tests declare the controls.
Its laws are that a membership names one subject of its own Space, and that a Project delete keeps each member.

## Consequences

Search, export, sync and agent grants filter through one membership table.
A new member kind adds one column, one foreign key, one term in the subject check, one partial unique index and one grant predicate.
`documents`, `highlights` and `notes` gain `unique (space_id, id)` so the composite keys can reference them.
Each new table needs pgTAP rows for cross-Space isolation, as ADR 0001 requires.

## Alternatives considered

- Three join tables, one for each subject kind. Rejected because RLS, sync, grants and export then repeat one rule three times.
- Stored inherited Highlight rows that a trigger keeps. Rejected because a trigger and the user then both write the same rows.
- Reuse `tags` or `knowledge_links`. Rejected because neither table holds typed foreign keys or a reader.
