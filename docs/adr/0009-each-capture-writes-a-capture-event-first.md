# 0009. Each capture writes a Capture Event first

Status: Accepted
Date: 2026-11-30
Supersedes: none
Amends: none
Amended by: 0012, 0013

## Context

v1 has eight capture doors on the server: save URL, the email webhook, the newsletter import, Readwise, two Kindle imports, Apple Books and Kobo.
The clipper and the iOS share sheet call save URL. `highlights.create` and `notes.upsert` also write captured text.
Save URL dedupes on the canonical URL, and the imports and the email webhook share the dedupe of `persistImportBatch`.
No door keeps a capture log, attempts, errors or replay.

The spec asks for capture that succeeds fast, survives retries, routes to a Project and never loses a failed extraction in silence.
The design sketch on branch `sketch/almetia-pilot` compared a capture table, keys on target rows only, and a generic job outbox.

## Decisions

### D1. Each entry door writes one `capture_events` row before any target row

The entry doors are the eight capture doors, plus `highlights.create` and `notes.upsert`.

The key `(space_id, provider, idempotency_key)` is unique, so a repeat returns the stored event.
The same key with a different payload is a conflict.
The states are `received`, `processing`, `completed`, `failed` and `discarded`.

One state writer moves the states, with a lease, bounded backoff and replay.
A client inserts only the client columns, and only the state writer changes state columns.
A Trigger.dev payload carries the event id and the Space id only, as ADR 0005 D2 requires.
An import names its file by an upload id that RLS checks against the Space of the capture.

### D2. Raw capture payloads purge 30 days after their capture completes

A completed capture keeps its result ids and state, and loses its raw payload after 30 days.
A failed capture keeps its payload until it completes or a user discards it.

## Domain and effects

Terms. Capture Event, Document, Source, Project

None. No code exists yet. Block B08 adds the domain block when its tests declare the controls.
Its laws are that a repeat returns the stored event, and that a client update of a state column fails with 42501.

## Consequences

Users see a list of failed captures with retry and discard.
The doors lose their dedupe code and call one envelope.
A scheduled job purges old payloads, and the privacy page states the 30-day rule.

## Alternatives considered

- Idempotency keys on target rows only. Rejected because no attempts, errors or replay then exist, and each door keeps its own rules.
- A generic job outbox. Rejected because capture status then hides in job data that users cannot see.
- Keep raw payloads with no limit. Rejected because they hold private text with no use after completion.
