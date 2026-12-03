import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  documents,
  highlights,
  notes,
  projectItems,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { and, eq, isNull } from "drizzle-orm";
import {
  addProjectItems,
  createProject,
  deleteProject,
  getProjectDetail,
  listProjects,
  removeProjectItems,
  updateProject,
} from "./projects";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "aaaa5001-1111-4111-8111-111111111111";
const USER_B = "bbbb5002-2222-4222-8222-222222222222";

describe("Projects service", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let docAId = "";
  let docBId = "";
  let hlInheritedId = "";
  let hlBothId = "";
  let hlExplicitOnlyId = "";
  let noteAId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_A}, 'proj-a@almetia.test'), (${USER_B}, 'proj-b@almetia.test')
      on conflict (id) do nothing
    `;
    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    const spaceA = spaceRows.find((r) => r.ownerId === USER_A);
    const spaceB = spaceRows.find((r) => r.ownerId === USER_B);
    if (spaceA === undefined || spaceB === undefined) {
      throw new Error("Expected Spaces for test users");
    }
    spaceAId = spaceA.id;
    spaceBId = spaceB.id;

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [docA] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "book",
            title: "The Iliad",
            readingStatus: "archived",
            brainStatus: "evergreen",
          })
          .returning({ id: documents.id });
        const [docOther] = await tx
          .insert(documents)
          .values({
            spaceId: spaceAId,
            kind: "web",
            title: "Separate Essay",
            readingStatus: "archived",
            brainStatus: "evergreen",
          })
          .returning({ id: documents.id });
        if (docA === undefined || docOther === undefined) {
          throw new Error("Expected documents");
        }
        docAId = docA.id;

        const [h1] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: docA.id,
            text: "Inherited passage from Iliad",
            contentHash: "proj-svc-h1",
          })
          .returning({ id: highlights.id });
        const [h2] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: docA.id,
            text: "Both explicit and inherited passage",
            contentHash: "proj-svc-h2",
          })
          .returning({ id: highlights.id });
        const [h3] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceAId,
            documentId: docOther.id,
            text: "Explicit highlight from separate essay",
            contentHash: "proj-svc-h3",
          })
          .returning({ id: highlights.id });
        const [n1] = await tx
          .insert(notes)
          .values({
            spaceId: spaceAId,
            title: "Kleos Note",
            slug: "kleos-note",
            bodyMarkdown: "Notes on Homeric honor",
          })
          .returning({ id: notes.id });

        if (
          h1 === undefined ||
          h2 === undefined ||
          h3 === undefined ||
          n1 === undefined
        ) {
          throw new Error("Expected seed highlights and note");
        }
        hlInheritedId = h1.id;
        hlBothId = h2.id;
        hlExplicitOnlyId = h3.id;
        noteAId = n1.id;
      },
    );

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => {
        const [docB] = await tx
          .insert(documents)
          .values({
            spaceId: spaceBId,
            kind: "web",
            title: "Bob Private Doc",
          })
          .returning({ id: documents.id });
        if (docB === undefined) throw new Error("Expected Bob doc");
        docBId = docB.id;
      },
    );
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.close();
  });

  test("enforces case-insensitive trimmed uniqueness, allows post-delete reuse, and handles concurrent create races", async () => {
    const first = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "  Classics  ",
          descriptionMarkdown: "Ancient texts",
        }),
    );
    expect(first.kind).toBe("ok");
    if (first.kind !== "ok") return;
    expect(first.value.name).toBe("Classics");

    const dup = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "classics",
          descriptionMarkdown: "",
        }),
    );
    expect(dup.kind).toBe("conflict");

    const raceResults = await Promise.all([
      withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        (tx) =>
          createProject(tx, spaceAId, {
            name: "Concurrent Study",
            descriptionMarkdown: "",
          }),
      ),
      withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        (tx) =>
          createProject(tx, spaceAId, {
            name: "  concurrent study ",
            descriptionMarkdown: "",
          }),
      ),
    ]);
    const raceKinds = raceResults.map((r) => r.kind).sort();
    expect(raceKinds).toEqual(["conflict", "ok"]);

    const second = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "History",
          descriptionMarkdown: "",
        }),
    );
    expect(second.kind).toBe("ok");
    if (second.kind !== "ok") return;

    const renameConflict = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        updateProject(tx, spaceAId, {
          id: second.value.id,
          name: "CLASSICS",
        }),
    );
    expect(renameConflict.kind).toBe("conflict");

    const deleted = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => deleteProject(tx, spaceAId, first.value.id),
    );
    expect(deleted.kind).toBe("ok");

    const reused = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "Classics",
          descriptionMarkdown: "Reused cleanly",
        }),
    );
    expect(reused.kind).toBe("ok");
  });

  test("resolves explicit/inherited Highlights, keeps batches atomic, and tombstones memberships without deleting subjects", async () => {
    const projectOne = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "Epic Reading",
          descriptionMarkdown: "Main study",
        }),
    );
    const projectTwo = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "Secondary Reading",
          descriptionMarkdown: "",
        }),
    );
    expect(projectOne.kind).toBe("ok");
    expect(projectTwo.kind).toBe("ok");
    if (projectOne.kind !== "ok" || projectTwo.kind !== "ok") return;

    const badBatch = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        addProjectItems(tx, spaceAId, {
          projectId: projectOne.value.id,
          items: [
            { kind: "document", documentId: docAId },
            { kind: "document", documentId: docBId },
          ],
        }),
    );
    expect(badBatch.kind).toBe("not_found");

    const afterBadBatch = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => getProjectDetail(tx, spaceAId, projectOne.value.id),
    );
    expect(afterBadBatch.kind).toBe("ok");
    if (afterBadBatch.kind === "ok") {
      expect(afterBadBatch.value.documents).toEqual([]);
    }

    const addFirst = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        addProjectItems(tx, spaceAId, {
          projectId: projectOne.value.id,
          items: [
            { kind: "document", documentId: docAId },
            { kind: "highlight", highlightId: hlBothId },
            { kind: "highlight", highlightId: hlExplicitOnlyId },
            { kind: "note", noteId: noteAId },
          ],
        }),
    );
    expect(addFirst).toEqual({
      kind: "ok",
      value: {
        projectId: projectOne.value.id,
        addedCount: 4,
        alreadyPresentCount: 0,
      },
    });

    const addRetry = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        addProjectItems(tx, spaceAId, {
          projectId: projectOne.value.id,
          items: [{ kind: "document", documentId: docAId }],
        }),
    );
    expect(addRetry).toEqual({
      kind: "ok",
      value: {
        projectId: projectOne.value.id,
        addedCount: 0,
        alreadyPresentCount: 1,
      },
    });

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        addProjectItems(tx, spaceAId, {
          projectId: projectTwo.value.id,
          items: [{ kind: "document", documentId: docAId }],
        }),
    );

    const detail = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => getProjectDetail(tx, spaceAId, projectOne.value.id),
    );
    expect(detail.kind).toBe("ok");
    if (detail.kind !== "ok") return;
    expect(detail.value.project.documentCount).toBe(1);
    expect(detail.value.project.highlightCount).toBe(3);
    expect(detail.value.project.noteCount).toBe(1);

    const byId = new Map(
      detail.value.highlights.map((h) => [h.id, h.membership]),
    );
    expect(byId.get(hlInheritedId)).toBe("inherited");
    expect(byId.get(hlBothId)).toBe("explicit_and_inherited");
    expect(byId.get(hlExplicitOnlyId)).toBe("explicit");

    const listed = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => listProjects(tx, spaceAId, { limit: 50 }),
    );
    const epicSummary = listed.find((p) => p.id === projectOne.value.id);
    expect(epicSummary?.highlightCount).toBe(3);

    const removed = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        removeProjectItems(tx, spaceAId, {
          projectId: projectOne.value.id,
          items: [{ kind: "highlight", highlightId: hlExplicitOnlyId }],
        }),
    );
    expect(removed).toEqual({
      kind: "ok",
      value: { projectId: projectOne.value.id, removedCount: 1 },
    });

    const deletedProj = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => deleteProject(tx, spaceAId, projectOne.value.id),
    );
    expect(deletedProj.kind).toBe("ok");
    if (deletedProj.kind === "ok") {
      expect(deletedProj.value.removedMembershipCount).toBe(3);
    }

    const surviving = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const docs = await tx
          .select({ id: documents.id })
          .from(documents)
          .where(eq(documents.id, docAId));
        const hls = await tx
          .select({ id: highlights.id })
          .from(highlights)
          .where(eq(highlights.id, hlExplicitOnlyId));
        const tombstones = await tx
          .select({ id: projectItems.id, deletedAt: projectItems.deletedAt })
          .from(projectItems)
          .where(
            and(
              eq(projectItems.spaceId, spaceAId),
              eq(projectItems.projectId, projectOne.value.id),
            ),
          );
        const otherDetail = await getProjectDetail(
          tx,
          spaceAId,
          projectTwo.value.id,
        );
        return { docs, hls, tombstones, otherDetail };
      },
    );

    expect(surviving.docs).toHaveLength(1);
    expect(surviving.hls).toHaveLength(1);
    expect(surviving.tombstones).toHaveLength(4);
    expect(surviving.tombstones.every((t) => t.deletedAt !== null)).toBe(true);
    expect(surviving.otherDetail.kind).toBe("ok");
    if (surviving.otherDetail.kind === "ok") {
      expect(surviving.otherDetail.value.documents).toHaveLength(1);
    }
  });

  test("serializes addProjectItems against concurrent deleteProject so deleted Projects never retain active memberships", async () => {
    for (let i = 0; i < 30; i += 1) {
      const created = await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        (tx) =>
          createProject(tx, spaceAId, {
            name: `Delete Race Project ${i}`,
            descriptionMarkdown: "",
          }),
      );
      expect(created.kind).toBe("ok");
      if (created.kind !== "ok") return;
      const projectId = created.value.id;

      await Promise.all([
        withSpaceTransaction(
          spaceDb,
          { userId: USER_A, role: "authenticated" },
          (tx) =>
            addProjectItems(tx, spaceAId, {
              projectId,
              items: [
                { kind: "document", documentId: docAId },
                { kind: "highlight", highlightId: hlExplicitOnlyId },
                { kind: "note", noteId: noteAId },
              ],
            }),
        ),
        withSpaceTransaction(
          spaceDb,
          { userId: USER_A, role: "authenticated" },
          (tx) => deleteProject(tx, spaceAId, projectId),
        ),
      ]);

      const activeMemberships = await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        (tx) =>
          tx
            .select({ id: projectItems.id })
            .from(projectItems)
            .where(
              and(
                eq(projectItems.spaceId, spaceAId),
                eq(projectItems.projectId, projectId),
                isNull(projectItems.deletedAt),
              ),
            ),
      );
      expect(activeMemberships).toEqual([]);
    }
  });

  test("inserts concurrent opposite-order addProjectItems batches deterministically without deadlocks", async () => {
    for (let i = 0; i < 20; i += 1) {
      const created = await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        (tx) =>
          createProject(tx, spaceAId, {
            name: `Order Race Project ${i}`,
            descriptionMarkdown: "",
          }),
      );
      expect(created.kind).toBe("ok");
      if (created.kind !== "ok") return;
      const projectId = created.value.id;

      const forward: readonly {
        readonly kind: "document";
        readonly documentId: string;
      }[] = [{ kind: "document", documentId: docAId }];
      const batchA = [
        ...forward,
        { kind: "highlight" as const, highlightId: hlInheritedId },
        { kind: "highlight" as const, highlightId: hlExplicitOnlyId },
        { kind: "note" as const, noteId: noteAId },
      ];
      const batchB = [...batchA].reverse();

      const [resA, resB] = await Promise.all([
        withSpaceTransaction(
          spaceDb,
          { userId: USER_A, role: "authenticated" },
          (tx) => addProjectItems(tx, spaceAId, { projectId, items: batchA }),
        ),
        withSpaceTransaction(
          spaceDb,
          { userId: USER_A, role: "authenticated" },
          (tx) => addProjectItems(tx, spaceAId, { projectId, items: batchB }),
        ),
      ]);

      expect(resA.kind).toBe("ok");
      expect(resB.kind).toBe("ok");
      if (resA.kind === "ok" && resB.kind === "ok") {
        expect(resA.value.addedCount + resB.value.addedCount).toBe(4);
      }
    }
  });

  test("persists Project emailAlias, distinguishes alias conflicts from name conflicts, and allows reuse after soft delete [criterion:B24-SQL-1]", async () => {
    const first = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "Alias Alpha",
          descriptionMarkdown: "",
          emailAlias: "research-notes",
        }),
    );
    expect(first.kind).toBe("ok");
    if (first.kind !== "ok") return;
    expect(first.value.emailAlias).toBe("research-notes");

    const dupAlias = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "Alias Beta",
          descriptionMarkdown: "",
          emailAlias: "research-notes",
        }),
    );
    expect(dupAlias.kind).toBe("conflict");
    if (dupAlias.kind === "conflict") {
      expect(dupAlias.message).toContain("email alias");
    }

    const cleared = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        updateProject(tx, spaceAId, {
          id: first.value.id,
          emailAlias: null,
        }),
    );
    expect(cleared.kind).toBe("ok");
    if (cleared.kind === "ok") {
      expect(cleared.value.emailAlias).toBeNull();
    }

    const assigned = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        updateProject(tx, spaceAId, {
          id: first.value.id,
          emailAlias: "research-notes",
        }),
    );
    expect(assigned.kind).toBe("ok");
    if (assigned.kind === "ok") {
      expect(assigned.value.emailAlias).toBe("research-notes");
    }

    const deleted = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => deleteProject(tx, spaceAId, first.value.id),
    );
    expect(deleted.kind).toBe("ok");

    const reused = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createProject(tx, spaceAId, {
          name: "Alias Gamma",
          descriptionMarkdown: "",
          emailAlias: "research-notes",
        }),
    );
    expect(reused.kind).toBe("ok");
    if (reused.kind === "ok") {
      expect(reused.value.emailAlias).toBe("research-notes");
    }
  });
});
