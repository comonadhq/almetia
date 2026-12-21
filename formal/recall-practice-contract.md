# Card preview, due work and Extra Practice

Only a confirmed question adds a Recall Card. A session skip keeps that card due.
Extra Practice uses eligible questions without writing a Review Event.

## Acceptance checks

- [criterion:PREVIEW] Show the source and editable answer before confirmation. A failed suggestion permits manual entry. Cancel preserves the selection and all saved text.
- [criterion:COMMIT] Repeat a successful request and return the same card. Reject changed input.
- [criterion:ELIGIBLE] An unread Document with Brain State `none` keeps chosen cards out of daily work. Archive can release them. Archive creates zero cards.
- [criterion:REMAIN] Start with 11 due. Show one more after ten grades.
- [criterion:EXTRA] Offer up to five distinct questions with a Project or topic filter. Explain a smaller set. Show zero grades and zero changes to due dates.
- [criterion:RETURN] Open the source and return to the same question. Restore its answer state only within the same Space, day and scope.
- [criterion:ACCESS] Keep current restrictions across tRPC, REST and MCP. Reject stale targets and cross-Space requests. Hide protected source text.

## Replay and batch boundaries

- [criterion:DRAFT-1] Fail after card insertion. Roll back all new content and learning writes. Retry a lost reply. Keep one passage, one enrolment and one card.
- [criterion:REVIEW-1] With 11 due, grade nine and skip one. Show one unseen and one skipped. Today still shows two due.
