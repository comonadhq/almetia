import {
  type AlmetiaDb,
  documents,
  highlights,
  notes,
  projectItems,
  projects,
} from "@almetia/db";
import {
  fromSubjectColumns,
  type HighlightProjectMembership,
  type ItemSubject,
  type ProjectStatus,
  resolveProjectHighlights,
  toSubjectColumns,
} from "@almetia/schemas";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

export interface ProjectSummaryDto {
  readonly id: string;
  readonly spaceId: string;
  readonly name: string;
  readonly descriptionMarkdown: string;
  readonly emailAlias: string | null;
  readonly status: ProjectStatus;
  readonly learningPaused: boolean;
  readonly documentCount: number;
  readonly highlightCount: number;
  readonly noteCount: number;
  readonly syncSeq: number;
  readonly syncXid: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectDetailDocumentDto {
  readonly id: string;
  readonly title: string;
  readonly author: string | null;
  readonly kind: string;
  readonly readingStatus: string;
  readonly brainStatus: string;
  readonly fetchStatus: string;
  readonly updatedAt: string;
}

export interface ProjectDetailHighlightDto {
  readonly id: string;
  readonly documentId: string | null;
  readonly documentTitle: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly color: string | null;
  readonly locationStart: string | null;
  readonly isFavorite: boolean;
  readonly membership: HighlightProjectMembership;
  readonly createdAt: string;
}

export interface ProjectDetailNoteDto {
  readonly id: string;
  readonly title: string;
  readonly slug: string;
  readonly bodyMarkdown: string;
  readonly updatedAt: string;
}

export interface ProjectDetailDto {
  readonly project: ProjectSummaryDto;
  readonly documents: readonly ProjectDetailDocumentDto[];
  readonly highlights: readonly ProjectDetailHighlightDto[];
  readonly notes: readonly ProjectDetailNoteDto[];
}

export interface ProjectItemsAddResult {
  readonly projectId: string;
  readonly addedCount: number;
  readonly alreadyPresentCount: number;
}

export interface ProjectItemsRemoveResult {
  readonly projectId: string;
  readonly removedCount: number;
}

export interface ProjectDeleteResult {
  readonly id: string;
  readonly deletedAt: string;
  readonly removedMembershipCount: number;
}

export type ProjectOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string };

function asProjectStatus(value: string): ProjectStatus {
  return value === "archived" ? "archived" : "active";
}

function extractPgConstraintName(error: unknown): string | null {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current === "object") {
      if (
        "constraint_name" in current &&
        typeof current.constraint_name === "string"
      ) {
        return current.constraint_name;
      }
      if ("constraint" in current && typeof current.constraint === "string") {
        return current.constraint;
      }
      current = "cause" in current ? current.cause : null;
    } else {
      break;
    }
  }
  return null;
}

function projectUniqueConflictMessage(error: unknown): string {
  const constraint = extractPgConstraintName(error);
  if (constraint === "projects_space_email_alias_uidx") {
    return "A Project with this email alias already exists";
  }
  return "A Project with this name already exists";
}

function isPgErrorCode(error: unknown, code: string): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current === "object") {
      if ("code" in current && current.code === code) {
        return true;
      }
      current = "cause" in current ? current.cause : null;
    } else {
      break;
    }
  }
  return false;
}

function subjectKey(subject: ItemSubject): string {
  switch (subject.kind) {
    case "document":
      return `document:${subject.documentId}`;
    case "highlight":
      return `highlight:${subject.highlightId}`;
    case "note":
      return `note:${subject.noteId}`;
    default: {
      const exhaustive: never = subject;
      return exhaustive;
    }
  }
}

