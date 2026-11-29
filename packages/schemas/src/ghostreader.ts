import { z } from "zod";

export const GhostreaderStackPropsSchema = z.strictObject({
  title: z.string().min(1).max(200),
  subtitle: z.string().max(300).optional(),
});

export const KeyTakeawaysCardPropsSchema = z.strictObject({
  heading: z.string().min(1).max(160),
  bullets: z.array(z.string().min(1).max(400)).min(1).max(6),
});

export const CitationCardPropsSchema = z.strictObject({
  sourceTitle: z.string().min(1).max(240),
  sourceKind: z.string().max(64).optional(),
  excerpt: z.string().min(1).max(1200),
  note: z.string().max(600).optional(),
  highlightId: z.string().max(64).optional(),
});

export const ConceptCompareCardPropsSchema = z.strictObject({
  heading: z.string().min(1).max(160),
  supports: z.string().min(1).max(500),
  tension: z.string().min(1).max(500),
});

export const ActionPromptCardPropsSchema = z.strictObject({
  kind: z.enum(["cloze", "qa", "note"]),
  heading: z.string().min(1).max(160),
  prompt: z.string().min(1).max(600),
  answer: z.string().max(600).optional(),
});

export const GhostreaderElementSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("GhostreaderStack"),
    props: GhostreaderStackPropsSchema,
    children: z.array(z.string().min(1)).optional(),
  }),
  z.strictObject({
    type: z.literal("KeyTakeawaysCard"),
    props: KeyTakeawaysCardPropsSchema,
    children: z.array(z.string().min(1)).optional(),
  }),
  z.strictObject({
    type: z.literal("CitationCard"),
    props: CitationCardPropsSchema,
    children: z.array(z.string().min(1)).optional(),
  }),
  z.strictObject({
    type: z.literal("ConceptCompareCard"),
    props: ConceptCompareCardPropsSchema,
    children: z.array(z.string().min(1)).optional(),
  }),
  z.strictObject({
    type: z.literal("ActionPromptCard"),
    props: ActionPromptCardPropsSchema,
    children: z.array(z.string().min(1)).optional(),
  }),
]);
export type GhostreaderElement = z.infer<typeof GhostreaderElementSchema>;

export const GhostreaderSpecSchema = z.strictObject({
  root: z.string().min(1),
  elements: z.record(z.string(), GhostreaderElementSchema),
});
export type GhostreaderSpec = z.infer<typeof GhostreaderSpecSchema>;

export const GhostreaderResponseSchema = z.strictObject({
  answerSummary: z.string().min(1).max(1000),
  spec: GhostreaderSpecSchema,
  citedHighlightIds: z.array(z.string()),
});
export type GhostreaderResponse = z.infer<typeof GhostreaderResponseSchema>;
