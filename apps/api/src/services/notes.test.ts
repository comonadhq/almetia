import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  bootSpaceDb,
  chunks,
  documents,
  highlights,
  knowledgeLinks,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  type NoteMarkdown,
  parseNoteReferences,
  type ReconciledNoteLinks,
  serializeNoteReference,
  SyncPushInputSchema,
  type TypedNoteReference,
} from "@almetia/schemas";
import { and, eq, isNull, sql } from "drizzle-orm";
import { API_SCOPES } from "@almetia/schemas";
import { type SpacePrincipal } from "../auth/jwks";
import { waitForSyncVisibility } from "../../../../tooling/e2e/sync-visibility";
import {
  createNote,
  deleteNoteById,
  getNoteById,
  listNoteBacklinks,
  listNotes,
  type NoteOutcome,
  reconcileNoteLinks,
  updateAgentNote,
  updateNoteById,
} from "./notes";
import { pullSpaceDelta, pushSpaceOps } from "./sync";

const parseReferencesWitness: (
  markdown: NoteMarkdown,
) => readonly TypedNoteReference[] = parseNoteReferences;
const reconcileLinksWitness: (
  ...args: Parameters<typeof reconcileNoteLinks>
) => Promise<NoteOutcome<ReconciledNoteLinks>> = reconcileNoteLinks;
void parseReferencesWitness;
void reconcileLinksWitness;

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "bb150001-1111-4111-8111-111111111111";
const USER_B = "bb150002-1111-4111-8111-111111111111";

