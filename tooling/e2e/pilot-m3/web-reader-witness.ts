import type {
  HighlightAnchor,
  ReaderProjection,
  ResolvedHighlightAnchor,
  Result,
} from "@almetia/schemas";
import {
  mapSelectionToAnchor,
  type ReaderSelectionInput,
} from "../../../apps/app/src/components/reader/reader-anchors";
import {
  type AlmetiaApiClient,
  createHighlight,
  type DocumentDetailResponse,
  getDocumentDetail,
  type ReadingProgressInput,
  type ReadingProgressResult,
  updateDocumentProgress,
} from "../../../apps/app/src/lib/api";

export type B09ReaderProjection = ReaderProjection;
export type B09ReaderSelectionInput = ReaderSelectionInput;
export type B09HighlightAnchor = HighlightAnchor;
export type B09ResolvedHighlightAnchor = ResolvedHighlightAnchor;
export type B09ReadingProgressInput = ReadingProgressInput;
export type B09ReadingProgressResult = ReadingProgressResult;

export const mapSelectionToAnchorWitness: (
  input: ReaderSelectionInput,
) => Result<HighlightAnchor, "invalid_range" | "empty_selection"> =
  mapSelectionToAnchor;

export const getDocumentDetailWitness: (
  client: AlmetiaApiClient,
  documentId: string,
) => Promise<DocumentDetailResponse> = getDocumentDetail;

export const updateDocumentProgressWitness: (
  client: AlmetiaApiClient,
  input: ReadingProgressInput,
) => Promise<ReadingProgressResult> = updateDocumentProgress;

export async function selectAndHighlightWitness(
  client: AlmetiaApiClient,
  documentId: string,
  selection: ReaderSelectionInput,
): Promise<HighlightAnchor | null> {
  const mapped = mapSelectionToAnchor(selection);
  if (!mapped.ok) return null;
  await createHighlight(client, {
    documentId,
    text: mapped.value.exact,
    anchor: mapped.value,
  });
  return mapped.value;
}
