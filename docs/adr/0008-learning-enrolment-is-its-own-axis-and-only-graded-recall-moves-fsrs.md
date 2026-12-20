# 0008. Learning enrolment is its own axis and only graded Recall moves FSRS

Status: Accepted
Date: 2026-11-30
Supersedes: none
Amends: 0004 D2
Amended by: 0012, 0013, 0018

## Context

In v1, enrolment follows `brain_status = evergreen`, and passive cards take a 1 to 4 grade that moves FSRS.
ADR 0004 D2 says that a new Highlight enrols, but the code enrols only Highlights of an `evergreen` Document.
A review that a device sends twice moves FSRS twice, because no event id exists.
The spec asks for Rediscover, Recall and Reflect modes, and says that exposure, such as a widget view or a podcast, is not recall.
The design sketch on branch `sketch/almetia-pilot` compared a card row with a version column with a pure fold over events.

## Decisions

### D1. Learning enrolment lives in `learning_enrolments`, apart from `brain_status` and Project membership

An enrolment names exactly one Highlight or Evergreen Note and has the status `active` or `paused`.
A change of `brain_status` or of Project membership never creates or deletes an enrolment.
Pausing learning keeps each Highlight, Note and event.
This decision replaces the enrolment rule of ADR 0004 D2. The search rule of ADR 0004 D2 still applies.

### D2. Only Recall events carry a 1 to 4 rating and move FSRS

`review_events` holds the modes `rediscover`, `recall`, `reflect` and `exposure`.
Rediscover, Reflect and exposure events never change a schedule.
This decision replaces the passive FSRS grading of plan `almetia-v1` row D7.

### D3. Review events are the truth, and a pure fold is the only writer of the card cache

Each event is unique by `(space_id, client_event_id)`, and a replay inserts nothing.
`foldRecallCard` orders Recall events by clamped review time, then by event id, and writes the FSRS columns of `recall_cards` under a row lock.
`review_events` takes select and insert grants only.

## Domain and effects

Terms. Learning Enrolment, Review Event, Recall Card, Review Log, Brain State

None. No code exists yet. Block B13 adds the domain block when its tests declare the controls.
Its laws are that a non-recall event leaves the card unchanged, and that any order or repeat of one event set gives one card state.

## Consequences

`passive_resurface` cards and `review_logs` go away through expand, migrate and contract in block B13.
Their logs become `rediscover` events with no rating.
A recall event costs a refold of the card, so block B13 measures the fold time for 500 events first.
The client event id of block B03 carries into `review_events`.

## Alternatives considered

- A card version column with last write wins. Rejected because an older event then needs its own policy, and that policy is the fold.
- Keep passive FSRS cards for Rediscover. Rejected because Rediscover then moves schedules with no recall evidence.
- A `learning_status` column on Highlights and Notes. Rejected because one axis then lives in two tables.
