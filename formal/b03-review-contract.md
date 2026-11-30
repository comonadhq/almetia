# B03 review idempotency contract

This contract defines the acceptance criteria for idempotent Recall Card review submission.

- [criterion:B03-REPLAY] One review event sent twice grows reps by 1 and stores 1 Review Log row.
- [criterion:B03-CONFLICT] One event id reused with another card or rating returns 409 and leaves FSRS unchanged.
- [criterion:B03-ORDER] When an older grade arrives after a newer grade, the due date stays after the newer grade.
- [criterion:B03-LEGACY] A review request with no event id saves once on tRPC, REST, and MCP.
- [criterion:B03-LOCAL] A graded card on mobile leaves the offline Daily Recall queue at once.
