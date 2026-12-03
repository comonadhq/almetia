import { z } from "zod";
import { type ItemSubject, ItemSubjectSchema } from "./subjects";

export const ProjectIdSchema = z.uuid().brand<"ProjectId">();
export type ProjectId = z.infer<typeof ProjectIdSchema>;

export const ProjectStatusSchema = z.enum(["active", "archived"]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const PROJECT_EMAIL_ALIAS_REGEX = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const ProjectEmailAliasSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    PROJECT_EMAIL_ALIAS_REGEX,
    "Project email alias must be 1 to 32 lowercase letters, digits, or hyphens starting with a letter or digit",
  );
export type ProjectEmailAlias = z.infer<typeof ProjectEmailAliasSchema>;

export const ProjectCreateInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  descriptionMarkdown: z.string().max(100_000).default(""),
  emailAlias: ProjectEmailAliasSchema.nullable().optional(),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreateInputSchema>;

export const ProjectUpdateInputSchema = z.strictObject({
  id: ProjectIdSchema,
  name: z.string().trim().min(1).max(200).optional(),
  descriptionMarkdown: z.string().max(100_000).optional(),
  status: ProjectStatusSchema.optional(),
  learningPaused: z.boolean().optional(),
  emailAlias: ProjectEmailAliasSchema.nullable().optional(),
});
export type ProjectUpdateInput = z.infer<typeof ProjectUpdateInputSchema>;

export const ProjectSetLearningPausedInputSchema = z.strictObject({
  projectId: ProjectIdSchema,
  learningPaused: z.boolean(),
});
export type ProjectSetLearningPausedInput = z.infer<
  typeof ProjectSetLearningPausedInputSchema
>;

export const ProjectListInputSchema = z.strictObject({
  status: ProjectStatusSchema.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ProjectListInput = z.infer<typeof ProjectListInputSchema>;

export const ProjectIdInputSchema = z.strictObject({
  id: ProjectIdSchema,
});
export type ProjectIdInput = z.infer<typeof ProjectIdInputSchema>;

export const ProjectItemsChangeInputSchema = z.strictObject({
  projectId: ProjectIdSchema,
  items: z.array(ItemSubjectSchema).min(1).max(100),
});
export type ProjectItemsChangeInput = z.infer<
  typeof ProjectItemsChangeInputSchema
>;

export const HighlightProjectMembershipSchema = z.enum([
  "explicit",
  "inherited",
  "explicit_and_inherited",
]);
export type HighlightProjectMembership = z.infer<
  typeof HighlightProjectMembershipSchema
>;

export interface ProjectHighlightEntry {
  readonly highlightId: string;
  readonly documentId: string | null;
  readonly membership: HighlightProjectMembership;
}

export interface ProjectMembershipSnapshot {
  readonly items: readonly ItemSubject[];
  readonly highlights: readonly {
    readonly id: string;
    readonly documentId: string | null;
  }[];
}

/** Lists each active Highlight once as explicit, inherited from a member Document, or both. */
export function resolveProjectHighlights(
  snapshot: ProjectMembershipSnapshot,
): readonly ProjectHighlightEntry[] {
  const memberDocumentIds = new Set<string>();
  const explicitHighlightIds = new Set<string>();

  for (const item of snapshot.items) {
    switch (item.kind) {
      case "document":
        memberDocumentIds.add(item.documentId);
        break;
      case "highlight":
        explicitHighlightIds.add(item.highlightId);
        break;
      case "note":
        break;
      default: {
        const exhaustive: never = item;
        return exhaustive;
      }
    }
  }

  const seen = new Set<string>();
  const entries: ProjectHighlightEntry[] = [];

  for (const highlight of snapshot.highlights) {
    if (seen.has(highlight.id)) continue;
    const isExplicit = explicitHighlightIds.has(highlight.id);
    const isInherited =
      highlight.documentId !== null &&
      memberDocumentIds.has(highlight.documentId);

    if (!isExplicit && !isInherited) continue;
    seen.add(highlight.id);

    const membership: HighlightProjectMembership =
      isExplicit && isInherited
        ? "explicit_and_inherited"
        : isExplicit
          ? "explicit"
          : "inherited";

    entries.push({
      highlightId: highlight.id,
      documentId: highlight.documentId,
      membership,
    });
  }

  return entries;
}