function deduplicateSubjects(items: readonly ItemSubject[]): ItemSubject[] {
  const seen = new Set<string>();
  const unique: ItemSubject[] = [];
  for (const item of items) {
    const key = subjectKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  unique.sort((left, right) => {
    const leftKey = subjectKey(left);
    const rightKey = subjectKey(right);
    if (leftKey < rightKey) return -1;
    if (leftKey > rightKey) return 1;
    return 0;
  });
  return unique;
}

function serializeProject(
  row: {
    readonly id: string;
    readonly spaceId: string;
    readonly name: string;
    readonly descriptionMarkdown: string;
    readonly emailAlias: string | null;
    readonly status: string;
    readonly learningPaused: boolean;
    readonly syncSeq: number;
    readonly syncXid: number;
    readonly createdAt: Date;
    readonly updatedAt: Date;
  },
  counts: {
    readonly documentCount: number;
    readonly highlightCount: number;
    readonly noteCount: number;
  },
): ProjectSummaryDto {
  return {
    id: row.id,
    spaceId: row.spaceId,
    name: row.name,
    descriptionMarkdown: row.descriptionMarkdown,
    emailAlias: row.emailAlias,
    status: asProjectStatus(row.status),
    learningPaused: row.learningPaused,
    documentCount: counts.documentCount,
    highlightCount: counts.highlightCount,
    noteCount: counts.noteCount,
    syncSeq: row.syncSeq,
    syncXid: row.syncXid,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createProject(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly name: string;
    readonly descriptionMarkdown: string;
    readonly emailAlias?: string | null | undefined;
  },
): Promise<ProjectOutcome<ProjectSummaryDto>> {
  const trimmedName = input.name.trim();
  try {
    const inserted = await tx.transaction(async (sp) =>
      sp
        .insert(projects)
        .values({
          spaceId,
          name: trimmedName,
          descriptionMarkdown: input.descriptionMarkdown,
          emailAlias: input.emailAlias ?? null,
        })
        .returning(),
    );
    const row = inserted[0];
    if (row === undefined) {
      throw new Error("Project insert returned no row");
    }
    return {
      kind: "ok",
      value: serializeProject(row, {
        documentCount: 0,
        highlightCount: 0,
        noteCount: 0,
      }),
    };
  } catch (error) {
    if (isPgErrorCode(error, "23505")) {
      return {
        kind: "conflict",
        message: projectUniqueConflictMessage(error),
      };
    }
    throw error;
  }
}

export async function updateProject(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly id: string;
    readonly name?: string | undefined;
    readonly descriptionMarkdown?: string | undefined;
    readonly emailAlias?: string | null | undefined;
    readonly status?: ProjectStatus | undefined;
    readonly learningPaused?: boolean | undefined;
  },
): Promise<ProjectOutcome<ProjectSummaryDto>> {
  const existingRows = await tx
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, input.id),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1)
    .for("update");
  const existing = existingRows[0];
  if (existing === undefined) {
    return { kind: "not_found", message: "Project not found" };
  }

  const patch: {
    name?: string;
    descriptionMarkdown?: string;
    emailAlias?: string | null;
    status?: ProjectStatus;
    learningPaused?: boolean;
  } = {};
  if (input.name !== undefined) {
    patch.name = input.name.trim();
  }
  if (input.descriptionMarkdown !== undefined) {
    patch.descriptionMarkdown = input.descriptionMarkdown;
  }
  if (input.emailAlias !== undefined) {
    patch.emailAlias = input.emailAlias;
  }
  if (input.status !== undefined) {
    patch.status = input.status;
  }
  if (input.learningPaused !== undefined) {
    patch.learningPaused = input.learningPaused;
  }

  let updatedRow = existing;
  if (Object.keys(patch).length > 0) {
    try {
      const rows = await tx.transaction(async (sp) =>
        sp
          .update(projects)
          .set(patch)
          .where(
            and(
              eq(projects.spaceId, spaceId),
              eq(projects.id, input.id),
              isNull(projects.deletedAt),
            ),
          )
          .returning(),
      );
      const first = rows[0];
      if (first === undefined) {
        return { kind: "not_found", message: "Project not found" };
      }
      updatedRow = first;
    } catch (error) {
      if (isPgErrorCode(error, "23505")) {
        return {
          kind: "conflict",
          message: projectUniqueConflictMessage(error),
        };
      }
      throw error;
    }
  }

  const countsMap = await loadProjectCounts(tx, spaceId, [updatedRow.id]);
  const counts = countsMap.get(updatedRow.id) ?? {
    documentCount: 0,
    highlightCount: 0,
    noteCount: 0,
  };
  return { kind: "ok", value: serializeProject(updatedRow, counts) };
}

export async function deleteProject(
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string,
): Promise<ProjectOutcome<ProjectDeleteResult>> {
  const now = new Date();
  const deletedProjects = await tx
    .update(projects)
    .set({ deletedAt: now })
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, projectId),
        isNull(projects.deletedAt),
      ),
    )
    .returning({ id: projects.id, deletedAt: projects.deletedAt });

  const deleted = deletedProjects[0];
  if (deleted === undefined) {
    return { kind: "not_found", message: "Project not found" };
  }

  const tombstoned = await tx
    .update(projectItems)
    .set({ deletedAt: now })
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        eq(projectItems.projectId, projectId),
        isNull(projectItems.deletedAt),
      ),
    )
    .returning({ id: projectItems.id });

  return {
    kind: "ok",
    value: {
      id: deleted.id,
      deletedAt: (deleted.deletedAt ?? now).toISOString(),
      removedMembershipCount: tombstoned.length,
    },
  };
}

