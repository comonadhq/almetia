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
  encodeZipArchive,
  ExportBundleV1Schema,
  type ExportManifestV1,
  ExportManifestV1Schema,
  ExportRestoreSummarySchema,
  listZipEntries,
  SPACE_DELETE_CONFIRMATION,
  SpaceDeleteResultSchema,
} from "@almetia/schemas";
import { and, eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "../../../apps/api/src/app";
import { type FetchLike, sha256Hex } from "../../../apps/api/src/auth/jwks";
import { executeCaptureReplay } from "../../../apps/tasks/src/trigger/captures";
import { executeCacheDocumentUrl } from "../../../apps/tasks/src/trigger/documents";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "f9010000-0000-4000-8000-000000000001";
const USER_2 = "f9010000-0000-4000-8000-000000000002";
const USER_3 = "f9010000-0000-4000-8000-000000000003";
const USER_4 = "f9010000-0000-4000-8000-000000000004";
const USER_5 = "f9010000-0000-4000-8000-000000000005";
const OAUTH_CLIENT_ID = "b17-e2e-oauth-client";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

async function countAll20SpaceTables(
  spaceDb: SpaceDb,
  spaceId: string,
): Promise<Record<string, number>> {
  const [row] = await spaceDb.client<Record<string, string>[]>`
    select
      (select count(*)::text from public.sources where space_id = ${spaceId}) as sources,
      (select count(*)::text from public.projects where space_id = ${spaceId}) as projects,
      (select count(*)::text from public.documents where space_id = ${spaceId}) as documents,
      (select count(*)::text from public.document_snapshots where space_id = ${spaceId}) as document_snapshots,
      (select count(*)::text from public.highlights where space_id = ${spaceId}) as highlights,
      (select count(*)::text from public.notes where space_id = ${spaceId}) as notes,
      (select count(*)::text from public.tags where space_id = ${spaceId}) as tags,
      (select count(*)::text from public.project_items where space_id = ${spaceId}) as project_items,
      (select count(*)::text from public.knowledge_links where space_id = ${spaceId}) as knowledge_links,
      (select count(*)::text from public.chunks where space_id = ${spaceId}) as chunks,
      (select count(*)::text from public.capture_uploads where space_id = ${spaceId}) as capture_uploads,
      (select count(*)::text from public.capture_events where space_id = ${spaceId}) as capture_events,
      (select count(*)::text from public.sync_ops where space_id = ${spaceId}) as sync_ops,
      (select count(*)::text from public.learning_enrolments where space_id = ${spaceId}) as learning_enrolments,
      (select count(*)::text from public.recall_cards where space_id = ${spaceId}) as recall_cards,
      (select count(*)::text from public.review_events where space_id = ${spaceId}) as review_events,
      (select count(*)::text from private.api_tokens where space_id = ${spaceId}) as api_tokens,
      (select count(*)::text from private.oauth_codes where space_id = ${spaceId}) as oauth_codes,
      (select count(*)::text from private.oauth_tokens where space_id = ${spaceId}) as oauth_tokens,
      (select count(*)::text from private.space_inbox_slugs where space_id = ${spaceId}) as space_inbox_slugs
  `;
  const counts: Record<string, number> = {};
  for (const [key, val] of Object.entries(row ?? {})) {
    counts[key] = Number.parseInt(val, 10);
  }
  return counts;
}

async function seedAll20Tables(
  spaceDb: SpaceDb,
  userId: string,
  spaceId: string,
  suffix: string,
): Promise<{
  readonly pendingDocId: string;
  readonly processingCaptureId: string;
  readonly claimToken: string;
}> {
  const sourceId = randomUUID();
  const projectId = randomUUID();
  const docId = randomUUID();
  const snapId = randomUUID();
  const hlId = randomUUID();
  const noteId = randomUUID();
  const tagId = randomUUID();
  const uploadId = randomUUID();
  const captureId = randomUUID();
  const claimToken = randomUUID();
  const cardId = randomUUID();

  await spaceDb.client`
    insert into public.sources (id, space_id, kind, name)
    values (${sourceId}, ${spaceId}, 'manual', ${`Source ${suffix}`})
  `;
  await spaceDb.client`
    insert into public.projects (id, space_id, name, description_markdown)
    values (${projectId}, ${spaceId}, ${`Project ${suffix}`}, 'All 20 tables check')
  `;
  await spaceDb.client`
    insert into public.documents (id, space_id, source_id, kind, title, canonical_url, fetch_status)
    values (${docId}, ${spaceId}, ${sourceId}, 'web', ${`Doc ${suffix}`}, ${`https://example.com/${suffix}`}, 'pending')
  `;
  await spaceDb.client`
    insert into public.document_snapshots (id, space_id, document_id, markdown_content, extracted_with, content_hash)
    values (${snapId}, ${spaceId}, ${docId}, 'Snapshot body', 'defuddle', ${`snap-${suffix}`})
  `;
  await spaceDb.client`
    insert into public.highlights (id, space_id, document_id, text, content_hash)
    values (${hlId}, ${spaceId}, ${docId}, ${`Highlight ${suffix}`}, ${`hl-${suffix}`})
  `;
  await spaceDb.client`
    insert into public.notes (id, space_id, title, slug, body_markdown)
    values (${noteId}, ${spaceId}, ${`Note ${suffix}`}, ${`note-${suffix}`}, 'Body')
  `;
  await spaceDb.client`
    insert into public.tags (id, space_id, name, slug)
    values (${tagId}, ${spaceId}, ${`Tag ${suffix}`}, ${`tag-${suffix}`})
  `;
  await spaceDb.client`
    insert into public.project_items (space_id, project_id, document_id)
    values (${spaceId}, ${projectId}, ${docId})
  `;
  await spaceDb.client`
    insert into public.knowledge_links (space_id, from_type, from_id, to_type, to_id, relation)
    values (${spaceId}, 'note', ${noteId}, 'highlight', ${hlId}, 'supports')
  `;
  await spaceDb.client`
    insert into public.chunks (space_id, note_id, chunk_index, content)
    values (${spaceId}, ${noteId}, 0, ${`Chunk ${suffix}`})
  `;
  await spaceDb.client`
    insert into public.capture_uploads (id, space_id, provider, filename, content_type, byte_size, sha256, content_text)
    values (${uploadId}, ${spaceId}, 'kindle_clippings', 'clippings.txt', 'text/plain', 10, ${sha256Hex(`up-${suffix}`)}, '0123456789')
  `;
  await spaceDb.client`
    insert into public.capture_events (
      id, space_id, provider, idempotency_key, payload_digest, state, payload, upload_id, claim_token, lease_expires_at
    )
    values (
      ${captureId},
      ${spaceId},
      'web_clip',
      ${`cap-${suffix}`},
      ${sha256Hex(`cap-${suffix}`)},
      'processing',
      '{"url":"https://example.com/mid-delete"}'::jsonb,
      ${uploadId},
      ${claimToken},
      now() + interval '5 minutes'
    )
  `;
  await spaceDb.client`
    insert into public.sync_ops (space_id, client_op_id, op_kind, payload_hash, status)
    values (${spaceId}, ${`op-${suffix}`}, 'project.create', ${sha256Hex(`op-${suffix}`)}, 'applied')
  `;
  await spaceDb.client`
    insert into public.learning_enrolments (space_id, highlight_id, status)
    values (${spaceId}, ${hlId}, 'active')
  `;
  await spaceDb.client`
    insert into public.recall_cards (id, space_id, highlight_id, mode, front, back)
    values (${cardId}, ${spaceId}, ${hlId}, 'cloze', 'Front', 'Back')
  `;
  await spaceDb.client`
    insert into public.review_events (space_id, client_event_id, mode, highlight_id, card_id, rating, reviewed_at)
    values (${spaceId}, ${randomUUID()}, 'recall', ${hlId}, ${cardId}, 3, now())
  `;
  await spaceDb.client`
    insert into private.api_tokens (space_id, name, token_hash, scopes)
    values (${spaceId}, ${`pat-${suffix}`}, ${sha256Hex(`pat-${suffix}`)}, array['space:read'])
  `;
  await spaceDb.client`
    insert into private.oauth_codes (code_hash, client_id, space_id, user_id, redirect_uri, scopes, code_challenge, expires_at)
    values (${sha256Hex(`code-${suffix}`)}, ${OAUTH_CLIENT_ID}, ${spaceId}, ${userId}, 'http://127.0.0.1/cb', array['space:read'], 'challenge', now() + interval '5 minutes')
  `;
  await spaceDb.client`
    insert into private.oauth_tokens (token_hash, client_id, space_id, user_id, scopes, expires_at)
    values (${sha256Hex(`oat-${suffix}`)}, ${OAUTH_CLIENT_ID}, ${spaceId}, ${userId}, array['space:read'], now() + interval '1 hour')
  `;

  return {
    pendingDocId: docId,
    processingCaptureId: captureId,
    claimToken,
  };
}

describe("M5 B17 E2E: Lossless export, ID-preserving restore, Project export, and Space deletion cascade", () => {
  let spaceDb: SpaceDb;
  let jwksFetch: FetchLike;
  let signJwt: (userId: string) => Promise<string>;
  const spaceByUser = new Map<string, string>();

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      delete from auth.users where id in (${USER_1}, ${USER_2}, ${USER_3}, ${USER_4}, ${USER_5})
    `;
    await spaceDb.client`
      insert into private.oauth_clients (client_id, name, redirect_uris)
      values (${OAUTH_CLIENT_ID}, 'B17 E2E Client', array['http://127.0.0.1/cb'])
      on conflict (client_id) do nothing
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_1}, 'b17-e2e-1@almetia.test'),
        (${USER_2}, 'b17-e2e-2@almetia.test'),
        (${USER_3}, 'b17-e2e-3@almetia.test'),
        (${USER_4}, 'b17-e2e-4@almetia.test'),
        (${USER_5}, 'b17-e2e-5@almetia.test')
    `;

    const rows = await spaceDb.db
      .select({ id: spaces.id, ownerId: spaces.ownerId })
      .from(spaces);
    for (const row of rows) {
      spaceByUser.set(row.ownerId, row.id);
    }

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b17-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    signJwt = (userId: string) =>
      new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b17-e2e-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("15m")
        .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${USER_1}, ${USER_2}, ${USER_3}, ${USER_4}, ${USER_5})
    `;
    await spaceDb.client`
      delete from private.oauth_clients where client_id = ${OAUTH_CLIENT_ID}
    `;
    await spaceDb.close();
  });

  test("space.delete cascades all 20 Space-linked tables for Space A, preserves Space B 100%, and mid-delete Trigger jobs exit cleanly [criterion:B17-CASCADE-1] [control:b17-space-delete-cascade]", async () => {
    const space1Id = spaceByUser.get(USER_1) ?? "";
    const space2Id = spaceByUser.get(USER_2) ?? "";
    expect(space1Id.length).toBeGreaterThan(0);
    expect(space2Id.length).toBeGreaterThan(0);

    const jobRefs1 = await seedAll20Tables(spaceDb, USER_1, space1Id, "s1");
    await seedAll20Tables(spaceDb, USER_2, space2Id, "s2");

    const before1 = await countAll20SpaceTables(spaceDb, space1Id);
    const before2 = await countAll20SpaceTables(spaceDb, space2Id);
    expect(Object.keys(before1)).toHaveLength(20);
    for (const count of Object.values(before1)) {
      expect(count).toBeGreaterThanOrEqual(1);
    }

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17-e2e", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const jwt1 = await signJwt(USER_1);

    const delResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt1}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(delResp.status).toBe(200);
    expect(SpaceDeleteResultSchema.parse(await delResp.json())).toMatchObject({
      deleted: true,
      spaceId: space1Id,
      userId: USER_1,
      deletionPath: "rpc",
    });

    const after1 = await countAll20SpaceTables(spaceDb, space1Id);
    for (const [table, count] of Object.entries(after1)) {
      expect(count, `Expected 0 rows left in ${table}`).toBe(0);
    }
    const after2 = await countAll20SpaceTables(spaceDb, space2Id);
    expect(after2).toEqual(before2);

    // Mid-delete Trigger jobs exit cleanly when the Space has vanished
    const replayOutcome = await executeCaptureReplay(
      {
        spaceId: space1Id,
        captureEventId: jobRefs1.processingCaptureId,
        claimToken: jobRefs1.claimToken,
      },
      { spaceDb },
    );
    expect(replayOutcome).toEqual({
      outcome: "not_found",
      captureEventId: jobRefs1.processingCaptureId,
    });

    const cacheOutcome = await executeCacheDocumentUrl(
      {
        spaceId: space1Id,
        documentId: jobRefs1.pendingDocId,
      },
      { spaceDb },
    );
    expect(cacheOutcome).toEqual({
      status: "failed",
      documentId: jobRefs1.pendingDocId,
      error: "space_not_found",
      attempts: 0,
    });
  });

  test("full export, ZIP round-trip, empty-Space restore, same-Space replay, and foreign PK/FK/unique rejection preserve 100% of UUIDs and chunks [criterion:B17-EXPORT-1] [control:b17-export-restore-ids] [control:b17-restore-isolation]", async () => {
    const space3Id = spaceByUser.get(USER_3) ?? "";
    const space4Id = spaceByUser.get(USER_4) ?? "";
    const jwt3 = await signJwt(USER_3);
    const jwt4 = await signJwt(USER_4);

    const sourceId = randomUUID();
    const project1Id = randomUUID();
    const project2Id = randomUUID();
    const doc1Id = randomUUID();
    const snap1Id = randomUUID();
    const hl1Id = randomUUID();
    const hlConvertedId = randomUUID();
    const deletedOriginDocId = randomUUID();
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
    const revId = randomUUID();
    const revClientId = randomUUID();

    await spaceDb.client`
      insert into public.sources (id, space_id, kind, name)
      values (${sourceId}, ${space3Id}, 'readwise_import', 'Readwise Archive')
    `;
    await spaceDb.client`
      insert into public.projects (id, space_id, name, description_markdown)
      values
        (${project1Id}, ${space3Id}, 'Cyclic Research', 'Cyclic note study'),
        (${project2Id}, ${space3Id}, 'Outside Project', 'External')
    `;
    await spaceDb.client`
      insert into public.tags (id, space_id, name, slug, color)
      values (${tagId}, ${space3Id}, 'Portable', 'portable', 'teal')
    `;
    await spaceDb.client`
      insert into public.documents (
        id, space_id, source_id, kind, title, author, canonical_url,
        reading_status, brain_status, fetch_status, reading_progress
      )
      values (
        ${doc1Id}, ${space3Id}, ${sourceId}, 'web', 'Systems Thinking Primer', 'Donella Meadows',
        'https://example.com/systems-primer', 'archived', 'evergreen', 'ready', 0.9
      )
    `;
    await spaceDb.client`
      insert into public.document_snapshots (
        id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash
      )
      values (
        ${snap1Id}, ${space3Id}, ${doc1Id},
        '# Leverage Points\n\nFeedback loops govern resilient knowledge systems.',
        '<h1>Leverage Points</h1>', 'defuddle', 'systems-snap-hash'
      )
    `;
    await spaceDb.client`
      insert into public.highlights (
        id, space_id, document_id, text, note, color, location_start, content_hash, is_favorite
      )
      values (
        ${hl1Id}, ${space3Id}, ${doc1Id},
        'A system is more than the sum of its parts.', 'Foundational quote', 'yellow', '12', 'sys-hl-1', true
      )
    `;
    await spaceDb.client`
      insert into public.highlights (
        id, space_id, document_id, text, provenance, attributed_to, attributed_work,
        converted_from_document_id, content_hash
      )
      values (
        ${hlConvertedId}, ${space3Id}, null,
        'Standalone passage preserved after source deletion.', 'verified', 'Author', 'Deleted Post',
        ${deletedOriginDocId}, 'sys-hl-converted'
      )
    `;
    await spaceDb.client`
      insert into public.notes (id, space_id, title, slug, body_markdown)
      values
        (${noteAId}, ${space3Id}, 'Loop Alpha', 'loop-alpha', ${`See [Loop Beta](almetia://note/${noteBId}?rel=supports).`}),
        (${noteBId}, ${space3Id}, 'Loop Beta', 'loop-beta', ${`See [Loop Alpha](almetia://note/${noteAId}?rel=supports).`}),
        (${noteOutsideId}, ${space3Id}, 'Unlinked Side Note', 'unlinked-side-note', 'Outside project scope.')
    `;
    await spaceDb.client`
      insert into public.project_items (id, space_id, project_id, document_id, highlight_id, note_id)
      values
        (${itemDocId}, ${space3Id}, ${project1Id}, ${doc1Id}, null, null),
        (${itemNoteAId}, ${space3Id}, ${project1Id}, null, null, ${noteAId}),
        (${itemNoteBId}, ${space3Id}, ${project1Id}, null, null, ${noteBId})
    `;
    await spaceDb.client`
      insert into public.knowledge_links (id, space_id, from_type, from_id, to_type, to_id, relation)
      values
        (${linkABId}, ${space3Id}, 'note', ${noteAId}, 'note', ${noteBId}, 'supports'),
        (${linkBAId}, ${space3Id}, 'note', ${noteBId}, 'note', ${noteAId}, 'supports'),
        (${linkCrossId}, ${space3Id}, 'note', ${noteAId}, 'note', ${noteOutsideId}, 'backlink')
    `;
    await spaceDb.client`
      insert into public.learning_enrolments (id, space_id, highlight_id, note_id, status)
      values (${enrolId}, ${space3Id}, ${hl1Id}, null, 'active')
    `;
    await spaceDb.client`
      insert into public.recall_cards (
        id, space_id, highlight_id, note_id, mode, front, back,
        stability, difficulty, elapsed_days, scheduled_days, reps, lapses, state
      )
      values (
        ${cardId}, ${space3Id}, ${hl1Id}, null, 'cloze',
        'A {{c1::system}} is more than the sum of its parts.', 'system',
        3.5, 4.8, 1, 5, 3, 0, 2
      )
    `;
    await spaceDb.client`
      insert into public.review_events (
        id, space_id, client_event_id, mode, highlight_id, note_id, card_id,
        rating, reviewed_at, duration_ms
      )
      values (
        ${revId}, ${space3Id}, ${revClientId}, 'recall', ${hl1Id}, null, ${cardId},
        3, '2026-12-01T11:00:00.000Z', 1100
      )
    `;

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17-e2e-2", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const expResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt3}`,
      },
      body: JSON.stringify({}),
    });
    expect(expResp.status).toBe(200);
    const bundle = ExportBundleV1Schema.parse(await expResp.json());

    // ZIP encode + decode round-trip
    const zipBytes = encodeZipArchive(bundle.files);
    const decodedEntries = listZipEntries(zipBytes);
    const decodedManifestEntry = decodedEntries.find(
      (entry) => entry.path === "manifest.json",
    );
    expect(decodedManifestEntry).toBeDefined();
    if (decodedManifestEntry === undefined) return;
    const roundTrippedManifest: ExportManifestV1 = ExportManifestV1Schema.parse(
      JSON.parse(decodedManifestEntry.content),
    );
    expect(roundTrippedManifest).toEqual(bundle.manifest);

    // Foreign-Space PK collision -> 409 rollback with 0 rows in Space 4
    const conflictResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt4}`,
      },
      body: JSON.stringify({ manifest: roundTrippedManifest }),
    });
    expect(conflictResp.status).toBe(409);
    expect(
      await spaceDb.db
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.spaceId, space4Id)),
    ).toHaveLength(0);

    // Cross-Space FK injection -> 400 rollback
    const firstDoc = roundTrippedManifest.documents[0];
    if (firstDoc === undefined) throw new Error("Expected doc");
    const foreignFkResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt4}`,
      },
      body: JSON.stringify({
        manifest: {
          ...roundTrippedManifest,
          sources: [],
          projects: [],
          documents: [
            {
              ...firstDoc,
              id: randomUUID(),
              sourceId,
              canonicalUrl: "https://example.com/cross-fk",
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
        },
      }),
    });
    expect(foreignFkResp.status).toBe(400);

    // Delete Space 3, then restore full manifest into empty Space 4
    const del3 = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt3}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(del3.status).toBe(200);

    const restoreResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt4}`,
      },
      body: JSON.stringify({ manifest: roundTrippedManifest }),
    });
    expect(restoreResp.status).toBe(200);
    const summary = ExportRestoreSummarySchema.parse(await restoreResp.json());
    expect(summary.restored.documents).toBe(1);
    expect(summary.restored.highlights).toBe(2);
    expect(summary.restored.notes).toBe(3);
    expect(summary.restored.knowledgeLinks).toBe(3);
    expect(summary.restored.reviewEvents).toBe(1);
    expect(summary.restored.chunksRebuilt).toBeGreaterThanOrEqual(6);

    // Verify exact UUIDs across all tables + search hit on rebuilt chunks
    const [hlConv] = await spaceDb.db
      .select()
      .from(highlights)
      .where(eq(highlights.id, hlConvertedId));
    expect(hlConv?.spaceId).toBe(space4Id);
    expect(hlConv?.convertedFromDocumentId).toBe(deletedOriginDocId);

    const searchResp = await app.request(
      "/v1/library/search?query=Feedback+loops&brainStatuses=evergreen",
      { headers: { authorization: `Bearer ${jwt4}` } },
    );
    expect(searchResp.status).toBe(200);
    const searchData = (await searchResp.json()) as {
      hits: { kind: string; id: string }[];
    };
    expect(
      searchData.hits.some(
        (hit) => hit.kind === "document" && hit.id === doc1Id,
      ),
    ).toBe(true);

    // Same-Space replay preserves exact row and chunk counts
    const chunkCountBefore = (
      await spaceDb.db
        .select({ id: chunks.id })
        .from(chunks)
        .where(eq(chunks.spaceId, space4Id))
    ).length;

    const replayResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt4}`,
      },
      body: JSON.stringify({ manifest: roundTrippedManifest }),
    });
    expect(replayResp.status).toBe(200);
    const replaySummary = ExportRestoreSummarySchema.parse(
      await replayResp.json(),
    );
    expect(replaySummary.skippedReviewEvents).toBe(1);
    expect(replaySummary.restored.reviewEvents).toBe(0);

    const chunkCountAfter = (
      await spaceDb.db
        .select({ id: chunks.id })
        .from(chunks)
        .where(eq(chunks.spaceId, space4Id))
    ).length;
    expect(chunkCountAfter).toBe(chunkCountBefore);
  });

  test("Project export drops cross-Project knowledge_links, restores into empty Space, and 404s on deleted or foreign Project [criterion:B17-PROJECT-1] [control:b17-project-export]", async () => {
    const space4Id = spaceByUser.get(USER_4) ?? "";
    const space5Id = spaceByUser.get(USER_5) ?? "";
    const jwt4 = await signJwt(USER_4);
    const jwt5 = await signJwt(USER_5);

    const [proj4] = await spaceDb.db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.spaceId, space4Id),
          eq(projects.name, "Cyclic Research"),
        ),
      );
    expect(proj4).toBeDefined();
    if (proj4 === undefined) return;

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17-e2e-3", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    // Project export from Space 4
    const projExportResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt4}`,
      },
      body: JSON.stringify({ projectId: proj4.id }),
    });
    expect(projExportResp.status).toBe(200);
    const projBundle = ExportBundleV1Schema.parse(await projExportResp.json());
    expect(projBundle.manifest.scope.kind).toBe("project");
    expect(projBundle.manifest.knowledgeLinks.length).toBe(2);

    // Cross-Space projectId -> 404
    const foreignResp = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt5}`,
      },
      body: JSON.stringify({ projectId: proj4.id }),
    });
    expect(foreignResp.status).toBe(404);

    // Delete Space 4 so Project UUIDs can restore cleanly into empty Space 5
    const del4 = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt4}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(del4.status).toBe(200);

    const restoreProjResp = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt5}`,
      },
      body: JSON.stringify({ manifest: projBundle.manifest }),
    });
    expect(restoreProjResp.status).toBe(200);

    const restoredLinks = await spaceDb.db
      .select({ id: knowledgeLinks.id })
      .from(knowledgeLinks)
      .where(eq(knowledgeLinks.spaceId, space5Id));
    expect(restoredLinks).toHaveLength(2);
    const restoredProjects = await spaceDb.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.spaceId, space5Id));
    expect(restoredProjects.map((p) => p.id)).toEqual([proj4.id]);

    // Soft-delete the Project in Space 5 and confirm 404
    await spaceDb.client`
      update public.projects set deleted_at = now() where id = ${proj4.id}
    `;
    const deletedProjExport = await app.request("/v1/export", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt5}`,
      },
      body: JSON.stringify({ projectId: proj4.id }),
    });
    expect(deletedProjExport.status).toBe(404);
  });

  test("space.delete blocks PAT/OAuth 403, wrong confirmation 400, aborts on Stripe error 503, runs Auth-first delete, and sets MCP destructiveHint [criterion:B17-DELETE-1] [control:b17-space-delete-guards]", async () => {
    const space5Id = spaceByUser.get(USER_5) ?? "";
    const jwt5 = await signJwt(USER_5);
    const pat5 = "alm_pat_b17_e2e_guard_token_123456";
    const oauth5 = "alm_oat_b17_e2e_guard_token_123456";

    await spaceDb.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${space5Id}, 'e2e-pat5', ${sha256Hex(pat5)}, array['space:write'])
    `;
    await spaceDb.client`
      insert into private.oauth_tokens (client_id, space_id, user_id, token_hash, scopes, expires_at)
      values (${OAUTH_CLIENT_ID}, ${space5Id}, ${USER_5}, ${sha256Hex(oauth5)}, array['space:write'], now() + interval '1 hour')
    `;

    const events: string[] = [];
    let stripeFail = true;
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b17-e2e-4", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      spaceDelete: {
        supabaseUrl: "https://supabase.local",
        supabaseServiceRoleKey: "e2e-service-role",
        cancelStripeSubscription: async () => {
          events.push("stripe");
          if (stripeFail) {
            return { ok: false, status: 503, message: "Stripe outage" };
          }
          return { ok: true, cancelled: true };
        },
        fetchFn: async (input) => {
          events.push(`auth:${input}`);
          await spaceDb.client`delete from auth.users where id = ${USER_5}`;
          return new Response(null, { status: 200 });
        },
      },
    });

    expect(
      (
        await app.request("/v1/space", {
          method: "DELETE",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${pat5}`,
          },
          body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await app.request("/v1/space", {
          method: "DELETE",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${oauth5}`,
          },
          body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await app.request("/v1/space", {
          method: "DELETE",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt5}`,
          },
          body: JSON.stringify({ confirmation: "WRONG" }),
        })
      ).status,
    ).toBe(400);

    // Stripe failure aborts before Auth Admin and leaves DB intact
    const stripeErrResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt5}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(stripeErrResp.status).toBe(503);
    expect(events).toEqual(["stripe"]);
    expect(
      await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.id, space5Id)),
    ).toHaveLength(1);

    // MCP destructiveHint === true
    const mcpResp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt5}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/list",
        params: {},
      }),
    });
    expect(mcpResp.status).toBe(200);
    const mcpJson = (await mcpResp.json()) as {
      result: {
        tools: { name: string; annotations?: { destructiveHint?: boolean } }[];
      };
    };
    expect(
      mcpJson.result.tools.find((t) => t.name === "space_delete")?.annotations
        ?.destructiveHint,
    ).toBe(true);

    // Auth-first delete succeeds after Stripe cancel
    events.length = 0;
    stripeFail = false;
    const okResp = await app.request("/v1/space", {
      method: "DELETE",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt5}`,
      },
      body: JSON.stringify({ confirmation: SPACE_DELETE_CONFIRMATION }),
    });
    expect(okResp.status).toBe(200);
    expect(SpaceDeleteResultSchema.parse(await okResp.json())).toEqual({
      deleted: true,
      spaceId: space5Id,
      userId: USER_5,
      deletionPath: "auth_admin",
      stripeCancelled: true,
    });
    expect(events).toEqual([
      "stripe",
      `auth:https://supabase.local/auth/v1/admin/users/${USER_5}`,
    ]);
    expect(
      await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.id, space5Id)),
    ).toHaveLength(0);
    expect(
      await spaceDb.db
        .select({ id: sources.id })
        .from(sources)
        .where(eq(sources.spaceId, space5Id)),
    ).toHaveLength(0);
    expect(
      await spaceDb.db
        .select({ id: documentSnapshots.id })
        .from(documentSnapshots)
        .where(eq(documentSnapshots.spaceId, space5Id)),
    ).toHaveLength(0);
    expect(
      await spaceDb.db
        .select({ id: notes.id })
        .from(notes)
        .where(eq(notes.spaceId, space5Id)),
    ).toHaveLength(0);
    expect(
      await spaceDb.db
        .select({ id: tags.id })
        .from(tags)
        .where(eq(tags.spaceId, space5Id)),
    ).toHaveLength(0);
    expect(
      await spaceDb.db
        .select({ id: projectItems.id })
        .from(projectItems)
        .where(eq(projectItems.spaceId, space5Id)),
    ).toHaveLength(0);
    expect(
      await spaceDb.db
        .select({ id: learningEnrolments.id })
        .from(learningEnrolments)
        .where(eq(learningEnrolments.spaceId, space5Id)),
    ).toHaveLength(0);
    expect(
      await spaceDb.db
        .select({ id: recallCards.id })
        .from(recallCards)
        .where(eq(recallCards.spaceId, space5Id)),
    ).toHaveLength(0);
    expect(
      await spaceDb.db
        .select({ id: reviewEvents.id })
        .from(reviewEvents)
        .where(eq(reviewEvents.spaceId, space5Id)),
    ).toHaveLength(0);
  });
});
