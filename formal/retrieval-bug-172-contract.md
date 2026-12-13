# Retrieval Hybrid Ranking (#172)

## Criteria

- [criterion:BUG-172-1] Hybrid search assigns shared competition ranks to tied full-text or vector scores and breaks exact fused score ties deterministically so an exact vector Evergreen Document always outranks an Evergreen Note with equal full-text rank and worse vector distance, regardless of PostgreSQL row order.
- [criterion:BUG-172-2] Related Highlight retrieval assigns shared competition ranks to tied full-text or vector scores and orders tied SQL candidates deterministically by chunk id so an exact vector Highlight always outranks an equal-FTS Highlight with worse vector distance.