async function loadAgentHighlightDocumentIds(
  tx: AlmetiaDb,
  docIds: ReadonlySet<string>,
): Promise<Set<string>> {
  if (docIds.size === 0) return new Set<string>();
  const rows = Array.from(
    await tx.execute<{ id: string }>(
      sql`select id::text as id from private.grant_document_ids('highlights:read') as id`,
    ),
  );
  return new Set(rows.map((r) => r.id).filter((id) => docIds.has(id)));
}

async function loadProjectCounts(
  tx: AlmetiaDb,
  spaceId: string,
  projectIds: readonly string[],
  options?: { readonly isAgent?: boolean },
): Promise<
  Map<
    string,
    {
      readonly documentCount: number;
      readonly highlightCount: number;
      readonly noteCount: number;
    }
  >
> {
  const result = new Map<
    string,
    {
      readonly documentCount: number;
      readonly highlightCount: number;
      readonly noteCount: number;
    }
  >();
  if (projectIds.length === 0) return result;

  const memberships = await tx
    .select({
      projectId: projectItems.projectId,
      documentId: projectItems.documentId,
      highlightId: projectItems.highlightId,
      noteId: projectItems.noteId,
    })
    .from(projectItems)
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        inArray(projectItems.projectId, [...projectIds]),
        isNull(projectItems.deletedAt),
      ),
    );

  const allDocIds = new Set<string>();
  const allHlIds = new Set<string>();
  const allNoteIds = new Set<string>();
  const byProject = new Map<string, ItemSubject[]>();

  for (const row of memberships) {
    const parsed = fromSubjectColumns({
      documentId: row.documentId,
      highlightId: row.highlightId,
      noteId: row.noteId,
    });
    if (!parsed.ok) continue;
    const list = byProject.get(row.projectId) ?? [];
    list.push(parsed.value);
    byProject.set(row.projectId, list);
    switch (parsed.value.kind) {
      case "document":
        allDocIds.add(parsed.value.documentId);
        break;
      case "highlight":
        allHlIds.add(parsed.value.highlightId);
        break;
      case "note":
        allNoteIds.add(parsed.value.noteId);
        break;
      default: {
        const exhaustive: never = parsed.value;
        return exhaustive;
      }
    }
  }

  const activeDocIds =
    allDocIds.size > 0
      ? new Set(
          (
            await tx
              .select({ id: documents.id })
              .from(documents)
              .where(
                and(
                  eq(documents.spaceId, spaceId),
                  inArray(documents.id, Array.from(allDocIds)),
                  isNull(documents.deletedAt),
                ),
              )
          ).map((r) => r.id),
        )
      : new Set<string>();

  const activeNoteIds =
    allNoteIds.size > 0
      ? new Set(
          (
            await tx
              .select({ id: notes.id })
              .from(notes)
              .where(
                and(
                  eq(notes.spaceId, spaceId),
                  inArray(notes.id, Array.from(allNoteIds)),
                  isNull(notes.deletedAt),
                ),
              )
          ).map((r) => r.id),
        )
      : new Set<string>();

  const highlightDocIds =
    options?.isAgent === true
      ? await loadAgentHighlightDocumentIds(tx, allDocIds)
      : activeDocIds;

  const highlightFilters = [];
  if (allHlIds.size > 0) {
    highlightFilters.push(inArray(highlights.id, Array.from(allHlIds)));
  }
  if (highlightDocIds.size > 0) {
    highlightFilters.push(
      inArray(highlights.documentId, Array.from(highlightDocIds)),
    );
  }

  const activeHighlights =
    highlightFilters.length > 0
      ? await tx
          .select({
            id: highlights.id,
            documentId: highlights.documentId,
          })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              isNull(highlights.deletedAt),
              or(...highlightFilters),
            ),
          )
      : [];

  for (const projectId of projectIds) {
    const rawItems = byProject.get(projectId) ?? [];
    const docIds = new Set<string>();
    const noteIds = new Set<string>();
    const highlightItems: ItemSubject[] = [];
    for (const item of rawItems) {
      switch (item.kind) {
        case "document":
          if (activeDocIds.has(item.documentId)) {
            docIds.add(item.documentId);
          }
          if (highlightDocIds.has(item.documentId)) {
            highlightItems.push(item);
          }
          break;
        case "highlight":
          highlightItems.push(item);
          break;
        case "note":
          if (activeNoteIds.has(item.noteId)) {
            noteIds.add(item.noteId);
          }
          break;
        default: {
          const exhaustive: never = item;
          return exhaustive;
        }
      }
    }
    const resolvedHighlights = resolveProjectHighlights({
      items: highlightItems,
      highlights: activeHighlights,
    });
    result.set(projectId, {
      documentCount: docIds.size,
      highlightCount: resolvedHighlights.length,
      noteCount: noteIds.size,
    });
  }

  return result;
}

