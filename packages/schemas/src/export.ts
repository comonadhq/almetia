import { z } from "zod";
import { HighlightProvenanceSchema } from "./highlights";
import {
  MAX_MEDIA_BYTES,
  MediaIdSchema,
  MediaMimeSchema,
  MediaOriginSchema,
  MediaSha256Schema,
} from "./media";
import { type KnowledgeEntityType, KnowledgeEntityTypeSchema } from "./notes";
import { ProjectEmailAliasSchema, ProjectStatusSchema } from "./projects";
import {
  ExposureSurfaceSchema,
  LearningEnrolmentStatusSchema,
  ReviewModeSchema,
  ReviewRatingSchema,
} from "./review";
import {
  BrainStateSchema,
  KnowledgeRelationSchema,
  RecallModeSchema,
  TriageStateSchema,
} from "./sync";

export const SourceKindSchema = z.enum([
  "kindle_cloud",
  "kindle_usb",
  "readwise_import",
  "web_clip",
  "apple_books",
  "kobo",
  "newsletter",
  "manual",
  "rss",
  "telegram",
  "google_play_books",
  "pocket",
  "instapaper",
]);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const DocumentKindSchema = z.enum([
  "book",
  "web",
  "pdf",
  "epub",
  "newsletter",
  "video",
  "podcast",
  "image",
]);
export type DocumentKind = z.infer<typeof DocumentKindSchema>;

export const FetchStatusSchema = z.enum([
  "pending",
  "fetching",
  "ready",
  "failed",
]);
export type FetchStatus = z.infer<typeof FetchStatusSchema>;

export const SPACE_DELETE_CONFIRMATION = "DELETE MY SPACE" as const;

export const SpaceDeleteInputSchema = z.strictObject({
  confirmation: z.literal(SPACE_DELETE_CONFIRMATION),
});
export type SpaceDeleteInput = z.infer<typeof SpaceDeleteInputSchema>;

export const SpaceDeleteResultSchema = z.strictObject({
  deleted: z.literal(true),
  spaceId: z.uuid(),
  userId: z.uuid(),
  deletionPath: z.enum(["auth_admin", "rpc"]),
  stripeCancelled: z.boolean(),
});
export type SpaceDeleteResult = z.infer<typeof SpaceDeleteResultSchema>;

const IsoDatetimeSchema = z.iso.datetime({ offset: true });
const JsonObjectSchema = z.record(z.string(), z.unknown());

export const ExportScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("space"),
  }),
  z.strictObject({
    kind: z.literal("project"),
    projectId: z.uuid(),
    projectName: z.string().min(1),
  }),
]);
export type ExportScope = z.infer<typeof ExportScopeSchema>;

export const ExportSourceSchema = z.strictObject({
  id: z.uuid(),
  kind: SourceKindSchema,
  name: z.string().min(1),
  externalId: z.string().nullable(),
  cursor: JsonObjectSchema.optional(),
  lastSyncedAt: IsoDatetimeSchema.nullable(),
  createdAt: IsoDatetimeSchema,
  updatedAt: IsoDatetimeSchema,
});
export type ExportSource = z.infer<typeof ExportSourceSchema>;

export const ExportProjectSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  descriptionMarkdown: z.string(),
  status: ProjectStatusSchema,
  learningPaused: z.boolean(),
  emailAlias: ProjectEmailAliasSchema.nullable().optional(),
  createdAt: IsoDatetimeSchema,
  updatedAt: IsoDatetimeSchema,
});
export type ExportProject = z.infer<typeof ExportProjectSchema>;

export const ExportDocumentSchema = z.strictObject({
  id: z.uuid(),
  sourceId: z.uuid().nullable(),
  kind: DocumentKindSchema,
  title: z.string().min(1),
  author: z.string().nullable(),
  canonicalUrl: z.string().nullable(),
  asin: z.string().nullable(),
  externalId: z.string().nullable(),
  readingStatus: TriageStateSchema,
  brainStatus: BrainStateSchema,
  fetchStatus: FetchStatusSchema,
  readingProgress: z.number().min(0).max(1),
  lastReadAt: IsoDatetimeSchema.nullable().default(null),
  wordCount: z.number().int().nonnegative().nullable(),
  aiSummary: z.string().nullable(),
  metadata: JsonObjectSchema,
  mediaIds: z.array(MediaIdSchema).default([]),
  createdAt: IsoDatetimeSchema,
  updatedAt: IsoDatetimeSchema,
});
export type ExportDocument = z.infer<typeof ExportDocumentSchema>;

