import type { SpaceDbService } from "@almetia/runtime";
import type { AiService } from "@almetia/domain-ai";
import type { LibrarySearchOutput } from "@almetia/schemas";
import { Effect } from "effect";
import type { LibrarySearchCursorStale, RetrievalError } from "./error";
import {
  emptyOutput,
  hydratePage,
  type LibrarySearchRequest,
  loadCandidates,
  prepareQuery,
  rankEntities,
  withLibraryReadTx,
} from "./library-pipeline";

export { withLibraryReadTx };

export type {
  LibraryCitationLookup,
  LibraryCitationResolver,
  LibraryResolvedCitations,
  LibrarySearchRequest,
} from "./library-pipeline";

export function searchLibrary(
  request: LibrarySearchRequest,
): Effect.Effect<
  LibrarySearchOutput,
  RetrievalError | LibrarySearchCursorStale,
  SpaceDbService | AiService
> {
  return Effect.flatMap(prepareQuery(request), (prepared) =>
    prepared.hasPositiveTerms
      ? withLibraryReadTx(prepared.claims, (tx) =>
          loadCandidates(tx, prepared).pipe(
            Effect.map((candidates) => rankEntities(candidates, prepared)),
            Effect.flatMap((page) => hydratePage(tx, prepared, page)),
          ),
        )
      : Effect.succeed(emptyOutput(prepared)),
  );
}
