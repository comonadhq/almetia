# Issue 42 web portal tRPC client contract

- [criterion:I42-TRPC-ONLY] Web portal API client routes all portal operations to `/trpc` with Bearer auth and zero `/v1` portal calls.
- [criterion:I42-ERRORS] tRPC client errors map cleanly to `ApiClientError` preserving HTTP status and message.
- [criterion:I42-REVIEW-RETRY] Retried Daily Recall review submissions preserve the same `eventId` and `reviewedAt` through `/trpc/recall.submitReview`.
- [criterion:I42-TYPECHECK] Portal tRPC client binds compile-time input and output contracts against `AppRouter`.
- [criterion:I42-UI-SMOKE] Signed-in portal walkthrough loads all portal routes using `/trpc` with zero `/v1` browser requests and zero serious axe issues.