export const ExportSnapshotSchema = z.strictObject({
  id: z.uuid(),
  documentId: z.uuid(),
  markdownContent: z.string(),
  sanitizedHtml: z.string().nullable(),
  extractedWith: z.string().min(1),
  contentHash: z.string().min(1),
  mediaIds: z.array(MediaIdSchema).default([]),
  capturedAt: IsoDatetimeSchema,
  createdAt: IsoDatetimeSchema,
  updatedAt: IsoDatetimeSchema,
});
export type ExportSnapshot = z.infer<typeof ExportSnapshotSchema>;

export const ExportMediaItemSchema = z.strictObject({
  id: MediaIdSchema,
  path: z.string().regex(/^media\/[0-9a-f-]{36}\.(jpg|png|webp|gif|avif)$/),
  contentHash: MediaSha256Schema,
  mimeType: MediaMimeSchema,
  byteSize: z.number().int().min(1).max(MAX_MEDIA_BYTES),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  origin: MediaOriginSchema,
  sourceUrl: z.string().nullable(),
  createdAt: IsoDatetimeSchema,
  updatedAt: IsoDatetimeSchema,
});
export type ExportMediaItem = z.infer<typeof ExportMediaItemSchema>;

export const ExportMediaDownloadSchema = z.strictObject({
  mediaId: MediaIdSchema,
  path: z.string().regex(/^media\/[0-9a-f-]{36}\.(jpg|png|webp|gif|avif)$/),
  contentHash: MediaSha256Schema,
  byteSize: z.number().int().min(1).max(MAX_MEDIA_BYTES),
  url: z.url(),
  expiresAt: IsoDatetimeSchema,
});
export type ExportMediaDownload = z.infer<typeof ExportMediaDownloadSchema>;

export const ExportHighlightSchema = z
  .strictObject({
    id: z.uuid(),
    documentId: z.uuid().nullable(),
    text: z.string().min(1),
    note: z.string().nullable(),
    color: z.string().nullable(),
    locationStart: z.string().nullable(),
    locationEnd: z.string().nullable(),
    chapter: z.string().nullable(),
    anchor: JsonObjectSchema,
    provenance: HighlightProvenanceSchema.nullable(),
    attributedTo: z.string().nullable(),
    attributedWork: z.string().nullable(),
    attributedUrl: z.string().nullable(),
    attributedLocator: z.string().nullable(),
    convertedFromDocumentId: z.uuid().nullable(),
    contentHash: z.string().min(1),
    importExternalId: z.string().nullable(),
    importExternalIds: z.array(z.string().min(1)).default([]),
    importContentHash: z.string().nullable(),
    isFavorite: z.boolean(),
    createdAt: IsoDatetimeSchema,
    updatedAt: IsoDatetimeSchema,
  })
  .refine(
    (h) =>
      (h.documentId !== null && h.provenance === null) ||
      (h.documentId === null && h.provenance !== null),
    {
      message:
        "Highlight must have either documentId (with null provenance) or provenance (with null documentId)",
    },
  );
export type ExportHighlight = z.infer<typeof ExportHighlightSchema>;

export const ExportNoteSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().min(1),
  slug: z.string().min(1),
  bodyMarkdown: z.string(),
  createdAt: IsoDatetimeSchema,
  updatedAt: IsoDatetimeSchema,
});
export type ExportNote = z.infer<typeof ExportNoteSchema>;

export const ExportTagSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1),
  slug: z.string().min(1),
  color: z.string().nullable(),
  createdAt: IsoDatetimeSchema,
  updatedAt: IsoDatetimeSchema,
});
export type ExportTag = z.infer<typeof ExportTagSchema>;

export const ExportProjectItemSchema = z
  .strictObject({
    id: z.uuid(),
    projectId: z.uuid(),
    documentId: z.uuid().nullable(),
    highlightId: z.uuid().nullable(),
    noteId: z.uuid().nullable(),
    createdAt: IsoDatetimeSchema,
    updatedAt: IsoDatetimeSchema,
  })
  .refine(
    (item) =>
      Number(item.documentId !== null) +
        Number(item.highlightId !== null) +
        Number(item.noteId !== null) ===
      1,
    {
      message:
        "Project item must reference exactly one of documentId, highlightId, or noteId",
    },
  );
export type ExportProjectItem = z.infer<typeof ExportProjectItemSchema>;

export const ExportKnowledgeLinkSchema = z.strictObject({
  id: z.uuid(),
  fromType: KnowledgeEntityTypeSchema,
  fromId: z.uuid(),
  toType: KnowledgeEntityTypeSchema,
  toId: z.uuid(),
  relation: KnowledgeRelationSchema,
  createdAt: IsoDatetimeSchema,
});
export type ExportKnowledgeLink = z.infer<typeof ExportKnowledgeLinkSchema>;

