import { z } from "zod";
import {
  DocumentCitationSchema,
  HighlightCitationSchema,
  NoteCitationSchema,
} from "./citations";

export const ProjectDescriptionCitationSchema = z.strictObject({
  kind: z.literal("project_description"),
  projectId: z.uuid(),
  projectName: z.string().min(1),
  snippet: z.string().min(1).max(320),
});
export type ProjectDescriptionCitation = z.infer<
  typeof ProjectDescriptionCitationSchema
>;

export const RoutingCitedSourceSchema = z.discriminatedUnion("kind", [
  DocumentCitationSchema,
  HighlightCitationSchema,
  NoteCitationSchema,
  ProjectDescriptionCitationSchema,
]);
export type RoutingCitedSource = z.infer<typeof RoutingCitedSourceSchema>;

export const RoutingMatchModeSchema = z.enum(["hybrid", "vector", "fts"]);
export type RoutingMatchMode = z.infer<typeof RoutingMatchModeSchema>;

export const ProjectRoutingSuggestionSchema = z.strictObject({
  projectId: z.uuid(),
  projectName: z.string().min(1),
  score: z.number().positive(),
  matchMode: RoutingMatchModeSchema,
  reasonSnippet: z.string().min(1).max(320),
  citedSources: z.array(RoutingCitedSourceSchema).min(1).max(5),
});
export type ProjectRoutingSuggestion = z.infer<
  typeof ProjectRoutingSuggestionSchema
>;

export const RoutingTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("document"), documentId: z.uuid() }),
  z.strictObject({ kind: z.literal("highlight"), highlightId: z.uuid() }),
]);
export type RoutingTarget = z.infer<typeof RoutingTargetSchema>;

export const SuggestForItemInputSchema = z
  .strictObject({
    documentId: z.uuid().optional(),
    highlightId: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(10).default(3),
  })
  .refine(
    (value) =>
      (value.documentId !== undefined) !== (value.highlightId !== undefined),
    {
      message: "Provide exactly one of documentId or highlightId",
    },
  );
export type SuggestForItemInput = z.infer<typeof SuggestForItemInputSchema>;

export const SuggestForItemOutputSchema = z.strictObject({
  target: RoutingTargetSchema,
  suggestions: z.array(ProjectRoutingSuggestionSchema),
});
export type SuggestForItemOutput = z.infer<typeof SuggestForItemOutputSchema>;

export const SuggestInboxItemsInputSchema = z.strictObject({
  projectId: z.uuid().optional(),
  documentIds: z.array(z.uuid()).min(1).max(50).optional(),
  limit: z.coerce.number().int().min(1).max(25).default(10),
  limitPerItem: z.coerce.number().int().min(1).max(5).default(3),
});
export type SuggestInboxItemsInput = z.infer<
  typeof SuggestInboxItemsInputSchema
>;

export const InboxRoutingItemSuggestionsSchema = z.strictObject({
  documentId: z.uuid(),
  title: z.string().min(1),
  author: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  suggestions: z.array(ProjectRoutingSuggestionSchema).min(1),
});
export type InboxRoutingItemSuggestions = z.infer<
  typeof InboxRoutingItemSuggestionsSchema
>;

export const SuggestInboxItemsOutputSchema = z.strictObject({
  items: z.array(InboxRoutingItemSuggestionsSchema),
});
export type SuggestInboxItemsOutput = z.infer<
  typeof SuggestInboxItemsOutputSchema
>;

export const DismissSuggestionInputSchema = z
  .strictObject({
    projectId: z.uuid(),
    documentId: z.uuid().optional(),
    highlightId: z.uuid().optional(),
  })
  .refine(
    (value) =>
      (value.documentId !== undefined) !== (value.highlightId !== undefined),
    {
      message: "Provide exactly one of documentId or highlightId",
    },
  );
export type DismissSuggestionInput = z.infer<
  typeof DismissSuggestionInputSchema
>;

export const DismissSuggestionOutputSchema = z.strictObject({
  dismissed: z.literal(true),
  alreadyDismissed: z.boolean(),
  projectId: z.uuid(),
  target: RoutingTargetSchema,
});
export type DismissSuggestionOutput = z.infer<
  typeof DismissSuggestionOutputSchema
>;

export function parseRoutingTarget(input: {
  readonly documentId?: string | undefined;
  readonly highlightId?: string | undefined;
}): RoutingTarget | null {
  if (input.documentId !== undefined && input.highlightId === undefined) {
    return { kind: "document", documentId: input.documentId };
  }
  if (input.highlightId !== undefined && input.documentId === undefined) {
    return { kind: "highlight", highlightId: input.highlightId };
  }
  return null;
}

export function isHydratedRoutingCitedSource(
  source: RoutingCitedSource,
): boolean {
  switch (source.kind) {
    case "document":
      return source.title !== null && source.title.trim().length > 0;
    case "note":
      return source.title !== null && source.title.trim().length > 0;
    case "highlight":
      return (
        (source.documentTitle !== null &&
          source.documentTitle.trim().length > 0) ||
        source.provenance !== null ||
        (source.attributedWork !== null &&
          source.attributedWork.trim().length > 0) ||
        (source.attributedTo !== null &&
          source.attributedTo.trim().length > 0) ||
        (source.chapter !== null && source.chapter.trim().length > 0) ||
        (source.locationStart !== null &&
          source.locationStart.trim().length > 0) ||
        source.anchor !== null
      );
    case "project_description":
      return (
        source.projectName.trim().length > 0 && source.snippet.trim().length > 0
      );
    default: {
      const unreachable: never = source;
      return unreachable;
    }
  }
}
