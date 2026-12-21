# Finish reading and change practice offline

The phone keeps the original Space, revision and operation ID across a restart.
The server checks each dependency before it accepts a change.
The [coverage map](offline-removal-links.json) links the tests to these actions.

## Acceptance checks

- [criterion:FINISH] Archive while offline. Undo only that change. Preserve saved position and Brain State. Add zero cards.
- [criterion:PRACTISE] Cancel a draft, then confirm it once. A lost reply leaves one passage, one enrolment and one card.
- [criterion:REVIEW] Skip one card, pause two, resume both and answer five extra questions. Only a scheduled grade changes a due date.
- [criterion:END] End practice offline. Keep the text, pins and history. A late grade and Resume cannot affect a fresh enrolment.
- [criterion:ORIGIN] Delete an original and a converted Standalone Highlight independently. Reject a queued command from before conversion.
- [criterion:IMPACT] Keep two passages by default. Include both by explicit choice. A replacement at the same count requires a new preview.
- [criterion:REPLAY] Restart between capture and acknowledgement. Resolve the server ID once. A duplicate, missing revision or Space change allows zero unintended writes. Retry after a lost reply. Keep unrelated work.