export const ExportLearningEnrolmentSchema = z
  .strictObject({
    id: z.uuid(),
    highlightId: z.uuid().nullable(),
    noteId: z.uuid().nullable(),
    status: LearningEnrolmentStatusSchema,
    enrolledAt: IsoDatetimeSchema,
    createdAt: IsoDatetimeSchema,
    updatedAt: IsoDatetimeSchema,
  })
  .refine(
    (enrolment) =>
      Number(enrolment.highlightId !== null) +
        Number(enrolment.noteId !== null) ===
      1,
    {
      message:
        "Learning enrolment must reference exactly one of highlightId or noteId",
    },
  );
export type ExportLearningEnrolment = z.infer<
  typeof ExportLearningEnrolmentSchema
>;

export const ExportRecallCardSchema = z
  .strictObject({
    id: z.uuid(),
    highlightId: z.uuid().nullable(),
    noteId: z.uuid().nullable(),
    mode: RecallModeSchema,
    front: z.string().min(1),
    back: z.string().nullable(),
    dueAt: IsoDatetimeSchema,
    stability: z.number(),
    difficulty: z.number(),
    elapsedDays: z.number().int().nonnegative(),
    scheduledDays: z.number().int().nonnegative(),
    reps: z.number().int().nonnegative(),
    lapses: z.number().int().nonnegative(),
    state: z.number().int().min(0).max(3),
    lastReviewAt: IsoDatetimeSchema.nullable(),
    muted: z.boolean(),
    createdAt: IsoDatetimeSchema,
    updatedAt: IsoDatetimeSchema,
  })
  .refine(
    (card) =>
      Number(card.highlightId !== null) + Number(card.noteId !== null) === 1,
    {
      message:
        "Recall card must reference exactly one of highlightId or noteId",
    },
  );
export type ExportRecallCard = z.infer<typeof ExportRecallCardSchema>;

export const ExportReviewEventSchema = z
  .strictObject({
    id: z.uuid(),
    clientEventId: z.uuid(),
    mode: ReviewModeSchema,
    highlightId: z.uuid().nullable(),
    noteId: z.uuid().nullable(),
    cardId: z.uuid().nullable(),
    rating: ReviewRatingSchema.nullable(),
    surface: ExposureSurfaceSchema.nullable(),
    reviewedAt: IsoDatetimeSchema,
    clientReviewedAt: IsoDatetimeSchema.nullable(),
    receivedAt: IsoDatetimeSchema,
    durationMs: z.number().int().nonnegative().nullable(),
    resultSnapshot: JsonObjectSchema.nullable(),
    createdAt: IsoDatetimeSchema,
  })
  .refine(
    (event) =>
      Number(event.highlightId !== null) + Number(event.noteId !== null) === 1,
    {
      message:
        "Review event must reference exactly one of highlightId or noteId",
    },
  );
export type ExportReviewEvent = z.infer<typeof ExportReviewEventSchema>;

export const ExportManifestV1Schema = z.strictObject({
  formatVersion: z.literal(1),
  exportedAt: IsoDatetimeSchema,
  scope: ExportScopeSchema,
  space: z.strictObject({
    id: z.uuid(),
    name: z.string().nullable(),
  }),
  sources: z.array(ExportSourceSchema),
  projects: z.array(ExportProjectSchema),
  documents: z.array(ExportDocumentSchema),
  snapshots: z.array(ExportSnapshotSchema),
  media: z.array(ExportMediaItemSchema).default([]),
  highlights: z.array(ExportHighlightSchema),
  notes: z.array(ExportNoteSchema),
  tags: z.array(ExportTagSchema),
  projectItems: z.array(ExportProjectItemSchema),
  knowledgeLinks: z.array(ExportKnowledgeLinkSchema),
  learningEnrolments: z.array(ExportLearningEnrolmentSchema),
  recallCards: z.array(ExportRecallCardSchema),
  reviewEvents: z.array(ExportReviewEventSchema),
});
export type ExportManifestV1 = z.infer<typeof ExportManifestV1Schema>;

export const ExportMarkdownFileSchema = z.strictObject({
  path: z.string().min(1).max(512),
  content: z.string(),
});
export type ExportMarkdownFile = z.infer<typeof ExportMarkdownFileSchema>;

export const ExportBundleV1Schema = z.strictObject({
  formatVersion: z.literal(1),
  manifest: ExportManifestV1Schema,
  files: z.array(ExportMarkdownFileSchema),
  mediaDownloads: z.array(ExportMediaDownloadSchema).default([]),
});
export type ExportBundleV1 = z.infer<typeof ExportBundleV1Schema>;

export const ExportCreateInputSchema = z.strictObject({
  projectId: z.uuid().optional(),
});
export type ExportCreateInput = z.infer<typeof ExportCreateInputSchema>;