export async function listProjects(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly status?: ProjectStatus | undefined;
    readonly limit: number;
    readonly offset?: number | undefined;
  },
  options?: { readonly isAgent?: boolean },
): Promise<readonly ProjectSummaryDto[]> {
  const conditions = [
    eq(projects.spaceId, spaceId),
    isNull(projects.deletedAt),
  ];
  if (input.status !== undefined) {
    conditions.push(eq(projects.status, input.status));
  }

  const rows = await tx
    .select()
    .from(projects)
    .where(and(...conditions))
    .orderBy(desc(projects.updatedAt), asc(projects.name), asc(projects.id))
    .limit(input.limit)
    .offset(input.offset ?? 0);

  const countsMap = await loadProjectCounts(
    tx,
    spaceId,
    rows.map((r) => r.id),
    options,
  );

  return rows.map((row) =>
    serializeProject(
      row,
      countsMap.get(row.id) ?? {
        documentCount: 0,
        highlightCount: 0,
        noteCount: 0,
      },
    ),
  );
}

export async function addProjectItems(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
  },
  lockMembers = true,
): Promise<ProjectOutcome<ProjectItemsAddResult>> {
  const uniqueItems = deduplicateSubjects(input.items);

  try {
    return await tx.transaction(async (sp) => {
      const projectQuery = sp
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.spaceId, spaceId),
            eq(projects.id, input.projectId),
            isNull(projects.deletedAt),
          ),
        )
        .limit(1);
      const projectRows = await (lockMembers
        ? projectQuery.for("share")
        : projectQuery);
      if (projectRows[0] === undefined) {
        return { kind: "not_found", message: "Project not found" } as const;
      }

      const docIds: string[] = [];
      const hlIds: string[] = [];
      const noteIds: string[] = [];
      for (const item of uniqueItems) {
        switch (item.kind) {
          case "document":
            docIds.push(item.documentId);
            break;
          case "highlight":
            hlIds.push(item.highlightId);
            break;
          case "note":
            noteIds.push(item.noteId);
            break;
          default: {
            const exhaustive: never = item;
            return exhaustive;
          }
        }
      }

      if (docIds.length > 0) {
        const query = sp
          .select({ id: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, spaceId),
              inArray(documents.id, docIds),
              isNull(documents.deletedAt),
            ),
          )
          .orderBy(asc(documents.id));
        const foundDocs = await (lockMembers ? query.for("share") : query);
        if (foundDocs.length !== docIds.length) {
          return {
            kind: "not_found",
            message: "One or more Documents were not found in this Space",
          } as const;
        }
      }

      if (hlIds.length > 0) {
        const query = sp
          .select({ id: highlights.id })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              inArray(highlights.id, hlIds),
              isNull(highlights.deletedAt),
            ),
          )
          .orderBy(asc(highlights.id));
        const foundHighlights = await (lockMembers
          ? query.for("share")
          : query);
        if (foundHighlights.length !== hlIds.length) {
          return {
            kind: "not_found",
            message: "One or more Highlights were not found in this Space",
          } as const;
        }
      }

      if (noteIds.length > 0) {
        const query = sp
          .select({ id: notes.id })
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              inArray(notes.id, noteIds),
              isNull(notes.deletedAt),
            ),
          )
          .orderBy(asc(notes.id));
        const foundNotes = await (lockMembers ? query.for("share") : query);
        if (foundNotes.length !== noteIds.length) {
          return {
            kind: "not_found",
            message: "One or more Notes were not found in this Space",
          } as const;
        }
      }

      let addedCount = 0;
      let alreadyPresentCount = 0;

      for (const item of uniqueItems) {
        const cols = toSubjectColumns(item);
        const inserted = await sp
          .insert(projectItems)
          .values({
            spaceId,
            projectId: input.projectId,
            documentId: cols.documentId,
            highlightId: cols.highlightId,
            noteId: cols.noteId,
          })
          .onConflictDoNothing()
          .returning({ id: projectItems.id });

        if (inserted.length > 0) {
          addedCount += 1;
        } else {
          alreadyPresentCount += 1;
        }
      }

      return {
        kind: "ok",
        value: {
          projectId: input.projectId,
          addedCount,
          alreadyPresentCount,
        },
      } as const;
    });
  } catch (error) {
    if (isPgErrorCode(error, "23503")) {
      return {
        kind: "not_found",
        message: "Target Project or item was not found in this Space",
      };
    }
    throw error;
  }
}

