import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  bootSpaceDb,
  chunks,
  documents,
  documentSnapshots,
  highlights,
  knowledgeLinks,
  learningEnrolments,
  notes,
  projectItems,
  projects,
  recallCards,
  reviewEvents,
  type SpaceDb,
  sources,
  spaces,
  tags,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  type ExportBundleV1,
  ExportBundleV1Schema,
  type ExportManifestV1,
  ExportRestoreSummarySchema,
  SPACE_DELETE_CONFIRMATION,
  SpaceDeleteResultSchema,
} from "@almetia/schemas";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "../app";
import { type FetchLike, sha256Hex } from "../auth/jwks";
import {
  createSpaceExport,
  deleteOwnerSpace,
  restoreSpaceExport,
} from "./export";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "e1111111-1111-4111-8111-111111111111";
const USER_B = "e2222222-2222-4222-8222-222222222222";
const USER_C = "e3333333-3333-4333-8333-333333333333";
const USER_D = "e4444444-4444-4444-8444-444444444444";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

describe("B17 export, restore, and interactive Space deletion", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let spaceCId = "";
  let spaceDId = "";
  let jwtA = "";
  let jwtB = "";
  let jwtC = "";
  let jwtD = "";
  let patWriteA = "";
  let oauthWriteA = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      delete from auth.users where id in (${USER_A}, ${USER_B}, ${USER_C}, ${USER_D})
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_A}, 'b17-a@almetia.test'),
        (${USER_B}, 'b17-b@almetia.test'),
        (${USER_C}, 'b17-c@almetia.test'),
        (${USER_D}, 'b17-d@almetia.test')
    `;

    const spaceRows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    const byOwner = new Map(spaceRows.map((row) => [row.ownerId, row.id]));
    spaceAId = byOwner.get(USER_A) ?? "";
    spaceBId = byOwner.get(USER_B) ?? "";
    spaceCId = byOwner.get(USER_C) ?? "";
    spaceDId = byOwner.get(USER_D) ?? "";
    if (!spaceAId || !spaceBId || !spaceCId || !spaceDId) {
      throw new Error("Expected auto-provisioned Spaces for B17 test users");
    }

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b17-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    const signFor = (userId: string) =>
      new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b17-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(key.privateKey);

    jwtA = await signFor(USER_A);
    jwtB = await signFor(USER_B);
    jwtC = await signFor(USER_C);
    jwtD = await signFor(USER_D);

    patWriteA = "alm_pat_b17_space_write_only_test_123456";
    oauthWriteA = "alm_oat_b17_space_write_only_test_123456";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${spaceAId}, 'b17-pat', ${sha256Hex(patWriteA)}, ${["space:read", "space:write"]})
    `;
    await spaceDb.client`
      insert into private.oauth_clients (client_id, name, redirect_uris)
      values ('b17-oauth-client', 'B17 Test Client', array['http://127.0.0.1/cb'])
      on conflict (client_id) do nothing
    `;
    await spaceDb.client`
      insert into private.oauth_tokens (client_id, space_id, user_id, token_hash, scopes, expires_at)
      values (
        'b17-oauth-client',
        ${spaceAId},
        ${USER_A},
        ${sha256Hex(oauthWriteA)},
        ${["space:read", "space:write"]},
        now() + interval '1 hour'
      )
    `;
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${USER_A}, ${USER_B}, ${USER_C}, ${USER_D})
    `;
    await spaceDb.client`
      delete from private.oauth_clients where client_id = 'b17-oauth-client'
    `;
    await spaceDb.close();
  });

  test("exports full Space, rejects foreign-Space PK/FK/unique collisions atomically, and restores with exact UUIDs + chunks", async () => {
    expect(typeof createSpaceExport).toBe("function");
    expect(typeof restoreSpaceExport).toBe("function");
    expect(typeof deleteOwnerSpace).toBe("function");

    const sourceId = randomUUID();
    const project1Id = randomUUID();
    const project2Id = randomUUID();
    const deletedProjectId = randomUUID();
    const doc1Id = randomUUID();
    const doc2Id = randomUUID();
    const deletedOriginDocId = randomUUID();
    const snap1Id = randomUUID();
    const hl1Id = randomUUID();
    const hlConvertedId = randomUUID();
    const noteAId = randomUUID();
    const noteBId = randomUUID();
    const noteOutsideId = randomUUID();
    const tagId = randomUUID();
    const itemDocId = randomUUID();
    const itemNoteAId = randomUUID();
    const itemNoteBId = randomUUID();
    const linkABId = randomUUID();
    const linkBAId = randomUUID();
    const linkCrossId = randomUUID();
    const enrolId = randomUUID();
    const cardId = randomUUID();
    const reviewId = randomUUID();
    const reviewClientEventId = randomUUID();

    await spaceDb.client`
      insert into public.sources (id, space_id, kind, name, external_id)
      values (${sourceId}, ${spaceAId}, 'kindle_usb', 'Kindle Voyage', 'kv-1')
    `;
    await spaceDb.client`
      insert into public.projects (id, space_id, name, description_markdown, status)
      values
        (${project1Id}, ${spaceAId}, 'Metis Synthesis', 'Primary study project', 'active'),
        (${project2Id}, ${spaceAId}, 'Secondary Project', 'Other project', 'active'),
        (${deletedProjectId}, ${spaceAId}, 'Deleted Project', 'Gone', 'active')
    `;
    await spaceDb.client`
      update public.projects set deleted_at = now() where id = ${deletedProjectId}
    `;
    await spaceDb.client`
      insert into public.tags (id, space_id, name, slug, color)
      values (${tagId}, ${spaceAId}, 'Epistemology', 'epistemology', 'amber')
    `;
    const doc1LastReadAt = new Date().toISOString();
    await spaceDb.client`
      insert into public.documents (
        id, space_id, source_id, kind, title, author, canonical_url, asin,
        reading_status, brain_status, fetch_status, reading_progress, last_read_at, metadata
      )
      values
        (${doc1Id}, ${spaceAId}, ${sourceId}, 'book', 'Seeing Like a State', 'James C. Scott', 'https://example.com/metis', 'B00METIS01', 'archived', 'evergreen', 'ready', 0.75, ${doc1LastReadAt}::timestamptz, '{"importExternalIds":["rw:101"]}'::jsonb),
        (${doc2Id}, ${spaceAId}, null, 'web', 'Outside Article', null, 'https://example.com/outside', null, 'inbox', 'none', 'ready', 0, null, '{}'::jsonb)
    `;
    await spaceDb.client`
      insert into public.document_snapshots (
        id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash
      )
      values (
        ${snap1Id},
        ${spaceAId},
        ${doc1Id},
        '# Metis\n\nPractical local knowledge resists rigid legibility schemes.',
        '<h1>Metis</h1>',
        'defuddle',
        'metis-snap-hash'
      )
    `;
    await spaceDb.client`
      insert into public.highlights (
        id, space_id, document_id, text, note, color, location_start,
        content_hash, import_external_id, import_external_ids, import_content_hash, is_favorite
      )
      values (
        ${hl1Id},
        ${spaceAId},
        ${doc1Id},
        'Metis represents a wide array of practical skills and acquired intelligence.',
        'Key definition for synthesis',
        'yellow',
        '104',
        'hl-metis-hash',
        'readwise:v2:104',
        array['kobo:k-104'],
        'hl-metis-hash',
        true
      )
    `;
    await spaceDb.client`
      insert into public.highlights (
        id, space_id, document_id, text, provenance, attributed_to, attributed_work,
        converted_from_document_id, content_hash
      )
      values (
        ${hlConvertedId},
        ${spaceAId},
        null,
        'Preserved passage after original article removal.',
        'verified',
        'Author One',
        'Archived Essay',
        ${deletedOriginDocId},
        'hl-converted-hash'
      )
    `;
    await spaceDb.client`
      insert into public.notes (id, space_id, title, slug, body_markdown)
      values
        (${noteAId}, ${spaceAId}, 'Cyclic Note Alpha', 'cyclic-alpha', ${`Links to [Beta](almetia://note/${noteBId}?rel=supports).`}),
        (${noteBId}, ${spaceAId}, 'Cyclic Note Beta', 'cyclic-beta', ${`Links back to [Alpha](almetia://note/${noteAId}?rel=supports).`}),
        (${noteOutsideId}, ${spaceAId}, 'Outside Note', 'outside-note', 'Not in project 1.')
    `;
    await spaceDb.client`
      insert into public.project_items (id, space_id, project_id, document_id, highlight_id, note_id)
      values
        (${itemDocId}, ${spaceAId}, ${project1Id}, ${doc1Id}, null, null),
        (${itemNoteAId}, ${spaceAId}, ${project1Id}, null, null, ${noteAId}),
        (${itemNoteBId}, ${spaceAId}, ${project1Id}, null, null, ${noteBId})
    `;
    await spaceDb.client`
      insert into public.knowledge_links (id, space_id, from_type, from_id, to_type, to_id, relation)
      values
        (${linkABId}, ${spaceAId}, 'note', ${noteAId}, 'note', ${noteBId}, 'supports'),
        (${linkBAId}, ${spaceAId}, 'note', ${noteBId}, 'note', ${noteAId}, 'supports'),
        (${linkCrossId}, ${spaceAId}, 'note', ${noteAId}, 'note', ${noteOutsideId}, 'backlink')
    `;
    await spaceDb.client`
      insert into public.learning_enrolments (id, space_id, highlight_id, note_id, status)
      values (${enrolId}, ${spaceAId}, ${hl1Id}, null, 'active')
    `;
    await spaceDb.client`
      insert into public.recall_cards (
        id, space_id, highlight_id, note_id, mode, front, back,
        stability, difficulty, elapsed_days, scheduled_days, reps, lapses, state
      )
      values (
        ${cardId}, ${spaceAId}, ${hl1Id}, null, 'cloze',
        '{{c1::Metis}} represents practical skills.', 'Metis',
        4.2, 5.1, 2, 6, 2, 0, 2
      )
    `;
    await spaceDb.client`
      insert into public.review_events (
        id, space_id, client_event_id, mode, highlight_id, note_id, card_id,
        rating, reviewed_at, duration_ms, result_snapshot
      )
      values (
        ${reviewId}, ${spaceAId}, ${reviewClientEventId}, 'recall', ${hl1Id}, null, ${cardId},
        3, '2026-12-01T10:00:00.000Z', 1400, '{"state":2}'::jsonb
      )
    `;

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    // 1. Export full Space via REST /v1/export (and verify PAT with space:read works too)
    const patExportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patWriteA}`,
      },
      body: JSON.stringify({}),
    });
    expect(patExportResp.status).toBe(200);

    const oauthExportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oauthWriteA}`,
      },
      body: JSON.stringify({}),
    });
    expect(oauthExportResp.status).toBe(403);

    const fullExportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({}),
    });
    expect(fullExportResp.status).toBe(200);
    const fullBundle: ExportBundleV1 = ExportBundleV1Schema.parse(
      await fullExportResp.json(),
    );

    const trpcExportResp = await app.request("/trpc/export.create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ json: {} }),
    });
    expect(trpcExportResp.status).toBe(200);

    const mcpExportResp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtA}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "export_create", arguments: {} },
      }),
    });
    expect(mcpExportResp.status).toBe(200);
    expect(fullBundle.manifest.scope).toEqual({ kind: "space" });
    expect(fullBundle.manifest.documents.map((d) => d.id)).toContain(doc1Id);
    expect(fullBundle.manifest.highlights.map((h) => h.id)).toContain(
      hlConvertedId,
    );
    expect(
      fullBundle.manifest.highlights.find((h) => h.id === hlConvertedId)
        ?.convertedFromDocumentId,
    ).toBe(deletedOriginDocId);
    expect(fullBundle.manifest.knowledgeLinks.length).toBe(3);

    // 2. Project export drops cross-Project link and 404s on deleted / cross-Space Project
    const projectExportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ projectId: project1Id }),
    });
    expect(projectExportResp.status).toBe(200);
    const projectBundle = ExportBundleV1Schema.parse(
      await projectExportResp.json(),
    );
    expect(projectBundle.manifest.scope).toEqual({
      kind: "project",
      projectId: project1Id,
      projectName: "Metis Synthesis",
    });
    expect(
      projectBundle.manifest.knowledgeLinks.map((l) => l.id).sort(),
    ).toEqual([linkABId, linkBAId].sort());

    const deletedProjResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ projectId: deletedProjectId }),
    });
    expect(deletedProjResp.status).toBe(404);

    const foreignProjResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({ projectId: project1Id }),
    });
    expect(foreignProjResp.status).toBe(404);

    // 3. Restoring Space A's manifest into Space B while Space A still owns those UUIDs fails 409 atomically
    const foreignPkResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({ manifest: fullBundle.manifest }),
    });
    expect(foreignPkResp.status).toBe(409);
    const spaceBDocsAfterConflict = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.spaceId, spaceBId));
    expect(spaceBDocsAfterConflict).toHaveLength(0);

    // 4. Cross-Space parent FK injection (referencing Space A's sourceId in a brand new doc) fails 400 atomically
    const sampleDoc = fullBundle.manifest.documents.find(
      (doc) => doc.id === doc1Id,
    );
    const sampleHl = fullBundle.manifest.highlights.find(
      (hl) => hl.id === hl1Id,
    );
    const sampleCard = fullBundle.manifest.recallCards.find(
      (card) => card.id === cardId,
    );
    const sampleReview = fullBundle.manifest.reviewEvents.find(
      (ev) => ev.id === reviewId,
    );
    const sampleProject = fullBundle.manifest.projects.find(
      (proj) => proj.id === project1Id,
    );
    const sampleNote = fullBundle.manifest.notes.find(
      (note) => note.id === noteAId,
    );
    if (
      sampleDoc === undefined ||
      sampleHl === undefined ||
      sampleCard === undefined ||
      sampleReview === undefined ||
      sampleProject === undefined ||
      sampleNote === undefined
    ) {
      throw new Error("Expected sample entities in fullBundle");
    }

    const foreignFkManifest: ExportManifestV1 = {
      ...fullBundle.manifest,
      sources: [],
      projects: [],
      documents: [
        {
          ...sampleDoc,
          id: randomUUID(),
          sourceId,
          canonicalUrl: "https://example.com/fresh-fk-test",
          asin: null,
        },
      ],
      snapshots: [],
      highlights: [],
      notes: [],
      tags: [],
      projectItems: [],
      knowledgeLinks: [],
      learningEnrolments: [],
      recallCards: [],
      reviewEvents: [],
    };
    const foreignFkResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({ manifest: foreignFkManifest }),
    });
    expect(foreignFkResp.status).toBe(400);

    // 5. Foreign-Space review_event ID collision fails 409 atomically (never silently skipped!)
    const freshDocId = randomUUID();
    const freshHlId = randomUUID();
    const freshCardId = randomUUID();
    const foreignReviewPkManifest: ExportManifestV1 = {
      ...fullBundle.manifest,
      sources: [],
      projects: [],
      documents: [
        {
          ...sampleDoc,
          id: freshDocId,
          sourceId: null,
          canonicalUrl: "https://example.com/rev-pk-test",
          asin: null,
        },
      ],
      snapshots: [],
      highlights: [
        {
          ...sampleHl,
          id: freshHlId,
          documentId: freshDocId,
          importExternalId: null,
          importExternalIds: [],
          contentHash: "rev-pk-test-hl",
        },
      ],
      notes: [],
      tags: [],
      projectItems: [],
      knowledgeLinks: [],
      learningEnrolments: [],
      recallCards: [
        {
          ...sampleCard,
          id: freshCardId,
          highlightId: freshHlId,
        },
      ],
      reviewEvents: [
        {
          ...sampleReview,
          id: reviewId,
          clientEventId: randomUUID(),
          highlightId: freshHlId,
          cardId: freshCardId,
        },
      ],
    };
    const foreignRevResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({ manifest: foreignReviewPkManifest }),
    });
    expect(foreignRevResp.status).toBe(409);
    const spaceBDocsAfterRevConflict = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.spaceId, spaceBId));
    expect(spaceBDocsAfterRevConflict).toHaveLength(0);

    // 6. Secondary unique collision in Space C (existing note with same slug, different ID) fails 409 atomically
    await spaceDb.client`
      insert into public.notes (space_id, title, slug, body_markdown)
      values (${spaceCId}, 'Existing Slug Holder', 'cyclic-alpha', 'Occupied')
    `;
    const uniqueSlugManifest: ExportManifestV1 = {
      ...fullBundle.manifest,
      sources: [],
      projects: [
        {
          ...sampleProject,
          id: randomUUID(),
          name: "Should Roll Back",
        },
      ],
      documents: [],
      snapshots: [],
      highlights: [],
      notes: [
        {
          ...sampleNote,
          id: randomUUID(),
          slug: "cyclic-alpha",
        },
      ],
      tags: [],
      projectItems: [],
      knowledgeLinks: [],
      learningEnrolments: [],
      recallCards: [],
      reviewEvents: [],
    };
    const uniqueConflictResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtC}`,
      },
      body: JSON.stringify({ manifest: uniqueSlugManifest }),
    });
    expect(uniqueConflictResp.status).toBe(409);
    const spaceCProjects = await spaceDb.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.spaceId, spaceCId));
    expect(spaceCProjects).toHaveLength(0);

    // 7. Delete Space A so its UUIDs are free, then restore Space A's full manifest into empty Space B
    const deleteAResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtA}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(deleteAResp.status).toBe(200);
    const deletedA = SpaceDeleteResultSchema.parse(await deleteAResp.json());
    expect(deletedA.deletionPath).toBe("rpc");
    const [authUserAAfterRpc] = await spaceDb.client<{ count: string }[]>`
      select count(*)::text as count from auth.users where id = ${USER_A}
    `;
    expect(Number(authUserAAfterRpc?.count ?? "1")).toBe(0);

    const restoreResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({ manifest: fullBundle.manifest }),
    });
    expect(restoreResp.status).toBe(200);
    const restoredSummary = ExportRestoreSummarySchema.parse(
      await restoreResp.json(),
    );
    expect(restoredSummary.spaceId).toBe(spaceBId);
    expect(restoredSummary.restored.sources).toBe(1);
    expect(restoredSummary.restored.projects).toBe(2);
    expect(restoredSummary.restored.documents).toBe(2);
    expect(restoredSummary.restored.snapshots).toBe(1);
    expect(restoredSummary.restored.highlights).toBe(2);
    expect(restoredSummary.restored.notes).toBe(3);
    expect(restoredSummary.restored.tags).toBe(1);
    expect(restoredSummary.restored.projectItems).toBe(3);
    expect(restoredSummary.restored.knowledgeLinks).toBe(3);
    expect(restoredSummary.restored.learningEnrolments).toBe(1);
    expect(restoredSummary.restored.recallCards).toBe(1);
    expect(restoredSummary.restored.reviewEvents).toBe(1);
    expect(restoredSummary.skippedReviewEvents).toBe(0);
    expect(restoredSummary.restored.chunksRebuilt).toBeGreaterThanOrEqual(6);

    // Verify exact UUIDs and converted_from_document_id in Space B
    const [restoredHlConverted] = await spaceDb.db
      .select()
      .from(highlights)
      .where(eq(highlights.id, hlConvertedId));
    expect(restoredHlConverted?.spaceId).toBe(spaceBId);
    expect(restoredHlConverted?.convertedFromDocumentId).toBe(
      deletedOriginDocId,
    );

    const [restoredDoc1] = await spaceDb.db
      .select({ lastReadAt: documents.lastReadAt })
      .from(documents)
      .where(eq(documents.id, doc1Id));
    expect(restoredDoc1?.lastReadAt?.toISOString()).toBe(doc1LastReadAt);

    const [restoredCard] = await spaceDb.db
      .select()
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(restoredCard?.spaceId).toBe(spaceBId);
    expect(restoredCard?.reps).toBe(2);

    const searchResp = await app.request(
      "/v1/library/search?query=legibility&brainStatuses=evergreen",
      { headers: { authorization: `Bearer ${jwtB}` } },
    );
    expect(searchResp.status).toBe(200);
    const searchBody = (await searchResp.json()) as {
      hits: { kind: string; id: string }[];
    };
    expect(
      searchBody.hits.some(
        (hit) => hit.kind === "document" && hit.id === doc1Id,
      ),
    ).toBe(true);

    // 8. Same-Space idempotent replay skips review_events and produces zero duplicate chunks
    const chunksBeforeReplay = await spaceDb.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(eq(chunks.spaceId, spaceBId));

    const replayResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtB}`,
      },
      body: JSON.stringify({ manifest: fullBundle.manifest }),
    });
    expect(replayResp.status).toBe(200);
    const replayedSummary = ExportRestoreSummarySchema.parse(
      await replayResp.json(),
    );
    expect(replayedSummary.restored.reviewEvents).toBe(0);
    expect(replayedSummary.skippedReviewEvents).toBe(1);

    const chunksAfterReplay = await spaceDb.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(eq(chunks.spaceId, spaceBId));
    expect(chunksAfterReplay.length).toBe(chunksBeforeReplay.length);

    const [
      restoredSources,
      restoredSnapshots,
      restoredNotes,
      restoredTags,
      restoredItems,
      restoredLinks,
      restoredEnrols,
      restoredReviews,
    ] = await Promise.all([
      spaceDb.db.select().from(sources).where(eq(sources.spaceId, spaceBId)),
      spaceDb.db
        .select()
        .from(documentSnapshots)
        .where(eq(documentSnapshots.spaceId, spaceBId)),
      spaceDb.db.select().from(notes).where(eq(notes.spaceId, spaceBId)),
      spaceDb.db.select().from(tags).where(eq(tags.spaceId, spaceBId)),
      spaceDb.db
        .select()
        .from(projectItems)
        .where(eq(projectItems.spaceId, spaceBId)),
      spaceDb.db
        .select()
        .from(knowledgeLinks)
        .where(eq(knowledgeLinks.spaceId, spaceBId)),
      spaceDb.db
        .select()
        .from(learningEnrolments)
        .where(eq(learningEnrolments.spaceId, spaceBId)),
      spaceDb.db
        .select()
        .from(reviewEvents)
        .where(eq(reviewEvents.spaceId, spaceBId)),
    ]);
    expect(restoredSources.map((r) => r.id)).toEqual([sourceId]);
    expect(restoredSnapshots.map((r) => r.id)).toEqual([snap1Id]);
    expect(restoredNotes.map((r) => r.id).sort()).toEqual(
      [noteAId, noteBId, noteOutsideId].sort(),
    );
    expect(restoredTags.map((r) => r.id)).toEqual([tagId]);
    expect(restoredItems.map((r) => r.id).sort()).toEqual(
      [itemDocId, itemNoteAId, itemNoteBId].sort(),
    );
    expect(restoredLinks.map((r) => r.id).sort()).toEqual(
      [linkABId, linkBAId, linkCrossId].sort(),
    );
    expect(restoredEnrols.map((r) => r.id)).toEqual([enrolId]);
    expect(restoredReviews.map((r) => r.id)).toEqual([reviewId]);
  });

  test("enforces JWT-only space.delete, confirmation phrase, Stripe-first abort, Auth-first delete, and MCP destructiveHint", async () => {
    const callOrder: string[] = [];
    let failStripe = true;
    let failAuth = false;

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17-del", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      spaceDelete: {
        supabaseUrl: "https://supabase.local",
        supabaseServiceRoleKey: "service-role-secret",
        cancelStripeSubscription: async () => {
          callOrder.push("stripe");
          if (failStripe) {
            return {
              ok: false,
              status: 503,
              message: "Stripe API temporarily unavailable",
            };
          }
          return { ok: true, cancelled: true };
        },
        fetchFn: async (input, init) => {
          callOrder.push(`auth:${init?.method ?? "GET"}:${input}`);
          if (failAuth) {
            return new Response("upstream error", { status: 500 });
          }
          await spaceDb.client`delete from auth.users where id = ${USER_D}`;
          return new Response(null, { status: 200 });
        },
      },
    });

    // PAT and OAuth tokens for User D must be rejected with 403
    const patWriteD = "alm_pat_b17_user_d_write_123456";
    const oauthWriteD = "alm_oat_b17_user_d_write_123456";
    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${spaceDId}, 'd-pat', ${sha256Hex(patWriteD)}, ${["space:write"]})
    `;
    await spaceDb.client`
      insert into private.oauth_tokens (client_id, space_id, user_id, token_hash, scopes, expires_at)
      values (
        'b17-oauth-client',
        ${spaceDId},
        ${USER_D},
        ${sha256Hex(oauthWriteD)},
        ${["space:write"]},
        now() + interval '1 hour'
      )
    `;

    const patResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${patWriteD}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(patResp.status).toBe(403);

    const oauthResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oauthWriteD}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(oauthResp.status).toBe(403);

    // Wrong confirmation phrase -> 400
    const badPhraseResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtD}`,
      },
      body: JSON.stringify({ confirmation: "delete my space" }),
    });
    expect(badPhraseResp.status).toBe(400);
    expect(callOrder).toEqual([]);

    // Stripe failure -> 503 and DB untouched
    const stripeFailResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtD}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(stripeFailResp.status).toBe(503);
    expect(callOrder).toEqual(["stripe"]);
    const [spaceDStillThere] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, spaceDId));
    expect(spaceDStillThere?.id).toBe(spaceDId);

    // Auth Admin failure -> 502 and DB untouched (no stranded auth.users)
    callOrder.length = 0;
    failStripe = false;
    failAuth = true;
    const authFailResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtD}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(authFailResp.status).toBe(502);
    expect(callOrder).toEqual([
      "stripe",
      `auth:DELETE:https://supabase.local/auth/v1/admin/users/${USER_D}`,
    ]);
    const [spaceDAfterAuthFail] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, spaceDId));
    expect(spaceDAfterAuthFail?.id).toBe(spaceDId);

    // MCP tools/list reports destructiveHint: true on space_delete
    const mcpListResp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwtD}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    expect(mcpListResp.status).toBe(200);
    const mcpList = (await mcpListResp.json()) as {
      result: {
        tools: { name: string; annotations?: { destructiveHint?: boolean } }[];
      };
    };
    const deleteTool = mcpList.result.tools.find(
      (tool) => tool.name === "space_delete",
    );
    const exportTool = mcpList.result.tools.find(
      (tool) => tool.name === "export_create",
    );
    expect(deleteTool?.annotations?.destructiveHint).toBe(true);
    expect(exportTool?.annotations?.destructiveHint).toBe(false);

    // Auth Admin success -> Stripe first, then Auth Admin DELETE, cascades Space D cleanly
    callOrder.length = 0;
    failAuth = false;
    const successResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtD}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(successResp.status).toBe(200);
    const result = SpaceDeleteResultSchema.parse(await successResp.json());
    expect(result).toEqual({
      deleted: true,
      spaceId: spaceDId,
      userId: USER_D,
      deletionPath: "auth_admin",
      stripeCancelled: true,
    });
    expect(callOrder).toEqual([
      "stripe",
      `auth:DELETE:https://supabase.local/auth/v1/admin/users/${USER_D}`,
    ]);

    const spaceDRows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, spaceDId));
    expect(spaceDRows).toHaveLength(0);
    const spaceCRows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, spaceCId));
    expect(spaceCRows).toHaveLength(1);

    // Production guard: missing Auth Admin config aborts 503 before deleting Space C
    const strictApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17-strict", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      spaceDelete: { requireAuthAdmin: true },
    });
    const missingAuthAdminResp = await strictApp.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtC}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(missingAuthAdminResp.status).toBe(503);
    const spaceCAfterGuard = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, spaceCId));
    expect(spaceCAfterGuard).toHaveLength(1);
  });

  test("exports and restores persisted imported Highlights longer than 20,000 chars without blocking Space or unrelated Project exports", async () => {
    const longText = "Long imported passage. ".repeat(1_000);
    expect(longText.length).toBeGreaterThan(20_000);

    const longDocId = randomUUID();
    const longHlId = randomUUID();
    const unrelatedProjectId = randomUUID();

    await spaceDb.db.insert(documents).values({
      id: longDocId,
      spaceId: spaceCId,
      kind: "book",
      title: `Long Book ${"X".repeat(520)}`,
      readingStatus: "archived",
      brainStatus: "evergreen",
      fetchStatus: "ready",
    });
    await spaceDb.db.insert(highlights).values({
      id: longHlId,
      spaceId: spaceCId,
      documentId: longDocId,
      text: longText,
      note: longText,
      contentHash: sha256Hex(longText),
    });
    await spaceDb.db.insert(projects).values({
      id: unrelatedProjectId,
      spaceId: spaceCId,
      name: "Unrelated Project",
      descriptionMarkdown: "Does not contain the long highlight.",
    });

    const fullOutcome = await createSpaceExport(spaceDb.db, spaceCId, {});
    expect(fullOutcome.kind).toBe("ok");
    if (fullOutcome.kind === "ok") {
      expect(
        fullOutcome.value.manifest.highlights.find((hl) => hl.id === longHlId)
          ?.text,
      ).toBe(longText);
      const restoreOutcome = await restoreSpaceExport(
        spaceDb,
        { userId: USER_C, spaceId: spaceCId },
        { manifest: fullOutcome.value.manifest },
      );
      expect(restoreOutcome.kind).toBe("ok");
      const [restoredHl] = await spaceDb.db
        .select({ text: highlights.text })
        .from(highlights)
        .where(eq(highlights.id, longHlId));
      expect(restoredHl?.text).toBe(longText);
    }

    const unrelatedOutcome = await createSpaceExport(spaceDb.db, spaceCId, {
      projectId: unrelatedProjectId,
    });
    expect(unrelatedOutcome.kind).toBe("ok");
    if (unrelatedOutcome.kind === "ok") {
      expect(unrelatedOutcome.value.manifest.scope).toEqual({
        kind: "project",
        projectId: unrelatedProjectId,
        projectName: "Unrelated Project",
      });
      expect(unrelatedOutcome.value.manifest.highlights).toHaveLength(0);
    }
  });

  test("reads all export tables from one consistent repeatable-read snapshot during concurrent ingestion", async () => {
    const concurrentSourceId = randomUUID();
    const concurrentDocId = randomUUID();
    let resolveSourcesDone: (() => void) | undefined;
    const sourcesDone = new Promise<void>((resolve) => {
      resolveSourcesDone = resolve;
    });
    let concurrentCommitPromise: Promise<void> | undefined;

    function triggerConcurrentCommit(): Promise<void> {
      if (concurrentCommitPromise === undefined) {
        concurrentCommitPromise = spaceDb.db.transaction(async (writerTx) => {
          await writerTx.insert(sources).values({
            id: concurrentSourceId,
            spaceId: spaceCId,
            kind: "readwise_import",
            name: "Concurrent Readwise Batch",
          });
          await writerTx.insert(documents).values({
            id: concurrentDocId,
            spaceId: spaceCId,
            sourceId: concurrentSourceId,
            kind: "book",
            title: "Concurrent Snapshot Book",
            readingStatus: "archived",
            brainStatus: "evergreen",
            fetchStatus: "ready",
          });
        });
      }
      return concurrentCommitPromise;
    }

    function wrapThenable<T extends object>(
      query: T,
      hook: {
        readonly before?: () => Promise<void>;
        readonly after?: () => void;
      },
    ): T {
      return new Proxy(query, {
        get(target, prop, receiver) {
          if (prop === "then") {
            const rawThen = Reflect.get(target, prop, target);
            if (typeof rawThen !== "function") {
              return rawThen;
            }
            return (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown,
            ) => {
              const run = async () => {
                if (hook.before !== undefined) {
                  await hook.before();
                }
                const result = await new Promise<unknown>((res, rej) => {
                  rawThen.call(target, res, rej);
                });
                hook.after?.();
                return result;
              };
              return run().then(onFulfilled, onRejected);
            };
          }
          const value = Reflect.get(target, prop, target);
          if (typeof value === "function") {
            return (...args: unknown[]) => {
              const out = value.apply(target, args);
              if (out === target) {
                return receiver;
              }
              return out;
            };
          }
          return value;
        },
      });
    }

    const proxyDb = new Proxy(spaceDb.db, {
      get(dbTarget, dbProp) {
        if (dbProp === "transaction") {
          return (
            callback: Parameters<typeof dbTarget.transaction>[0],
            config?: Parameters<typeof dbTarget.transaction>[1],
          ) =>
            dbTarget.transaction((realTx) => {
              const wrappedTx = new Proxy(realTx, {
                get(txTarget, txProp) {
                  if (txProp === "select") {
                    return (
                      ...selectArgs: Parameters<typeof txTarget.select>
                    ) => {
                      const selectBuilder = txTarget.select(...selectArgs);
                      return new Proxy(selectBuilder, {
                        get(bTarget, bProp) {
                          if (bProp === "from") {
                            return (
                              table: Parameters<typeof bTarget.from>[0],
                            ) => {
                              const fromQuery = bTarget.from(table);
                              if (table === sources) {
                                return wrapThenable(fromQuery, {
                                  after: () => {
                                    resolveSourcesDone?.();
                                  },
                                });
                              }
                              if (table === documents) {
                                return wrapThenable(fromQuery, {
                                  before: async () => {
                                    await sourcesDone;
                                    await triggerConcurrentCommit();
                                  },
                                });
                              }
                              return fromQuery;
                            };
                          }
                          return Reflect.get(bTarget, bProp, bTarget);
                        },
                      });
                    };
                  }
                  const value = Reflect.get(txTarget, txProp, txTarget);
                  return typeof value === "function"
                    ? value.bind(txTarget)
                    : value;
                },
              });
              return callback(wrappedTx);
            }, config);
        }
        const value = Reflect.get(dbTarget, dbProp, dbTarget);
        return typeof value === "function" ? value.bind(dbTarget) : value;
      },
    });

    const proxySpaceDb: SpaceDb = {
      db: proxyDb,
      client: spaceDb.client,
      close: spaceDb.close,
    };

    const app = createApiApp({
      spaceDb: proxySpaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17-snap", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const exportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtC}`,
      },
      body: JSON.stringify({}),
    });
    expect(exportResp.status).toBe(200);
    expect(concurrentCommitPromise).toBeDefined();
    await concurrentCommitPromise;

    const bundle = ExportBundleV1Schema.parse(await exportResp.json());
    const exportedConcurrentDoc = bundle.manifest.documents.find(
      (doc) => doc.id === concurrentDocId,
    );
    expect(exportedConcurrentDoc).toBeUndefined();

    // A subsequent export after the concurrent commit sees both Source and Document intact
    const afterResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtC}`,
      },
      body: JSON.stringify({}),
    });
    expect(afterResp.status).toBe(200);
    const afterBundle = ExportBundleV1Schema.parse(await afterResp.json());
    expect(
      afterBundle.manifest.sources.some((src) => src.id === concurrentSourceId),
    ).toBe(true);
    expect(
      afterBundle.manifest.documents.find((doc) => doc.id === concurrentDocId)
        ?.sourceId,
    ).toBe(concurrentSourceId);
  });

  test("reconciles restored Recall Card FSRS state against retained review_events when restoring an older export into the same Space", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17-fold", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const docId = randomUUID();
    const hlId = randomUUID();
    const cardId = randomUUID();
    const createdAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);

    await spaceDb.db.insert(documents).values({
      id: docId,
      spaceId: spaceCId,
      kind: "book",
      title: "Spaced Repetition Handbook",
      readingStatus: "archived",
      brainStatus: "evergreen",
      fetchStatus: "ready",
    });
    await spaceDb.db.insert(highlights).values({
      id: hlId,
      spaceId: spaceCId,
      documentId: docId,
      text: "Retrieval practice strengthens long-term memory traces.",
      contentHash: sha256Hex("retrieval-practice-finding-4"),
    });
    await spaceDb.db.insert(learningEnrolments).values({
      id: randomUUID(),
      spaceId: spaceCId,
      highlightId: hlId,
      status: "active",
      enrolledAt: createdAt,
    });
    await spaceDb.db.insert(recallCards).values({
      id: cardId,
      spaceId: spaceCId,
      highlightId: hlId,
      mode: "cloze",
      front: "{{c1::Retrieval practice}} strengthens memory traces.",
      back: "Retrieval practice",
      dueAt: createdAt,
      stability: 0,
      difficulty: 0,
      elapsedDays: 0,
      scheduledDays: 0,
      reps: 0,
      lapses: 0,
      state: 0,
      lastReviewAt: null,
      muted: false,
      createdAt,
      updatedAt: createdAt,
    });

    // Export at 0 reviews
    const zeroReviewExportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtC}`,
      },
      body: JSON.stringify({}),
    });
    expect(zeroReviewExportResp.status).toBe(200);
    const zeroReviewBundle = ExportBundleV1Schema.parse(
      await zeroReviewExportResp.json(),
    );

    const submitReview = async (daysAgo: number, rating: 1 | 2 | 3 | 4) => {
      const reviewedAt = new Date(
        Date.now() - daysAgo * 24 * 60 * 60 * 1000,
      ).toISOString();
      const resp = await app.request("/v1/recall/review", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwtC}`,
        },
        body: JSON.stringify({
          cardId,
          rating,
          eventId: randomUUID(),
          reviewedAt,
        }),
      });
      expect(resp.status).toBe(200);
    };

    // Review 1 -> export (1 review in archive)
    await submitReview(6, 3);
    const oneReviewExportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtC}`,
      },
      body: JSON.stringify({}),
    });
    expect(oneReviewExportResp.status).toBe(200);
    const oneReviewBundle = ExportBundleV1Schema.parse(
      await oneReviewExportResp.json(),
    );
    expect(
      oneReviewBundle.manifest.recallCards.find((card) => card.id === cardId)
        ?.reps,
    ).toBe(1);

    // Reviews 2 and 3 after export
    await submitReview(3, 3);
    await submitReview(1, 4);

    const [beforeRestoreCard] = await spaceDb.db
      .select()
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(beforeRestoreCard?.reps).toBe(3);
    if (beforeRestoreCard === undefined) return;

    // Restore older 1-review export into the same Space -> retained 3-review ledger must win
    const restoreOneResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtC}`,
      },
      body: JSON.stringify({ manifest: oneReviewBundle.manifest }),
    });
    expect(restoreOneResp.status).toBe(200);

    const [afterOneRestoreCard] = await spaceDb.db
      .select()
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(afterOneRestoreCard?.reps).toBe(3);
    expect(afterOneRestoreCard?.stability).toBe(beforeRestoreCard.stability);
    expect(afterOneRestoreCard?.difficulty).toBe(beforeRestoreCard.difficulty);
    expect(afterOneRestoreCard?.dueAt.getTime()).toBe(
      beforeRestoreCard.dueAt.getTime(),
    );
    expect(afterOneRestoreCard?.lastReviewAt?.getTime()).toBe(
      beforeRestoreCard.lastReviewAt?.getTime(),
    );
    expect(afterOneRestoreCard?.state).toBe(beforeRestoreCard.state);

    // Restore even older 0-review export -> retained 3-review ledger still wins
    const restoreZeroResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwtC}`,
      },
      body: JSON.stringify({ manifest: zeroReviewBundle.manifest }),
    });
    expect(restoreZeroResp.status).toBe(200);

    const [afterZeroRestoreCard] = await spaceDb.db
      .select()
      .from(recallCards)
      .where(eq(recallCards.id, cardId));
    expect(afterZeroRestoreCard?.reps).toBe(3);
    expect(afterZeroRestoreCard?.dueAt.getTime()).toBe(
      beforeRestoreCard.dueAt.getTime(),
    );
  });
});