export const ExportRestoreInputSchema = z.strictObject({
  manifest: ExportManifestV1Schema,
});
export type ExportRestoreInput = z.infer<typeof ExportRestoreInputSchema>;

export const ExportRestoreCountsSchema = z.strictObject({
  sources: z.number().int().nonnegative(),
  projects: z.number().int().nonnegative(),
  documents: z.number().int().nonnegative(),
  snapshots: z.number().int().nonnegative(),
  highlights: z.number().int().nonnegative(),
  notes: z.number().int().nonnegative(),
  tags: z.number().int().nonnegative(),
  projectItems: z.number().int().nonnegative(),
  knowledgeLinks: z.number().int().nonnegative(),
  learningEnrolments: z.number().int().nonnegative(),
  recallCards: z.number().int().nonnegative(),
  reviewEvents: z.number().int().nonnegative(),
  chunksRebuilt: z.number().int().nonnegative(),
});
export type ExportRestoreCounts = z.infer<typeof ExportRestoreCountsSchema>;

export const ExportRestoreSummarySchema = z.strictObject({
  formatVersion: z.literal(1),
  spaceId: z.uuid(),
  restored: ExportRestoreCountsSchema,
  skippedReviewEvents: z.number().int().nonnegative(),
});
export type ExportRestoreSummary = z.infer<typeof ExportRestoreSummarySchema>;

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function slugifyExportSegment(value: string, fallback: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : fallback;
}

function yamlScalar(value: string | number | boolean | null): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  return JSON.stringify(value);
}

function formatFrontmatter(
  entries: readonly (readonly [string, string | number | boolean | null])[],
): string {
  const lines = ["---"];
  for (const [key, value] of entries) {
    lines.push(`${key}: ${yamlScalar(value)}`);
  }
  lines.push("---");
  return lines.join("\n");
}

function formatBlockquote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function isScopedEntity(
  type: KnowledgeEntityType,
  id: string,
  docIds: ReadonlySet<string>,
  highlightIds: ReadonlySet<string>,
  noteIds: ReadonlySet<string>,
): boolean {
  switch (type) {
    case "document":
      return docIds.has(id);
    case "highlight":
      return highlightIds.has(id);
    case "note":
      return noteIds.has(id);
    default: {
      const exhaustive: never = type;
      return exhaustive;
    }
  }
}

