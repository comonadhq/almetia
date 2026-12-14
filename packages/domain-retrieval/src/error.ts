import { Data } from "effect";

export class RetrievalError extends Data.TaggedError("RetrievalError")<{
  readonly message: string;
}> {}

export type LibrarySearchCursorStaleReason =
  | "invalid_cursor"
  | "fingerprint_mismatch"
  | "mode_mismatch"
  | "inactive_visibility";

export class LibrarySearchCursorStale extends Data.TaggedError(
  "LibrarySearchCursorStale",
)<{
  readonly reason: LibrarySearchCursorStaleReason;
  readonly message: string;
}> {}
