import type { AlmetiaDb } from "@almetia/db";
import {
  type CreateHighlightOutcome,
  createHighlightAndIndex,
  createStandaloneHighlight,
  type DocumentDeleteConversionResult,
  deleteDocumentConvertingHighlights,
  type HighlightDto,
  type StandaloneHighlightOutcome,
  updateStandaloneHighlight,
} from "../../../apps/api/src/services/brain";
import {
  type HighlightAnchor,
  type HighlightOrigin,
  type HighlightOriginColumns,
  highlightOriginToColumns,
  type PreparedHighlight,
  type PrepareHighlightInput,
  prepareHighlight,
  type StandaloneHighlightCreateInput,
  type StandaloneHighlightUpdateInput,
} from "../../../packages/schemas/src/highlights";

export type B06HighlightOrigin = HighlightOrigin;
export type B06HighlightOriginColumns = HighlightOriginColumns;
export type B06HighlightAnchor = HighlightAnchor;
export type B06PreparedHighlight = PreparedHighlight;
export type B06HighlightDto = HighlightDto;
export type B06DocumentDeleteConversionResult = DocumentDeleteConversionResult;

export const prepareHighlightWitness: (
  input: PrepareHighlightInput,
) => PreparedHighlight = prepareHighlight;

export const originToColumnsWitness: (
  origin: HighlightOrigin,
) => HighlightOriginColumns = highlightOriginToColumns;

export const createHighlightWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly documentId: string;
    readonly text: string;
    readonly note?: string | null | undefined;
    readonly color?: string | null | undefined;
    readonly locationStart?: string | null | undefined;
    readonly locationEnd?: string | null | undefined;
    readonly chapter?: string | null | undefined;
    readonly anchor?: HighlightAnchor | null | undefined;
  },
) => Promise<CreateHighlightOutcome> = createHighlightAndIndex;

export const createStandaloneWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: StandaloneHighlightCreateInput,
) => Promise<
  StandaloneHighlightOutcome<{
    readonly highlight: HighlightDto;
    readonly deduplicated: boolean;
    readonly recallCardCreated: false;
  }>
> = createStandaloneHighlight;

export const updateStandaloneWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: StandaloneHighlightUpdateInput,
) => Promise<StandaloneHighlightOutcome<{ readonly highlight: HighlightDto }>> =
  updateStandaloneHighlight;

export const deleteDocumentConvertWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  documentId: string,
) => Promise<DocumentDeleteConversionResult | null> =
  deleteDocumentConvertingHighlights;