/** Filters a full Space manifest down to one Project and drops links targeting entities outside it. */
export function filterExportManifestForProject(
  manifest: ExportManifestV1,
  projectId: string,
): ExportManifestV1 | null {
  const project = manifest.projects.find((item) => item.id === projectId);
  if (project === undefined) {
    return null;
  }

  const projectItems = manifest.projectItems.filter(
    (item) => item.projectId === projectId,
  );
  const explicitDocIds = new Set<string>();
  const explicitHighlightIds = new Set<string>();
  const explicitNoteIds = new Set<string>();

  for (const item of projectItems) {
    if (item.documentId !== null) explicitDocIds.add(item.documentId);
    if (item.highlightId !== null) explicitHighlightIds.add(item.highlightId);
    if (item.noteId !== null) explicitNoteIds.add(item.noteId);
  }

  const includedDocIds = new Set<string>(explicitDocIds);
  const includedHighlightIds = new Set<string>();
  const highlights: ExportHighlight[] = [];

  for (const highlight of manifest.highlights) {
    const isExplicit = explicitHighlightIds.has(highlight.id);
    const isInherited =
      highlight.documentId !== null && explicitDocIds.has(highlight.documentId);
    if (!isExplicit && !isInherited) continue;
    includedHighlightIds.add(highlight.id);
    highlights.push(highlight);
    if (highlight.documentId !== null) {
      includedDocIds.add(highlight.documentId);
    }
  }

  const documents = manifest.documents.filter((doc) =>
    includedDocIds.has(doc.id),
  );
  const resolvedDocIds = new Set(documents.map((doc) => doc.id));
  const snapshots = manifest.snapshots.filter((snap) =>
    resolvedDocIds.has(snap.documentId),
  );
  const includedMediaIds = new Set<string>();
  for (const doc of documents) {
    for (const mediaId of doc.mediaIds) {
      includedMediaIds.add(mediaId);
    }
  }
  for (const snap of snapshots) {
    for (const mediaId of snap.mediaIds) {
      includedMediaIds.add(mediaId);
    }
  }
  const media = manifest.media.filter((item) => includedMediaIds.has(item.id));

  const sourceIds = new Set<string>();
  for (const doc of documents) {
    if (doc.sourceId !== null) {
      sourceIds.add(doc.sourceId);
    }
  }
  const sources = manifest.sources.filter((src) => sourceIds.has(src.id));

  const notes = manifest.notes.filter((note) => explicitNoteIds.has(note.id));
  const resolvedNoteIds = new Set(notes.map((note) => note.id));

  const resolvedProjectItems = projectItems.filter(
    (item) =>
      (item.documentId !== null && resolvedDocIds.has(item.documentId)) ||
      (item.highlightId !== null &&
        includedHighlightIds.has(item.highlightId)) ||
      (item.noteId !== null && resolvedNoteIds.has(item.noteId)),
  );

  const knowledgeLinks = manifest.knowledgeLinks.filter(
    (link) =>
      isScopedEntity(
        link.fromType,
        link.fromId,
        resolvedDocIds,
        includedHighlightIds,
        resolvedNoteIds,
      ) &&
      isScopedEntity(
        link.toType,
        link.toId,
        resolvedDocIds,
        includedHighlightIds,
        resolvedNoteIds,
      ),
  );

  const learningEnrolments = manifest.learningEnrolments.filter(
    (enrolment) =>
      (enrolment.highlightId !== null &&
        includedHighlightIds.has(enrolment.highlightId)) ||
      (enrolment.noteId !== null && resolvedNoteIds.has(enrolment.noteId)),
  );

  const recallCards = manifest.recallCards.filter(
    (card) =>
      (card.highlightId !== null &&
        includedHighlightIds.has(card.highlightId)) ||
      (card.noteId !== null && resolvedNoteIds.has(card.noteId)),
  );
  const includedCardIds = new Set(recallCards.map((card) => card.id));

  const reviewEvents = manifest.reviewEvents.filter(
    (event) =>
      (event.cardId === null || includedCardIds.has(event.cardId)) &&
      ((event.highlightId !== null &&
        includedHighlightIds.has(event.highlightId)) ||
        (event.noteId !== null && resolvedNoteIds.has(event.noteId))),
  );

  return {
    formatVersion: 1,
    exportedAt: manifest.exportedAt,
    scope: {
      kind: "project",
      projectId: project.id,
      projectName: project.name,
    },
    space: manifest.space,
    sources,
    projects: [project],
    documents,
    snapshots,
    media,
    highlights,
    notes,
    tags: [],
    projectItems: resolvedProjectItems,
    knowledgeLinks,
    learningEnrolments,
    recallCards,
    reviewEvents,
  };
}