export async function removeProjectItems(
  tx: AlmetiaDb,
  spaceId: string,
  input: {
    readonly projectId: string;
    readonly items: readonly ItemSubject[];
  },
  lockProject = true,
): Promise<ProjectOutcome<ProjectItemsRemoveResult>> {
  const projectQuery = tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, input.projectId),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1);
  const projectRows = await (lockProject
    ? projectQuery.for("share")
    : projectQuery);
  if (projectRows[0] === undefined) {
    return { kind: "not_found", message: "Project not found" };
  }

  const uniqueItems = deduplicateSubjects(input.items);
  const docIds: string[] = [];
  const hlIds: string[] = [];
  const noteIds: string[] = [];

  for (const item of uniqueItems) {
    switch (item.kind) {
      case "document":
        docIds.push(item.documentId);
        break;
      case "highlight":
        hlIds.push(item.highlightId);
        break;
      case "note":
        noteIds.push(item.noteId);
        break;
      default: {
        const exhaustive: never = item;
        return exhaustive;
      }
    }
  }

  const predicates = [];
  if (docIds.length > 0) {
    predicates.push(inArray(projectItems.documentId, docIds));
  }
  if (hlIds.length > 0) {
    predicates.push(inArray(projectItems.highlightId, hlIds));
  }
  if (noteIds.length > 0) {
    predicates.push(inArray(projectItems.noteId, noteIds));
  }

  if (predicates.length === 0) {
    return {
      kind: "ok",
      value: { projectId: input.projectId, removedCount: 0 },
    };
  }

  const tombstoned = await tx
    .update(projectItems)
    .set({ deletedAt: new Date() })
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        eq(projectItems.projectId, input.projectId),
        isNull(projectItems.deletedAt),
        or(...predicates),
      ),
    )
    .returning({ id: projectItems.id });

  return {
    kind: "ok",
    value: {
      projectId: input.projectId,
      removedCount: tombstoned.length,
    },
  };
}