describe("restore title_embedding and overlapping body chunks [control:snapshot-chunks-replace]", () => {
  let spaceDb: SpaceDb;
  const userId = randomUUID();
  let spaceId = "";
  const vectorFor = (seed: number) =>
    Array.from({ length: 1536 }, (_, index) => Math.cos(seed + index));
  const workingEmbed = async (texts: readonly string[]) =>
    texts.map((_, index) => vectorFor(index + 1));
  const failingEmbed = async (texts: readonly string[]) => texts.map(() => []);

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`export-title-embed-${userId}@almetia.test`})
    `;
    const [space] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, userId));
    if (space === undefined) throw new Error("Expected Space for test user");
    spaceId = space.id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    await spaceDb.close();
  });

  test("restores title_embedding, clears it to null on a rename during AI failure, keeps it on an unchanged title, and rebuilds chunks past char 12,000", async () => {
    const documentId = randomUUID();
    const staleVector = vectorFor(99);
    const body = Array.from(
      { length: 2_600 },
      (_, index) => `word${index.toString(36)}`,
    ).join(" ");
    const markdown = `${body} restoresentinel`;
    await spaceDb.db.insert(documents).values({
      id: documentId,
      spaceId,
      kind: "web",
      title: "Original Title",
      author: "Original Author",
      readingStatus: "inbox",
      brainStatus: "none",
      fetchStatus: "ready",
      titleEmbedding: staleVector,
    });
    await spaceDb.db.insert(documentSnapshots).values({
      spaceId,
      documentId,
      markdownContent: markdown,
      sanitizedHtml: null,
      extractedWith: "test",
      contentHash: sha256Hex(markdown),
    });
    const exported = await createSpaceExport(spaceDb.db, spaceId, {});
    if (exported.kind !== "ok") throw new Error("Expected export");
    const manifest = exported.value.manifest;
    const renamed: ExportManifestV1 = {
      ...manifest,
      documents: manifest.documents.map((doc) =>
        doc.id === documentId ? { ...doc, title: "Renamed Title" } : doc,
      ),
    };
    const readDocument = async () => {
      const [row] = await spaceDb.db
        .select({
          title: documents.title,
          titleEmbedding: documents.titleEmbedding,
        })
        .from(documents)
        .where(eq(documents.id, documentId));
      return row;
    };
    const actor = { userId, spaceId };

    const unchangedFailed = await restoreSpaceExport(
      spaceDb,
      actor,
      { manifest },
      { embedTexts: failingEmbed },
    );
    expect(unchangedFailed.kind).toBe("ok");
    const kept = (await readDocument())?.titleEmbedding;
    expect(kept).toHaveLength(1536);
    expect(kept?.[3]).toBeCloseTo(staleVector[3] ?? Number.NaN, 5);

    const renamedFailed = await restoreSpaceExport(
      spaceDb,
      actor,
      { manifest: renamed },
      { embedTexts: failingEmbed },
    );
    expect(renamedFailed.kind).toBe("ok");
    expect(await readDocument()).toEqual({
      title: "Renamed Title",
      titleEmbedding: null,
    });

    const renamedBack = await restoreSpaceExport(
      spaceDb,
      actor,
      { manifest },
      { embedTexts: workingEmbed },
    );
    expect(renamedBack.kind).toBe("ok");
    const restored = await readDocument();
    expect(restored?.title).toBe("Original Title");
    expect(restored?.titleEmbedding).toHaveLength(1536);
    expect(restored?.titleEmbedding?.[3]).toBeCloseTo(
      vectorFor(1)[3] ?? Number.NaN,
      5,
    );

    const bodyChunks = await spaceDb.db
      .select({ content: chunks.content, chunkIndex: chunks.chunkIndex })
      .from(chunks)
      .where(eq(chunks.documentId, documentId));
    expect(bodyChunks.length).toBeGreaterThan(10);
    expect(
      bodyChunks.some((chunk) => chunk.content.includes("restoresentinel")),
    ).toBe(true);
    expect(bodyChunks.every((chunk) => chunk.content.length <= 1360)).toBe(
      true,
    );
  });
});