/** Renders a deterministic `formatVersion: 1` export bundle containing `manifest.json` and readable Markdown files. */
export function renderExportBundle(manifest: ExportManifestV1): ExportBundleV1 {
  const files: ExportMarkdownFile[] = [];

  const scopeHeading =
    manifest.scope.kind === "space"
      ? `Space Export (${manifest.space.name ?? manifest.space.id})`
      : `Project Export: ${manifest.scope.projectName}`;

  const readmeLines = [
    `# ${scopeHeading}`,
    "",
    `- Format version: ${String(manifest.formatVersion)}`,
    `- Exported at: ${manifest.exportedAt}`,
    `- Space ID: ${manifest.space.id}`,
    `- Sources: ${String(manifest.sources.length)}`,
    `- Projects: ${String(manifest.projects.length)}`,
    `- Documents: ${String(manifest.documents.length)}`,
    `- Snapshots: ${String(manifest.snapshots.length)}`,
    `- Document Media: ${String(manifest.media.length)}`,
    `- Highlights: ${String(manifest.highlights.length)}`,
    `- Notes: ${String(manifest.notes.length)}`,
    `- Tags: ${String(manifest.tags.length)}`,
    `- Knowledge Links: ${String(manifest.knowledgeLinks.length)}`,
    `- Learning Enrolments: ${String(manifest.learningEnrolments.length)}`,
    `- Recall Cards: ${String(manifest.recallCards.length)}`,
    `- Review Events: ${String(manifest.reviewEvents.length)}`,
    "",
    "Restore this export losslessly by uploading `manifest.json` in Almetia Settings.",
    "",
  ];
  files.push({ path: "README.md", content: readmeLines.join("\n") });
  files.push({
    path: "manifest.json",
    content: `${JSON.stringify(manifest, null, 2)}\n`,
  });

  const latestSnapshotByDoc = new Map<string, ExportSnapshot>();
  const sortedSnapshots = [...manifest.snapshots].sort(
    (a, b) =>
      compareAscii(a.capturedAt, b.capturedAt) || compareAscii(a.id, b.id),
  );
  for (const snap of sortedSnapshots) {
    latestSnapshotByDoc.set(snap.documentId, snap);
  }

  const highlightsByDoc = new Map<string, ExportHighlight[]>();
  const standaloneHighlights: ExportHighlight[] = [];
  const sortedHighlights = [...manifest.highlights].sort(
    (a, b) =>
      compareAscii(a.createdAt, b.createdAt) || compareAscii(a.id, b.id),
  );
  for (const highlight of sortedHighlights) {
    if (highlight.documentId === null) {
      standaloneHighlights.push(highlight);
      continue;
    }
    const existing = highlightsByDoc.get(highlight.documentId);
    if (existing !== undefined) {
      existing.push(highlight);
    } else {
      highlightsByDoc.set(highlight.documentId, [highlight]);
    }
  }

  const sortedProjects = [...manifest.projects].sort((a, b) =>
    compareAscii(a.id, b.id),
  );
  for (const project of sortedProjects) {
    const slug = slugifyExportSegment(project.name, "project");
    const canonicalId = project.id.toLowerCase();
    const items = manifest.projectItems
      .filter((item) => item.projectId === project.id)
      .sort((a, b) => compareAscii(a.id, b.id));
    const sections = [
      formatFrontmatter([
        ["id", project.id],
        ["name", project.name],
        ["status", project.status],
        ["learningPaused", project.learningPaused],
        ["createdAt", project.createdAt],
        ["updatedAt", project.updatedAt],
      ]),
      "",
      `# ${project.name}`,
    ];
    if (project.descriptionMarkdown.trim().length > 0) {
      sections.push("", project.descriptionMarkdown.trim());
    }
    if (items.length > 0) {
      sections.push("", "## Members", "");
      for (const item of items) {
        if (item.documentId !== null) {
          sections.push(`- document: \`${item.documentId}\``);
        } else if (item.highlightId !== null) {
          sections.push(`- highlight: \`${item.highlightId}\``);
        } else if (item.noteId !== null) {
          sections.push(`- note: \`${item.noteId}\``);
        }
      }
    }
    sections.push("");
    files.push({
      path: `projects/${slug}-${canonicalId}.md`,
      content: sections.join("\n"),
    });
  }

  const sortedDocuments = [...manifest.documents].sort((a, b) =>
    compareAscii(a.id, b.id),
  );
  for (const doc of sortedDocuments) {
    const slug = slugifyExportSegment(doc.title, "document");
    const canonicalId = doc.id.toLowerCase();
    const latestSnapshot = latestSnapshotByDoc.get(doc.id);
    const docHighlights = highlightsByDoc.get(doc.id) ?? [];

    const sections = [
      formatFrontmatter([
        ["id", doc.id],
        ["kind", doc.kind],
        ["title", doc.title],
        ["author", doc.author],
        ["canonicalUrl", doc.canonicalUrl],
        ["asin", doc.asin],
        ["readingStatus", doc.readingStatus],
        ["brainStatus", doc.brainStatus],
        ["fetchStatus", doc.fetchStatus],
        ["readingProgress", doc.readingProgress],
        ["lastReadAt", doc.lastReadAt],
        ["createdAt", doc.createdAt],
        ["updatedAt", doc.updatedAt],
      ]),
      "",
      `# ${doc.title}`,
    ];

    if (
      latestSnapshot !== undefined &&
      latestSnapshot.markdownContent.trim().length > 0
    ) {
      sections.push("", latestSnapshot.markdownContent.trim());
    }

    if (docHighlights.length > 0) {
      sections.push("", "## Highlights");
      for (const highlight of docHighlights) {
        sections.push("", `### Highlight \`${highlight.id}\``, "");
        sections.push(formatBlockquote(highlight.text));
        if (highlight.note !== null && highlight.note.trim().length > 0) {
          sections.push("", `Note: ${highlight.note.trim()}`);
        }
        const metaParts: string[] = [];
        if (highlight.chapter !== null) {
          metaParts.push(`Chapter: ${highlight.chapter}`);
        }
        if (highlight.locationStart !== null) {
          metaParts.push(`Location: ${highlight.locationStart}`);
        }
        if (highlight.color !== null) {
          metaParts.push(`Color: ${highlight.color}`);
        }
        if (metaParts.length > 0) {
          sections.push("", metaParts.join(" | "));
        }
      }
    }

    sections.push("");
    files.push({
      path: `documents/${slug}-${canonicalId}.md`,
      content: sections.join("\n"),
    });
  }

  for (const highlight of standaloneHighlights) {
    const canonicalId = highlight.id.toLowerCase();
    const sections = [
      formatFrontmatter([
        ["id", highlight.id],
        ["provenance", highlight.provenance],
        ["attributedTo", highlight.attributedTo],
        ["attributedWork", highlight.attributedWork],
        ["attributedUrl", highlight.attributedUrl],
        ["attributedLocator", highlight.attributedLocator],
        ["convertedFromDocumentId", highlight.convertedFromDocumentId],
        ["isFavorite", highlight.isFavorite],
        ["createdAt", highlight.createdAt],
        ["updatedAt", highlight.updatedAt],
      ]),
      "",
      formatBlockquote(highlight.text),
    ];
    if (highlight.note !== null && highlight.note.trim().length > 0) {
      sections.push("", `Note: ${highlight.note.trim()}`);
    }
    sections.push("");
    files.push({
      path: `highlights/standalone/${canonicalId}.md`,
      content: sections.join("\n"),
    });
  }

  const sortedNotes = [...manifest.notes].sort((a, b) =>
    compareAscii(a.id, b.id),
  );
  for (const note of sortedNotes) {
    const slug = slugifyExportSegment(note.slug, "note");
    const canonicalId = note.id.toLowerCase();
    const sections = [
      formatFrontmatter([
        ["id", note.id],
        ["title", note.title],
        ["slug", note.slug],
        ["createdAt", note.createdAt],
        ["updatedAt", note.updatedAt],
      ]),
      "",
      `# ${note.title}`,
      "",
      note.bodyMarkdown,
      "",
    ];
    files.push({
      path: `notes/${slug}-${canonicalId}.md`,
      content: sections.join("\n"),
    });
  }

  files.sort((a, b) => compareAscii(a.path, b.path));

  return {
    formatVersion: 1,
    manifest,
    files,
    mediaDownloads: [],
  };
}

const CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table.push(crc >>> 0);
  }
  return table;
})();

function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) continue;
    const entry = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = entry ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_VERSION = 20;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_DOS_TIME = 0x0000;
const ZIP_DOS_DATE = 0x5c21;
const ZIP_MAX_ENTRIES = 0xfffe;
const ZIP_MAX_NAME_BYTES = 0xffff;
const ZIP_MAX_UINT32 = 0xfffffffe;

export type ZipArchiveEntry =
  ExportMarkdownFile | { readonly path: string; readonly bytes: Uint8Array };

export interface ZipBinaryEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** Encodes UTF-8 or binary export files into a deterministic PKZIP STORE archive without Node-only APIs. */
export function encodeZipArchive(
  files: readonly ZipArchiveEntry[],
): Uint8Array {
  if (files.length > ZIP_MAX_ENTRIES) {
    throw new RangeError(
      `Export contains ${String(files.length)} files, which exceeds maximum PKZIP entry count (${String(ZIP_MAX_ENTRIES)})`,
    );
  }

  const encoder = new TextEncoder();
  const prepared = files.map((file) => {
    const nameBytes = encoder.encode(file.path);
    if (nameBytes.length > ZIP_MAX_NAME_BYTES) {
      throw new RangeError(
        `Export path exceeds maximum PKZIP filename length (${String(ZIP_MAX_NAME_BYTES)} bytes)`,
      );
    }
    const dataBytes =
      "bytes" in file ? file.bytes : encoder.encode(file.content);
    if (dataBytes.length > ZIP_MAX_UINT32) {
      throw new RangeError(
        `Export entry ${file.path} exceeds maximum PKZIP entry size (${String(ZIP_MAX_UINT32)} bytes)`,
      );
    }
    const crc = computeCrc32(dataBytes);
    return { nameBytes, dataBytes, crc };
  });

  let localTotal = 0;
  let centralTotal = 0;
  for (const item of prepared) {
    localTotal += 30 + item.nameBytes.length + item.dataBytes.length;
    centralTotal += 46 + item.nameBytes.length;
  }
  if (localTotal > ZIP_MAX_UINT32 || centralTotal > ZIP_MAX_UINT32) {
    throw new RangeError(
      `Export archive exceeds maximum PKZIP 32-bit offset or directory size (${String(ZIP_MAX_UINT32)} bytes)`,
    );
  }

  const out = new Uint8Array(localTotal + centralTotal + 22);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const offsets: number[] = [];

  let cursor = 0;
  for (const item of prepared) {
    offsets.push(cursor);
    view.setUint32(cursor, ZIP_LOCAL_HEADER_SIG, true);
    view.setUint16(cursor + 4, ZIP_VERSION, true);
    view.setUint16(cursor + 6, ZIP_UTF8_FLAG, true);
    view.setUint16(cursor + 8, 0, true);
    view.setUint16(cursor + 10, ZIP_DOS_TIME, true);
    view.setUint16(cursor + 12, ZIP_DOS_DATE, true);
    view.setUint32(cursor + 14, item.crc, true);
    view.setUint32(cursor + 18, item.dataBytes.length, true);
    view.setUint32(cursor + 22, item.dataBytes.length, true);
    view.setUint16(cursor + 26, item.nameBytes.length, true);
    view.setUint16(cursor + 28, 0, true);
    cursor += 30;
    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.length;
    out.set(item.dataBytes, cursor);
    cursor += item.dataBytes.length;
  }

  const centralStart = cursor;
  for (let i = 0; i < prepared.length; i += 1) {
    const item = prepared[i];
    const offset = offsets[i];
    if (item === undefined || offset === undefined) continue;
    view.setUint32(cursor, ZIP_CENTRAL_HEADER_SIG, true);
    view.setUint16(cursor + 4, ZIP_VERSION, true);
    view.setUint16(cursor + 6, ZIP_VERSION, true);
    view.setUint16(cursor + 8, ZIP_UTF8_FLAG, true);
    view.setUint16(cursor + 10, 0, true);
    view.setUint16(cursor + 12, ZIP_DOS_TIME, true);
    view.setUint16(cursor + 14, ZIP_DOS_DATE, true);
    view.setUint32(cursor + 16, item.crc, true);
    view.setUint32(cursor + 20, item.dataBytes.length, true);
    view.setUint32(cursor + 24, item.dataBytes.length, true);
    view.setUint16(cursor + 28, item.nameBytes.length, true);
    view.setUint16(cursor + 30, 0, true);
    view.setUint16(cursor + 32, 0, true);
    view.setUint16(cursor + 34, 0, true);
    view.setUint16(cursor + 36, 0, true);
    view.setUint32(cursor + 38, 0, true);
    view.setUint32(cursor + 42, offset, true);
    cursor += 46;
    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.length;
  }

  view.setUint32(cursor, ZIP_EOCD_SIG, true);
  view.setUint16(cursor + 4, 0, true);
  view.setUint16(cursor + 6, 0, true);
  view.setUint16(cursor + 8, prepared.length, true);
  view.setUint16(cursor + 10, prepared.length, true);
  view.setUint32(cursor + 12, centralTotal, true);
  view.setUint32(cursor + 16, centralStart, true);
  view.setUint16(cursor + 20, 0, true);

  return out;
}