export async function getProjectDetail(
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string,
  options?: { readonly isAgent?: boolean },
): Promise<ProjectOutcome<ProjectDetailDto>> {
  const projectRows = await tx
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.id, projectId),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1);

  const projectRow = projectRows[0];
  if (projectRow === undefined) {
    return { kind: "not_found", message: "Project not found" };
  }

  const membershipRows = await tx
    .select({
      documentId: projectItems.documentId,
      highlightId: projectItems.highlightId,
      noteId: projectItems.noteId,
    })
    .from(projectItems)
    .where(
      and(
        eq(projectItems.spaceId, spaceId),
        eq(projectItems.projectId, projectId),
        isNull(projectItems.deletedAt),
      ),
    );

  const docIds = new Set<string>();
  const explicitHighlightIds = new Set<string>();
  const noteIds = new Set<string>();

  for (const row of membershipRows) {
    const parsed = fromSubjectColumns({
      documentId: row.documentId,
      highlightId: row.highlightId,
      noteId: row.noteId,
    });
    if (!parsed.ok) continue;
    switch (parsed.value.kind) {
      case "document":
        docIds.add(parsed.value.documentId);
        break;
      case "highlight":
        explicitHighlightIds.add(parsed.value.highlightId);
        break;
      case "note":
        noteIds.add(parsed.value.noteId);
        break;
      default: {
        const exhaustive: never = parsed.value;
        return exhaustive;
      }
    }
  }

  const activeDocs =
    docIds.size > 0
      ? await tx
          .select({
            id: documents.id,
            title: documents.title,
            author: documents.author,
            kind: documents.kind,
            readingStatus: documents.readingStatus,
            brainStatus: documents.brainStatus,
            fetchStatus: documents.fetchStatus,
            updatedAt: documents.updatedAt,
          })
          .from(documents)
          .where(
            and(
              eq(documents.spaceId, spaceId),
              inArray(documents.id, Array.from(docIds)),
              isNull(documents.deletedAt),
            ),
          )
          .orderBy(desc(documents.updatedAt))
      : [];

  const activeDocIdSet = new Set(activeDocs.map((d) => d.id));
  const highlightDocIdSet =
    options?.isAgent === true
      ? await loadAgentHighlightDocumentIds(tx, docIds)
      : activeDocIdSet;
  const docTitleById = new Map(activeDocs.map((d) => [d.id, d.title]));

  const activeNotes =
    noteIds.size > 0
      ? await tx
          .select({
            id: notes.id,
            title: notes.title,
            slug: notes.slug,
            bodyMarkdown: notes.bodyMarkdown,
            updatedAt: notes.updatedAt,
          })
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceId),
              inArray(notes.id, Array.from(noteIds)),
              isNull(notes.deletedAt),
            ),
          )
          .orderBy(desc(notes.updatedAt))
      : [];

  const highlightFilters = [];
  if (explicitHighlightIds.size > 0) {
    highlightFilters.push(
      inArray(highlights.id, Array.from(explicitHighlightIds)),
    );
  }
  if (highlightDocIdSet.size > 0) {
    highlightFilters.push(
      inArray(highlights.documentId, Array.from(highlightDocIdSet)),
    );
  }

  const candidateHighlights =
    highlightFilters.length > 0
      ? await tx
          .select({
            id: highlights.id,
            documentId: highlights.documentId,
            attributedWork: highlights.attributedWork,
            attributedTo: highlights.attributedTo,
            text: highlights.text,
            note: highlights.note,
            color: highlights.color,
            locationStart: highlights.locationStart,
            isFavorite: highlights.isFavorite,
            createdAt: highlights.createdAt,
          })
          .from(highlights)
          .where(
            and(
              eq(highlights.spaceId, spaceId),
              isNull(highlights.deletedAt),
              or(...highlightFilters),
            ),
          )
          .orderBy(desc(highlights.createdAt))
      : [];

  const missingDocIds = Array.from(
    new Set(
      candidateHighlights
        .map((h) => h.documentId)
        .filter((id): id is string => id !== null && !docTitleById.has(id)),
    ),
  );
  if (missingDocIds.length > 0) {
    const extraDocs = await tx
      .select({ id: documents.id, title: documents.title })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          inArray(documents.id, missingDocIds),
          isNull(documents.deletedAt),
        ),
      );
    for (const d of extraDocs) {
      docTitleById.set(d.id, d.title);
    }
  }

  const highlightItems: ItemSubject[] = [
    ...Array.from(highlightDocIdSet).map((documentId): ItemSubject => ({
      kind: "document",
      documentId,
    })),
    ...Array.from(explicitHighlightIds).map((highlightId): ItemSubject => ({
      kind: "highlight",
      highlightId,
    })),
  ];

  const resolvedEntries = resolveProjectHighlights({
    items: highlightItems,
    highlights: candidateHighlights.map((h) => ({
      id: h.id,
      documentId: h.documentId,
    })),
  });

  const highlightById = new Map(candidateHighlights.map((h) => [h.id, h]));
  const detailHighlights: ProjectDetailHighlightDto[] = [];
  for (const entry of resolvedEntries) {
    const row = highlightById.get(entry.highlightId);
    if (row === undefined) continue;
    detailHighlights.push({
      id: row.id,
      documentId:
        row.documentId !== null && docTitleById.has(row.documentId)
          ? row.documentId
          : null,
      documentTitle:
        row.documentId !== null
          ? (docTitleById.get(row.documentId) ?? null)
          : (row.attributedWork ?? row.attributedTo ?? null),
      text: row.text,
      note: row.note,
      color: row.color,
      locationStart: row.locationStart,
      isFavorite: row.isFavorite,
      membership: entry.membership,
      createdAt: row.createdAt.toISOString(),
    });
  }

  const projectSummary = serializeProject(projectRow, {
    documentCount: activeDocs.length,
    highlightCount: detailHighlights.length,
    noteCount: activeNotes.length,
  });

  return {
    kind: "ok",
    value: {
      project: projectSummary,
      documents: activeDocs.map((d) => ({
        ...d,
        updatedAt: d.updatedAt.toISOString(),
      })),
      highlights: detailHighlights,
      notes: activeNotes.map((n) => ({
        ...n,
        updatedAt: n.updatedAt.toISOString(),
      })),
    },
  };
}
