# 0004. Reading triage and second-brain curation are separate axes

Status: Accepted
Date: 2026-11-29
Supersedes: none
Amends: none
Amended by: 0008, 0015

## Context

Users send many web links to read later, but keep only a small fraction for long-term recall. Modeling both reading workflow and second-brain retention in a single status column forces unread bookmarks into spaced repetition and semantic retrieval, degrading recall quality and creating review fatigue.

## Decisions

### D1. Every Document tracks `reading_status` and `brain_status` independently

`reading_status` (`inbox`, `later`, `archived`, `discarded`) governs the read-it-later queue. `brain_status` (`none`, `reference`, `evergreen`) governs second-brain retention.

### D2. Default recall and second-brain search include only `evergreen` Documents and Highlights

A saved web link starts at `reading_status = inbox` and `brain_status = none`. Only explicit promotion to `evergreen` or creating a Highlight enrolls passages into `recall_cards` and default hybrid retrieval; `reference` items remain searchable on demand without generating daily recall cards.

## Domain and effects

Terms. Document, Highlight, Recall Card, Triage State, Brain State

```domain
context Recall
agg  DocumentCuration @ packages/domain-recall/src/curation.ts: CurationState
inv  DC1 DocumentCuration: a Document with brain_status none schedules zero Recall Cards
step triageDocument : (DocumentId, TriageState) -> CurationState
step promoteToBrain : (DocumentId, BrainState) -> CurationState
law  L1 DC1 unread inbox links never appear in daily recall   check: prop triage-excludes-none-from-recall
rung R2
```

## Consequences

Users save links freely without polluting daily recall or MCP agent search results. Triage UI requires one explicit Keep in Second Brain action, kept frictionless with a single keyboard shortcut.

## Alternatives considered

- Enroll every saved link into recall and default search automatically. Rejected because unvetted links flood daily reviews and degrade semantic retrieval precision.
- Use a single five-value status enum combining queue and retention. Rejected because a user can finish reading an archived article while keeping it active in the second brain.