/** Reads raw binary entries from a PKZIP STORE archive and verifies every CRC32 checksum. */
export function listZipBinaryEntries(
  archive: Uint8Array,
): readonly ZipBinaryEntry[] {
  if (archive.byteLength < 22) {
    throw new Error("ZIP archive is too short");
  }
  const view = new DataView(
    archive.buffer,
    archive.byteOffset,
    archive.byteLength,
  );
  let eocdOffset = -1;
  const minOffset = Math.max(0, archive.byteLength - 65_557);
  for (let pos = archive.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) === ZIP_EOCD_SIG) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("ZIP End of Central Directory header not found");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  if (
    totalEntries === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    throw new Error("ZIP64 archives are not supported");
  }
  const decoder = new TextDecoder();
  const entries: ZipBinaryEntry[] = [];

  let cursor = centralOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > archive.byteLength) {
      throw new Error("Truncated ZIP central directory header");
    }
    if (view.getUint32(cursor, true) !== ZIP_CENTRAL_HEADER_SIG) {
      throw new Error("Invalid ZIP central directory signature");
    }
    const compression = view.getUint16(cursor + 10, true);
    if (compression !== 0) {
      throw new Error(
        `Unsupported ZIP compression method: ${String(compression)}`,
      );
    }
    const expectedCrc = view.getUint32(cursor + 16, true);
    const dataSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > archive.byteLength) {
      throw new Error("Truncated ZIP central directory filename");
    }
    const path = decoder.decode(archive.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLen + commentLen;

    if (localOffset + 30 > archive.byteLength) {
      throw new Error("Truncated ZIP local file header");
    }
    if (view.getUint32(localOffset, true) !== ZIP_LOCAL_HEADER_SIG) {
      throw new Error("Invalid ZIP local file header signature");
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + dataSize;
    if (dataEnd > archive.byteLength) {
      throw new Error("Truncated ZIP entry payload");
    }
    const dataBytes = archive.slice(dataStart, dataEnd);
    const actualCrc = computeCrc32(dataBytes);
    if (actualCrc !== expectedCrc) {
      throw new Error(`ZIP CRC32 mismatch for ${path}`);
    }
    entries.push({ path, bytes: dataBytes });
  }

  return entries;
}

/** Reads UTF-8 entries from a PKZIP STORE archive and verifies every CRC32 checksum. */
export function listZipEntries(
  archive: Uint8Array,
): readonly ExportMarkdownFile[] {
  const decoder = new TextDecoder();
  return listZipBinaryEntries(archive).map((entry) => ({
    path: entry.path,
    content: decoder.decode(entry.bytes),
  }));
}