describe("apps/api Evergreen Notes service, link reconciliation, and sync (B15/S1)", () => {
  let spaceDb: SpaceDb;
  let spaceA = "";
  let spaceB = "";
  let principalA: SpacePrincipal;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_A}, 'b15-notes-a@almetia.test'),
        (${USER_B}, 'b15-notes-b@almetia.test')
      on conflict (id) do nothing
    `;
    const rowsA = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_A))
      .limit(1);
    const rowsB = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_B))
      .limit(1);
    if (rowsA[0] === undefined || rowsB[0] === undefined) {
      throw new Error("Expected Spaces for B15 test users");
    }
    spaceA = rowsA[0].id;
    spaceB = rowsB[0].id;
    principalA = {
      kind: "jwt",
      userId: USER_A,
      spaceId: spaceA,
      scopes: [...API_SCOPES],
      plan: "beta",
      trialEndsAt: null,
    };
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id in (${USER_A}, ${USER_B})`;
    await spaceDb.close();
  });

  test("keeps Effect imports out of apps/api/src/services/notes.ts (ADR 0002)", () => {
    const source = readFileSync(resolve(import.meta.dir, "notes.ts"), "utf8");
    expect(source).not.toMatch(/from\s+["']effect(?:\/|["'])/);
  });

  test("[control:notes-links-reconcile] reconciles Markdown and explicit links, preserves related_ai, collapses duplicates, rejects cross-Space 404, and cascades delete", async () => {
    const uniq = Date.now();
    const docAId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceA,
            kind: "web",
            title: `Doc A ${uniq}`,
            canonicalUrl: `https://example.com/b15-doc-a-${uniq}`,
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (doc === undefined) throw new Error("Expected docA");
        return doc.id;
      },
    );

    const hlAId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [hl] = await tx
          .insert(highlights)
          .values({
            spaceId: spaceA,
            documentId: docAId,
            text: `Key passage ${uniq}`,
            contentHash: `hash-${uniq}`,
          })
          .returning({ id: highlights.id });
        if (hl === undefined) throw new Error("Expected hlA");
        return hl.id;
      },
    );

    const docBId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_B, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .insert(documents)
          .values({
            spaceId: spaceB,
            kind: "web",
            title: `Cross-Space Doc B ${uniq}`,
            canonicalUrl: `https://example.com/b15-doc-b-${uniq}`,
            readingStatus: "inbox",
            brainStatus: "none",
            fetchStatus: "ready",
          })
          .returning({ id: documents.id });
        if (doc === undefined) throw new Error("Expected docB");
        return doc.id;
      },
    );

    const crossSpaceAttempt = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createNote(tx, spaceA, {
          title: "Cross-space attempt",
          slug: `cross-space-${uniq}`,
          bodyMarkdown: `Links ${serializeNoteReference({ label: "Forbidden", toType: "document", toId: docBId, relation: "supports" })}`,
        }),
    );
    expect(crossSpaceAttempt).toEqual({
      kind: "not_found",
      message: "Linked target not found in this Space",
    });

    const missingAfterRollback = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({ id: notes.id })
          .from(notes)
          .where(
            and(
              eq(notes.spaceId, spaceA),
              eq(notes.slug, `cross-space-${uniq}`),
            ),
          ),
    );
    expect(missingAfterRollback).toEqual([]);

    const docRef = serializeNoteReference({
      label: "Doc A",
      toType: "document",
      toId: docAId,
      relation: "supports",
    });
    const hlRef = serializeNoteReference({
      label: "Highlight A",
      toType: "highlight",
      toId: hlAId,
      relation: "contradicts",
    });
    const fencedFake = [
      "```md",
      serializeNoteReference({
        label: "Fake Cross Space",
        toType: "document",
        toId: docBId,
      }),
      "```",
    ].join("\n");

    const created = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createNote(tx, spaceA, {
          title: "Synthesis Root",
          slug: `synthesis-root-${uniq}`,
          bodyMarkdown: `Builds on ${docRef}, repeats ${docRef}, and contrasts ${hlRef}.\n\n${fencedFake}`,
          links: [{ toType: "document", toId: docAId, relation: "supports" }],
        }),
    );
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") throw new Error("Expected created note");
    const rootNoteId = created.value.note.id;
    expect(created.value.reconciledLinks.inserted).toBe(2);
    expect(created.value.outgoingLinks).toHaveLength(2);

    const relatedAiId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [aiLink] = await tx
          .insert(knowledgeLinks)
          .values({
            spaceId: spaceA,
            fromType: "note",
            fromId: rootNoteId,
            toType: "document",
            toId: docAId,
            relation: "related_ai",
          })
          .returning({ id: knowledgeLinks.id });
        if (aiLink === undefined) throw new Error("Expected ai link");
        return aiLink.id;
      },
    );

    const updated = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        updateNoteById(tx, spaceA, {
          id: rootNoteId,
          bodyMarkdown: `Now only cites ${hlRef}.`,
        }),
    );
    expect(updated.kind).toBe("ok");
    if (updated.kind !== "ok") throw new Error("Expected updated note");
    expect(updated.value.reconciledLinks.retained).toBe(1);
    expect(updated.value.reconciledLinks.deleted).toBe(1);

    const allLinksAfterUpdate = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({
            id: knowledgeLinks.id,
            toType: knowledgeLinks.toType,
            toId: knowledgeLinks.toId,
            relation: knowledgeLinks.relation,
            deletedAt: knowledgeLinks.deletedAt,
          })
          .from(knowledgeLinks)
          .where(
            and(
              eq(knowledgeLinks.spaceId, spaceA),
              eq(knowledgeLinks.fromId, rootNoteId),
            ),
          ),
    );
    const aiRow = allLinksAfterUpdate.find((row) => row.id === relatedAiId);
    expect(aiRow?.deletedAt).toBeNull();
    const removedDocRow = allLinksAfterUpdate.find(
      (row) => row.toId === docAId && row.relation === "supports",
    );
    expect(removedDocRow?.deletedAt).not.toBeNull();
    const keptHlRow = allLinksAfterUpdate.find(
      (row) => row.toId === hlAId && row.relation === "contradicts",
    );
    expect(keptHlRow?.deletedAt).toBeNull();

    const reactivated = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        reconcileNoteLinks(
          tx,
          spaceA,
          rootNoteId,
          `Restores ${docRef} and keeps ${hlRef}.`,
        ),
    );
    expect(reactivated.kind).toBe("ok");
    if (reactivated.kind !== "ok") throw new Error("Expected reactivated");
    expect(reactivated.value.reactivated).toBe(1);
    expect(reactivated.value.retained).toBe(1);

    const backlinksOutcome = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        listNoteBacklinks(tx, spaceA, {
          targetType: "highlight",
          targetId: hlAId,
          limit: 20,
        }),
    );
    expect(backlinksOutcome.kind).toBe("ok");
    if (backlinksOutcome.kind !== "ok") throw new Error("Expected backlinks");
    expect(backlinksOutcome.value.backlinks).toHaveLength(1);
    expect(backlinksOutcome.value.backlinks[0]?.fromNoteId).toBe(rootNoteId);
    expect(backlinksOutcome.value.backlinks[0]?.relation).toBe("contradicts");

    const crossSpaceBacklinks = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        listNoteBacklinks(tx, spaceA, {
          targetType: "document",
          targetId: docBId,
          limit: 20,
        }),
    );
    expect(crossSpaceBacklinks.kind).toBe("not_found");

    const citingNote = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createNote(tx, spaceA, {
          title: "Citing Child Note",
          slug: `citing-child-${uniq}`,
          bodyMarkdown: `Points to ${serializeNoteReference({ label: "Root", toType: "note", toId: rootNoteId })}.`,
        }),
    );
    expect(citingNote.kind).toBe("ok");
    if (citingNote.kind !== "ok") throw new Error("Expected citing note");

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const [proj] = await tx
          .insert(projects)
          .values({ spaceId: spaceA, name: `B15 Proj ${uniq}` })
          .returning({ id: projects.id });
        if (proj === undefined) throw new Error("Expected project");
        await tx.insert(projectItems).values({
          spaceId: spaceA,
          projectId: proj.id,
          noteId: rootNoteId,
        });
        await tx
          .insert(learningEnrolments)
          .values({ spaceId: spaceA, noteId: rootNoteId });
        await tx.insert(recallCards).values({
          spaceId: spaceA,
          noteId: rootNoteId,
          mode: "qa",
          front: "What is synthesis?",
          back: "Combining highlights.",
        });
      },
    );

    const listed = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => listNotes(tx, spaceA, { query: "Synthesis", limit: 20 }),
    );
    expect(listed.some((item) => item.id === rootNoteId)).toBe(true);

    const detail = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => getNoteById(tx, spaceA, rootNoteId),
    );
    expect(detail.kind).toBe("ok");
    if (detail.kind !== "ok") throw new Error("Expected detail");
    expect(detail.value.backlinks).toHaveLength(1);
    expect(detail.value.backlinks[0]?.fromNoteId).toBe(
      citingNote.value.note.id,
    );

    const deleted = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) => deleteNoteById(tx, spaceA, rootNoteId),
    );
    expect(deleted.kind).toBe("ok");
    if (deleted.kind !== "ok") throw new Error("Expected delete");
    expect(deleted.value.deletedLinkCount).toBe(4);
    expect(deleted.value.deletedChunkCount).toBe(1);
    expect(deleted.value.deletedProjectItemCount).toBe(1);
    expect(deleted.value.deletedRecallCardCount).toBe(1);
    expect(
      await spaceDb.client`select id from public.learning_enrolments where note_id=${rootNoteId} and deleted_at is null`,
    ).toHaveLength(0);

    const remainingActiveDependents = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const activeLinks = await tx
          .select({ id: knowledgeLinks.id })
          .from(knowledgeLinks)
          .where(
            and(
              eq(knowledgeLinks.spaceId, spaceA),
              isNull(knowledgeLinks.deletedAt),
              eq(knowledgeLinks.fromId, rootNoteId),
            ),
          );
        const incomingLinks = await tx
          .select({ id: knowledgeLinks.id })
          .from(knowledgeLinks)
          .where(
            and(
              eq(knowledgeLinks.spaceId, spaceA),
              isNull(knowledgeLinks.deletedAt),
              eq(knowledgeLinks.toId, rootNoteId),
            ),
          );
        const activeChunks = await tx
          .select({ id: chunks.id })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, rootNoteId),
              isNull(chunks.deletedAt),
            ),
          );
        const activeProjItems = await tx
          .select({ id: projectItems.id })
          .from(projectItems)
          .where(
            and(
              eq(projectItems.spaceId, spaceA),
              eq(projectItems.noteId, rootNoteId),
              isNull(projectItems.deletedAt),
            ),
          );
        const activeCards = await tx
          .select({ id: recallCards.id })
          .from(recallCards)
          .where(
            and(
              eq(recallCards.spaceId, spaceA),
              eq(recallCards.noteId, rootNoteId),
              isNull(recallCards.deletedAt),
            ),
          );
        return {
          activeLinks: activeLinks.length,
          incomingLinks: incomingLinks.length,
          activeChunks: activeChunks.length,
          activeProjItems: activeProjItems.length,
          activeCards: activeCards.length,
        };
      },
    );
    expect(remainingActiveDependents).toEqual({
      activeLinks: 0,
      incomingLinks: 0,
      activeChunks: 0,
      activeProjItems: 0,
      activeCards: 0,
    });
  });

  test("sync.push note.upsert resolves noteId before slug, checks slug uniqueness, and sync.pull pages knowledge_links", async () => {
    const uniq = Date.now();
    const transport = createInMemoryJobTransport();

    const [noteA, noteB] = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        const a = await createNote(tx, spaceA, {
          title: "Alpha Note",
          slug: `alpha-${uniq}`,
          bodyMarkdown: "Initial alpha",
        });
        const b = await createNote(tx, spaceA, {
          title: "Beta Note",
          slug: `beta-${uniq}`,
          bodyMarkdown: "Initial beta",
        });
        if (a.kind !== "ok" || b.kind !== "ok") {
          throw new Error("Expected seeded notes");
        }
        return [a.value.note, b.value.note] as const;
      },
    );

    const pushInput = SyncPushInputSchema.parse({
      ops: [
        {
          clientOpId: `b15-rename-by-id-${uniq}`,
          kind: "note.upsert",
          noteId: noteA.id,
          slug: `alpha-renamed-${uniq}`,
          title: "Alpha Renamed",
          bodyMarkdown: `Links ${serializeNoteReference({ label: "Beta", toType: "note", toId: noteB.id, relation: "supports" })}`,
          baseSyncSeq: noteA.syncSeq,
        },
        {
          clientOpId: `b15-followup-same-batch-${uniq}`,
          kind: "note.upsert",
          noteId: noteA.id,
          slug: `alpha-renamed-${uniq}`,
          title: "Alpha Renamed v2",
          bodyMarkdown: `Still links ${serializeNoteReference({ label: "Beta", toType: "note", toId: noteB.id, relation: "supports" })}`,
          baseSyncSeq: noteA.syncSeq,
        },
        {
          clientOpId: `b15-slug-collision-${uniq}`,
          kind: "note.upsert",
          noteId: noteA.id,
          slug: noteB.slug,
          title: "Should Conflict",
          bodyMarkdown: "Collision",
        },
        {
          clientOpId: `b15-missing-id-${uniq}`,
          kind: "note.upsert",
          noteId: randomUUID(),
          slug: `missing-${uniq}`,
          title: "Missing Note",
          bodyMarkdown: "Nope",
        },
      ],
    });

    const pushed = await pushSpaceOps(
      spaceDb,
      principalA,
      transport,
      pushInput,
    );
    expect(pushed.results[0]?.status).toBe("applied");
    if (pushed.results[0]?.status === "applied") {
      expect(pushed.results[0].entityId).toBe(noteA.id);
    }
    expect(pushed.results[1]?.status).toBe("applied");
    if (pushed.results[1]?.status === "applied") {
      expect(pushed.results[1].entityId).toBe(noteA.id);
    }
    expect(pushed.results[2]?.status).toBe("conflict");
    if (pushed.results[2]?.status === "conflict") {
      expect(pushed.results[2].reason).toBe("duplicate_name");
    }
    expect(pushed.results[3]?.status).toBe("rejected");
    if (pushed.results[3]?.status === "rejected") {
      expect(pushed.results[3].reason).toBe("not_found");
    }

    await waitForSyncVisibility(spaceDb);
    const pulled = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        pullSpaceDelta(tx, spaceA, {
          sinceXid: 0,
          sinceSeq: 0,
          limit: 500,
        }),
    );
    expect(
      pulled.knowledgeLinks.some(
        (link) =>
          link.fromId === noteA.id &&
          link.toId === noteB.id &&
          link.relation === "supports" &&
          link.deletedAt === null,
      ),
    ).toBe(true);
  });

  test("saves and chunks a 200,000-char unique hyphenated CJK Note without tsvector overflow", async () => {
    const uniq = randomUUID().slice(0, 8);
    const cjkBody = Array.from({ length: 33_000 }, (_, idx) => {
      const a = String.fromCharCode(0x4e00 + Math.floor(idx / 190));
      const b = String.fromCharCode(0x4e00 + (idx % 190));
      const c = String.fromCharCode(0x6e00 + Math.floor(idx / 190));
      const d = String.fromCharCode(0x6e00 + (idx % 190));
      return `${a}${b}-${c}${d}`;
    }).join(" ");
    expect(cjkBody.length).toBeGreaterThan(195_000);
    expect(cjkBody.length).toBeLessThanOrEqual(200_000);

    const created = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createNote(tx, spaceA, {
          title: `CJK 200k ${uniq}`,
          slug: `cjk-200k-${uniq}`,
          bodyMarkdown: cjkBody,
        }),
    );
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") return;
    const activeChunks = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({ content: chunks.content })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, created.value.note.id),
              isNull(chunks.deletedAt),
            ),
          ),
    );
    expect(activeChunks.length).toBeGreaterThan(100);
    expect(activeChunks.every((row) => row.content.length <= 1360)).toBe(true);
  });

  test("preserves full chunk coverage and embeddings when an agent updates a 200,000-char Note title or body", async () => {
    const uniq = randomUUID().slice(0, 8);
    const bodyBase =
      "Agent searchable commonplace paragraph with distinct prose. ".repeat(
        3_300,
      );
    const initialBody = `${bodyBase}agenttailmarker${uniq}`;
    expect(initialBody.length).toBeGreaterThan(190_000);
    expect(initialBody.length).toBeLessThanOrEqual(200_000);

    const created = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createNote(tx, spaceA, {
          title: `Agent Long Note ${uniq}`,
          slug: `agent-long-${uniq}`,
          bodyMarkdown: initialBody,
        }),
    );
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") return;
    const noteId = created.value.note.id;

    const projectId = randomUUID();
    const tokenId = randomUUID();
    const grantId = randomUUID();
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx.insert(projects).values({
          id: projectId,
          spaceId: spaceA,
          name: `Agent Note Project ${uniq}`,
        });
        await tx.insert(projectItems).values({
          spaceId: spaceA,
          projectId,
          noteId,
        });
      },
    );
    await spaceDb.client`
      insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${tokenId}, ${spaceA}, ${`agent-note-${uniq}`}, ${createHash("sha256").update(tokenId).digest("hex")}, ${["brain:read", "brain:write"]})
    `;
    await spaceDb.client`
      insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at)
      values (${grantId}, ${spaceA}, ${tokenId}, ${`agent-note-${uniq}`}, ${["brain:read", "brain:write"]}, now() + interval '1 day')
    `;
    await spaceDb.client`
      insert into public.agent_grant_projects (space_id, grant_id, project_id)
      values (${spaceA}, ${grantId}, ${projectId})
    `;

    const titleUpdated = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "almetia_agent", grantId },
      (tx) =>
        updateAgentNote(tx, spaceA, {
          id: noteId,
          title: `Agent Renamed Title ${uniq}`,
        }),
    );
    expect(titleUpdated.kind).toBe("ok");

    const chunksAfterTitle = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({
            chunkIndex: chunks.chunkIndex,
            content: chunks.content,
            embedding: chunks.embedding,
          })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, noteId),
              isNull(chunks.deletedAt),
            ),
          ),
    );
    expect(chunksAfterTitle.length).toBeGreaterThan(100);
    expect(chunksAfterTitle.every((row) => row.content.length <= 1360)).toBe(
      true,
    );
    const tailAfterTitle = chunksAfterTitle.find((row) =>
      row.content.includes(`agenttailmarker${uniq}`),
    );
    expect(tailAfterTitle).toBeDefined();
    expect(tailAfterTitle?.embedding).not.toBeNull();

    const editedBody = `${bodyBase}agenteditedtail${uniq}`;
    const bodyUpdated = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "almetia_agent", grantId },
      (tx) =>
        updateAgentNote(tx, spaceA, {
          id: noteId,
          bodyMarkdown: editedBody,
        }),
    );
    expect(bodyUpdated.kind).toBe("ok");

    const chunksAfterBody = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({
            chunkIndex: chunks.chunkIndex,
            content: chunks.content,
            embedding: chunks.embedding,
          })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, noteId),
              isNull(chunks.deletedAt),
            ),
          ),
    );
    expect(chunksAfterBody.length).toBeGreaterThan(100);
    expect(chunksAfterBody.every((row) => row.content.length <= 1360)).toBe(
      true,
    );
    const tailAfterBody = chunksAfterBody.find((row) =>
      row.content.includes(`agenteditedtail${uniq}`),
    );
    expect(tailAfterBody).toBeDefined();
    expect(tailAfterBody?.embedding).not.toBeNull();
  });

  test("allows agent updates on heading-heavy Notes that produce more than 500 chunks", async () => {
    const uniq = randomUUID().slice(0, 8);
    const headingBody = Array.from(
      { length: 505 },
      (_, idx) => `# Section ${idx}\n\nShort body ${idx} ${uniq}`,
    ).join("\n\n");
    expect(headingBody.length).toBeLessThan(200_000);

    const created = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        createNote(tx, spaceA, {
          title: `Heading Heavy ${uniq}`,
          slug: `heading-heavy-${uniq}`,
          bodyMarkdown: headingBody,
        }),
    );
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") return;
    const noteId = created.value.note.id;

    const projectId = randomUUID();
    const tokenId = randomUUID();
    const grantId = randomUUID();
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx.insert(projects).values({
          id: projectId,
          spaceId: spaceA,
          name: `Heading Project ${uniq}`,
        });
        await tx.insert(projectItems).values({
          spaceId: spaceA,
          projectId,
          noteId,
        });
      },
    );
    await spaceDb.client`
      insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${tokenId}, ${spaceA}, ${`heading-note-${uniq}`}, ${createHash("sha256").update(tokenId).digest("hex")}, ${["brain:read", "brain:write"]})
    `;
    await spaceDb.client`
      insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at)
      values (${grantId}, ${spaceA}, ${tokenId}, ${`heading-note-${uniq}`}, ${["brain:read", "brain:write"]}, now() + interval '1 day')
    `;
    await spaceDb.client`
      insert into public.agent_grant_projects (space_id, grant_id, project_id)
      values (${spaceA}, ${grantId}, ${projectId})
    `;

    const tailBefore = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({
            id: chunks.id,
            content: chunks.content,
            anchor: chunks.anchor,
          })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, noteId),
              isNull(chunks.deletedAt),
            ),
          ),
    );
    const tailRowBefore = tailBefore.find((row) =>
      row.content.includes(`Short body 504 ${uniq}`),
    );
    expect(tailRowBefore).toBeDefined();

    const renamed = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "almetia_agent", grantId },
      (tx) =>
        updateAgentNote(tx, spaceA, {
          id: noteId,
          title: `Heading Heavy Renamed ${uniq}`,
        }),
    );
    expect(renamed.kind).toBe("ok");

    const active = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({
            id: chunks.id,
            content: chunks.content,
            anchor: chunks.anchor,
            hasEmbedding: sql<boolean>`${chunks.embedding} is not null`,
          })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, noteId),
              isNull(chunks.deletedAt),
            ),
          ),
    );
    expect(active.length).toBeGreaterThan(500);
    const tail = active.find((row) =>
      row.content.includes(`Short body 504 ${uniq}`),
    );
    expect(tail).toBeDefined();
    expect(tail?.id).toBe(tailRowBefore?.id);
    expect(tail?.hasEmbedding).toBe(true);
    expect(tail?.anchor).not.toEqual(tailRowBefore?.anchor);
  });

  test("embeds every missing, unembedded, or drifted tail chunk during a title-only agent rename", async () => {
    const uniq = randomUUID().slice(0, 8);
    const legacyBody = `${"alpha ".repeat(300)}${"beta ".repeat(300)}tail${uniq}`;
    const legacyTitle = `Old mainhead ${uniq}`;
    const unitVec = Array.from({ length: 1536 }, (_, idx) =>
      idx === 0 ? 1 : 0,
    );

    const projectId = randomUUID();
    const tokenId = randomUUID();
    const grantId = randomUUID();
    const legacyNoteId = randomUUID();

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx.insert(projects).values({
          id: projectId,
          spaceId: spaceA,
          name: `Legacy Rename Project ${uniq}`,
        });
        await tx.insert(notes).values({
          id: legacyNoteId,
          spaceId: spaceA,
          title: legacyTitle,
          slug: `legacy-main-${uniq}`,
          bodyMarkdown: legacyBody,
        });
        await tx.insert(chunks).values({
          spaceId: spaceA,
          noteId: legacyNoteId,
          chunkIndex: 0,
          content: `${legacyTitle}\n\n${legacyBody}`,
          anchor: {},
          embedding: unitVec,
        });
        await tx.insert(projectItems).values({
          spaceId: spaceA,
          projectId,
          noteId: legacyNoteId,
        });
      },
    );

    await spaceDb.client`
      insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${tokenId}, ${spaceA}, ${`legacy-note-${uniq}`}, ${createHash("sha256").update(tokenId).digest("hex")}, ${["brain:read", "brain:write"]})
    `;
    await spaceDb.client`
      insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at)
      values (${grantId}, ${spaceA}, ${tokenId}, ${`legacy-note-${uniq}`}, ${["brain:read", "brain:write"]}, now() + interval '1 day')
    `;
    await spaceDb.client`
      insert into public.agent_grant_projects (space_id, grant_id, project_id)
      values (${spaceA}, ${grantId}, ${projectId})
    `;

    const renamedLegacy = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "almetia_agent", grantId },
      (tx) =>
        updateAgentNote(tx, spaceA, {
          id: legacyNoteId,
          title: `New mainhead ${uniq}`,
        }),
    );
    expect(renamedLegacy.kind).toBe("ok");

    const afterLegacy = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({
            chunkIndex: chunks.chunkIndex,
            hasEmbedding: sql<boolean>`${chunks.embedding} is not null`,
          })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, legacyNoteId),
              isNull(chunks.deletedAt),
            ),
          ),
    );
    expect(afterLegacy.length).toBeGreaterThanOrEqual(4);
    expect(afterLegacy.every((row) => row.hasEmbedding)).toBe(true);

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      async (tx) => {
        await tx
          .update(chunks)
          .set({ embedding: null })
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, legacyNoteId),
              eq(chunks.chunkIndex, 2),
              isNull(chunks.deletedAt),
            ),
          );
        await tx
          .update(chunks)
          .set({ content: `drifted tail ${uniq}` })
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, legacyNoteId),
              eq(chunks.chunkIndex, 3),
              isNull(chunks.deletedAt),
            ),
          );
      },
    );

    const repairedRename = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "almetia_agent", grantId },
      (tx) =>
        updateAgentNote(tx, spaceA, {
          id: legacyNoteId,
          title: `Repaired mainhead ${uniq}`,
        }),
    );
    expect(repairedRename.kind).toBe("ok");

    const afterRepair = await withSpaceTransaction(
      spaceDb,
      { userId: USER_A, role: "authenticated" },
      (tx) =>
        tx
          .select({
            chunkIndex: chunks.chunkIndex,
            content: chunks.content,
            hasEmbedding: sql<boolean>`${chunks.embedding} is not null`,
          })
          .from(chunks)
          .where(
            and(
              eq(chunks.spaceId, spaceA),
              eq(chunks.noteId, legacyNoteId),
              isNull(chunks.deletedAt),
            ),
          ),
    );
    expect(afterRepair.length).toBeGreaterThanOrEqual(4);
    expect(afterRepair.every((row) => row.hasEmbedding)).toBe(true);
    expect(
      afterRepair.some((row) => row.content.includes(`drifted tail ${uniq}`)),
    ).toBe(false);
  });
});
