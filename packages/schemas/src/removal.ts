import { z } from "zod";
import { LearningSubjectSchema } from "./subjects";

export const RemovalActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("delete_document"),
    documentId: z.uuid(),
    includeHighlights: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("delete_highlight"),
    highlightId: z.uuid(),
  }),
  z.strictObject({ kind: z.literal("delete_note"), noteId: z.uuid() }),
  z.strictObject({
    kind: z.literal("end_learning"),
    subject: LearningSubjectSchema,
  }),
]);
export type RemovalAction = z.infer<typeof RemovalActionSchema>;

export const PreviewRemovalInputSchema = z.strictObject({
  action: RemovalActionSchema,
});
export const RemovalCountsSchema = z.strictObject({
  highlightCount: z.int().nonnegative(),
  cardCount: z.int().nonnegative(),
  enrolmentCount: z.int().nonnegative(),
});
export type RemovalCounts = z.infer<typeof RemovalCountsSchema>;
export const RemovalImpactSchema = RemovalCountsSchema.extend({
  rows: z.array(z.string().regex(/^[a-f0-9]{64}$/)).length(1),
});
export type RemovalImpact = z.infer<typeof RemovalImpactSchema>;
const ConfirmationSchema = PreviewRemovalInputSchema.extend({
  previewKey: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.iso.datetime(),
});
export const RemovalPreviewSchema = ConfirmationSchema.extend({
  ...RemovalCountsSchema.shape,
  title: z.string(),
});
export type RemovalPreview = z.infer<typeof RemovalPreviewSchema>;
export const ApplyRemovalInputSchema = ConfirmationSchema.extend({
  operationId: z.uuid(),
});
export type ApplyRemovalInput = z.infer<typeof ApplyRemovalInputSchema>;
export const RemovalReceiptSchema = RemovalCountsSchema.extend({
  action: RemovalActionSchema,
  operationId: z.uuid(),
  appliedAt: z.iso.datetime(),
});
export type RemovalReceipt = z.infer<typeof RemovalReceiptSchema>;

export const ProposeRemovalInputSchema = PreviewRemovalInputSchema.extend({
  operationId: z.uuid(),
});
export type ProposeRemovalInput = z.infer<typeof ProposeRemovalInputSchema>;
export const ResolveAgentRequestInputSchema = z.strictObject({
  id: z.uuid(),
  decision: z.enum(["approve", "decline"]),
});
export type ResolveAgentRequestInput = z.infer<
  typeof ResolveAgentRequestInputSchema
>;
export const AgentRequestStatusSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum([
    "pending",
    "approved",
    "declined",
    "expired",
    "revoked",
    "stale",
  ]),
  expiresAt: z.iso.datetime(),
});
export type AgentRequestStatus = z.infer<typeof AgentRequestStatusSchema>;
export const AgentRequestSchema = AgentRequestStatusSchema.extend({
  ...RemovalCountsSchema.shape,
  action: RemovalActionSchema,
  clientName: z.string(),
  title: z.string(),
  createdAt: z.iso.datetime(),
});
export type AgentRequest = z.infer<typeof AgentRequestSchema>;
export const AgentRequestsSchema = z.strictObject({
  requests: z.array(AgentRequestSchema),
});
export const PausedSubjectsSchema = z.strictObject({
  subjects: z.array(
    z.strictObject({
      enrolmentId: z.uuid(),
      subject: LearningSubjectSchema,
      title: z.string(),
      cardCount: z.int().nonnegative(),
    }),
  ),
});
export type PausedSubject = z.infer<
  typeof PausedSubjectsSchema
>["subjects"][number];

export interface RemovalFacts {
  readonly expectedKey: string;
  readonly actualKey: string;
  readonly now: number;
  readonly expiresAt: number;
  readonly authorized: boolean;
}
export type RemovalDecision = "apply" | "revoked" | "expired" | "stale";

export function removalMaterial(
  spaceId: string,
  action: RemovalAction,
  rows: readonly string[],
): string {
  return JSON.stringify([spaceId, action, rows.toSorted()]);
}

export function decideRemoval(facts: RemovalFacts): RemovalDecision {
  if (!facts.authorized) return "revoked";
  if (facts.expiresAt <= facts.now) return "expired";
  return facts.expectedKey === facts.actualKey ? "apply" : "stale";
}
