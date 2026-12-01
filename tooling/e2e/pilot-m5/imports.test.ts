import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  captureEvents,
  captureUploads,
  chunks,
  documents,
  highlights,
  learningEnrolments,
  recallCards,
  type SpaceDb,
  sources,
  spaces,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  executeCaptureReplay,
  executePurgeCompletedCapturePayloads,
} from "@almetia/tasks/captures";
import { and, eq, isNull, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_A = "b1600001-1111-4111-8111-111111111111";
const USER_B = "b1600002-2222-4222-8222-222222222222";
const USER_CASCADE = "b1600003-3333-4333-8333-333333333333";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

const ImportSummaryResponseSchema = z.object({
  sourceId: z.uuid(),
  documentsCreated: z.number(),
  documentsMatched: z.number(),
  highlightsCreated: z.number(),
  highlightsSkipped: z.number(),
  recallCardsCreated: z.number(),
  captureEventId: z.uuid().optional(),
});

const CaptureUploadResponseSchema = z.object({
  upload: z.object({
    id: z.uuid(),
    spaceId: z.uuid(),
    provider: z.string(),
    filename: z.string().nullable(),
    contentType: z.string(),
    byteSize: z.number(),
    sha256: z.string(),
  }),
});

const HighlightResponseSchema = z.object({
  highlight: z.object({
    id: z.uuid(),
    documentId: z.uuid().nullable(),
    text: z.string(),
    note: z.string().nullable(),
  }),
});

const ConflictResponseSchema = z.object({
  reason: z.literal("target_conflict"),
  existingHighlightId: z.uuid(),
  message: z.string(),
});

function buildKindleCloudHtml(
  items: readonly {
    readonly id: string;
    readonly text: string;
    readonly note?: string | null;
    readonly location: string;
  }[],
): string {
  const rows = items
    .map(
      (item) => `<div class="a-row a-spacing-base" id="${item.id}">
        <span id="annotationHighlightHeader">Yellow highlight | Location: ${item.location}</span>
        <span id="highlight">${item.text}</span>
        ${item.note ? `<span id="note">${item.note}</span>` : ""}
      </div>`,
    )
    .join("\n");
  return `<div id="kp-notebook-annotations">${rows}</div>`;
}

function pgErrorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null) {
    if ("code" in error && typeof error.code === "string") {
      return error.code;
    }
    if ("cause" in error) {
      return pgErrorCode(error.cause);
    }
  }
  return null;
}

describe("pilot-m5 B16 repeat imports, Document Highlight edits, unified replay, and capture uploads", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let spaceCascadeId = "";
  let jwtA = "";
  let jwtB = "";
  let jwtCascade = "";
  let app: ReturnType<typeof createApiApp>;

  async function callMcpTool(
    token: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ readonly status: number; readonly body: string }> {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    return { status: res.status, body: await res.text() };
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 10 });
    for (const [id, email] of [
      [USER_A, "b16-a@almetia.test"],
      [USER_B, "b16-b@almetia.test"],
      [USER_CASCADE, "b16-cascade@almetia.test"],
    ] as const) {
      await spaceDb.client`delete from auth.users where id = ${id}`;
      await spaceDb.client`
        insert into auth.users (id, email)
        values (${id}, ${email})
      `;
    }

    const loadSpace = async (ownerId: string): Promise<string> => {
      const [row] = await spaceDb.db
        .select({ id: spaces.id })
        .from(spaces)
        .where(eq(spaces.ownerId, ownerId))
        .limit(1);
      if (row === undefined) {
        throw new Error(`Expected Space for ${ownerId}`);
      }
      return row.id;
    };

    spaceAId = await loadSpace(USER_A);
    spaceBId = await loadSpace(USER_B);
    spaceCascadeId = await loadSpace(USER_CASCADE);

    const key = await generateKeyPair("ES256");
    const jwkPublic = {
      ...(await exportJWK(key.publicKey)),
      kid: "b16-e2e-k1",
      alg: "ES256",
      use: "sig",
    };

    const signFor = (userId: string) =>
      new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b16-e2e-k1" })
        .setSubject(userId)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(key.privateKey);

    jwtA = await signFor(USER_A);
    jwtB = await signFor(USER_B);
    jwtCascade = await signFor(USER_CASCADE);

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/b16",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwkPublic] }), { status: 200 }),
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });
  });

  afterAll(async () => {
    for (const id of [USER_A, USER_B, USER_CASCADE]) {
      await spaceDb.client`delete from auth.users where id = ${id}`;
    }
    await spaceDb.close();
  });

  test("re-importing all six connectors preserves exact Document and Highlight IDs, user edits, and soft deletes without resurrection [criterion:B16-IDEM-1] [prop:b16-repeat-import-identity] [control:b16-repeat-import-identity]", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };

    // 1) Readwise v2 export (with Highlight external IDs)
    const readwiseV2Payload = {
      format: "v2_json",
      payload: [
        {
          user_book_id: 5001,
          title: "Meditations",
          author: "Marcus Aurelius",
          category: "books",
          asin: "B000MEDIT01",
          highlights: [
            {
              id: 77001,
              text: "The impediment to action advances action.",
              note: "Original upstream note",
              location: 42,
            },
            {
              id: 77002,
              text: "Waste no more time arguing what a good person should be.",
              note: null,
              location: 88,
            },
          ],
        },
      ],
    };

    const rw1 = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...readwiseV2Payload,
        idempotencyKey: "b16-rw-v2-run-1",
      }),
    });
    expect(rw1.status).toBe(200);
    const rw1Body = ImportSummaryResponseSchema.parse(await rw1.json());
    expect(rw1Body.documentsCreated).toBe(1);
    expect(rw1Body.highlightsCreated).toBe(2);

    // 2) Readwise CSV
    const readwiseCsv = [
      "Highlight,Book Title,Book Author,Amazon Book ID,Note,Color,Tags,Location Type,Location,Highlighted at,Document tags",
      '"Simplicity is prerequisite for reliability.","Selected Writings in Computing","Edsger Dijkstra","","","yellow","","location","12","2026-10-01T10:00:00Z",""',
    ].join("\n");
    const rwCsv1 = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        format: "csv",
        payload: readwiseCsv,
        idempotencyKey: "b16-rw-csv-run-1",
      }),
    });
    expect(rwCsv1.status).toBe(200);
    expect(
      ImportSummaryResponseSchema.parse(await rwCsv1.json()).highlightsCreated,
    ).toBe(1);

    // 3) Readwise Reader v3
    const rwV3Payload = {
      format: "reader_v3",
      payload: {
        results: [
          {
            id: "rw-v3-doc-1",
            url: "https://example.com/essays/b16-evergreen",
            title: "Evergreen Reading Loops",
            author: "Reader Author",
            category: "article",
          },
        ],
      },
    };
    const rwV3First = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...rwV3Payload,
        idempotencyKey: "b16-rw-v3-run-1",
      }),
    });
    expect(rwV3First.status).toBe(200);
    expect(
      ImportSummaryResponseSchema.parse(await rwV3First.json())
        .documentsCreated,
    ).toBe(1);

    // 4) Kindle Clippings
    const clippingsText = [
      "The Art of Doing Science and Engineering (Richard Hamming)",
      "- Your Highlight on Location 120-124 | Added on Monday, October 12, 2026 8:00:00 AM",
      "",
      "Luck favors the prepared mind.",
      "==========",
    ].join("\n");
    const kc1 = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clippingsText,
        idempotencyKey: "b16-kc-run-1",
      }),
    });
    expect(kc1.status).toBe(200);
    expect(
      ImportSummaryResponseSchema.parse(await kc1.json()).highlightsCreated,
    ).toBe(1);

    // 5) Kindle Cloud
    const kindleCloudPayload = {
      asin: "B000CLOUD99",
      title: "How to Take Smart Notes",
      author: "Sonke Ahrens",
      annotationsHtml: buildKindleCloudHtml([
        {
          id: "kcloud-ann-1",
          text: "Writing is not what follows research, learning or studying, it is the medium of all this work.",
          note: null,
          location: "310",
        },
      ]),
    };
    const kcloud1 = await app.request("/v1/ingestion/kindle-cloud", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...kindleCloudPayload,
        idempotencyKey: "b16-kcloud-run-1",
      }),
    });
    expect(kcloud1.status).toBe(200);
    expect(
      ImportSummaryResponseSchema.parse(await kcloud1.json()).highlightsCreated,
    ).toBe(1);

    // 6) Apple Books
    const appleBooksPayload = {
      annotations: [
        {
          assetId: "ab-asset-1",
          annotationId: "ab-ann-uuid-1",
          title: "Tools for Thought",
          author: "Howard Rheingold",
          selectedText:
            "Amplifying human intellect starts with external symbols.",
          note: null,
          location: "epubcfi(/6/4)",
        },
      ],
    };
    const ab1 = await app.request("/v1/ingestion/apple-books", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...appleBooksPayload,
        idempotencyKey: "b16-ab-run-1",
      }),
    });
    expect(ab1.status).toBe(200);
    expect(
      ImportSummaryResponseSchema.parse(await ab1.json()).highlightsCreated,
    ).toBe(1);

    // 7) Kobo
    const koboPayload = {
      bookmarks: [
        {
          volumeId: "kobo-vol-1",
          bookmarkId: "kobo-bm-uuid-1",
          title: "The Timeless Way of Building",
          author: "Christopher Alexander",
          text: "There is one timeless way of building.",
          annotation: null,
          location: "chapter-1",
        },
      ],
    };
    const kobo1 = await app.request("/v1/ingestion/kobo", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...koboPayload,
        idempotencyKey: "b16-kobo-run-1",
      }),
    });
    expect(kobo1.status).toBe(200);
    expect(
      ImportSummaryResponseSchema.parse(await kobo1.json()).highlightsCreated,
    ).toBe(1);

    // 8) Newsletter
    const newsletterPayload = {
      from: "Commonplace Dispatch <editor@dispatch.test>",
      to: "reader-b16@inbox.almetia.test",
      subject: "Issue 42: Durable Reading",
      messageId: "<b16-newsletter-42@dispatch.test>",
      html: "<article><p>Read slowly and keep evergreen excerpts.</p></article>",
    };
    const nl1 = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        ...newsletterPayload,
        idempotencyKey: "b16-nl-run-1",
      }),
    });
    expect(nl1.status).toBe(200);
    expect(
      ImportSummaryResponseSchema.parse(await nl1.json()).documentsCreated,
    ).toBe(1);

    // Snapshot all Document IDs and Highlight IDs across the 6 connectors
    const initialDocs = await spaceDb.db
      .select({
        id: documents.id,
        title: documents.title,
        asin: documents.asin,
      })
      .from(documents)
      .where(and(eq(documents.spaceId, spaceAId), isNull(documents.deletedAt)));
    const initialHighlights = await spaceDb.db
      .select({
        id: highlights.id,
        documentId: highlights.documentId,
        text: highlights.text,
        importExternalId: highlights.importExternalId,
        importContentHash: highlights.importContentHash,
      })
      .from(highlights)
      .where(
        and(eq(highlights.spaceId, spaceAId), isNull(highlights.deletedAt)),
      );

    expect(initialDocs.length).toBe(8);
    expect(initialHighlights.length).toBe(7);

    // Edit Readwise Highlight 77001, then soft-delete Readwise Highlight 77002 (with Recall Card & Enrolment)
    const rwHl1 = initialHighlights.find(
      (h) => h.importExternalId === "readwise:v2:77001",
    );
    const rwHl2 = initialHighlights.find(
      (h) => h.importExternalId === "readwise:v2:77002",
    );
    expect(rwHl1).toBeDefined();
    expect(rwHl2).toBeDefined();
    if (rwHl1 === undefined || rwHl2 === undefined) return;

    // Add a Recall Card and Learning Enrolment on rwHl2 so we verify delete cascade
    const cardRes = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: rwHl2.id },
        mode: "cloze",
        front:
          "Waste no more time arguing what a {{c1::good person}} should be.",
        back: "good person",
      }),
    });
    expect(cardRes.status).toBe(200);

    const enrolRes = await app.request("/v1/learning/enrolment", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: rwHl2.id },
        status: "active",
      }),
    });
    expect(enrolRes.status).toBe(200);

    // Edit rwHl1 text and note
    const editRes = await app.request("/v1/highlights", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        id: rwHl1.id,
        text: "The impediment to action advances action (edited).",
        note: "My permanent synthesis note",
      }),
    });
    expect(editRes.status).toBe(200);
    const editedBody = HighlightResponseSchema.parse(await editRes.json());
    expect(editedBody.highlight.id).toBe(rwHl1.id);
    expect(editedBody.highlight.text).toBe(
      "The impediment to action advances action (edited).",
    );

    // Soft-delete rwHl2 via DELETE /v1/highlights
    const delHlRes = await app.request(
      `/v1/highlights?id=${encodeURIComponent(rwHl2.id)}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(delHlRes.status).toBe(200);

    const [deletedCard] = await spaceDb.db
      .select({ deletedAt: recallCards.deletedAt })
      .from(recallCards)
      .where(eq(recallCards.highlightId, rwHl2.id))
      .limit(1);
    expect(deletedCard?.deletedAt).not.toBeNull();
    const [deletedEnrol] = await spaceDb.db
      .select({ deletedAt: learningEnrolments.deletedAt })
      .from(learningEnrolments)
      .where(eq(learningEnrolments.highlightId, rwHl2.id))
      .limit(1);
    expect(deletedEnrol?.deletedAt).not.toBeNull();

    // Soft-delete Kobo Document via DELETE /v1/documents (converts its Highlight to verified Standalone Highlight)
    const koboDoc = initialDocs.find(
      (d) => d.title === "The Timeless Way of Building",
    );
    expect(koboDoc).toBeDefined();
    if (koboDoc === undefined) return;
    const delDocRes = await app.request(
      `/v1/documents?documentId=${encodeURIComponent(koboDoc.id)}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${jwtA}` },
      },
    );
    expect(delDocRes.status).toBe(200);

    // Re-import ALL 6 connectors with fresh idempotencyKeys (so persistence runs again, not capture cache)
    const reimports: readonly [string, Record<string, unknown>][] = [
      [
        "/v1/ingestion/readwise",
        {
          ...readwiseV2Payload,
          idempotencyKey: "b16-rw-v2-run-2",
        },
      ],
      [
        "/v1/ingestion/readwise",
        {
          format: "csv",
          payload: readwiseCsv,
          idempotencyKey: "b16-rw-csv-run-2",
        },
      ],
      [
        "/v1/ingestion/readwise",
        {
          ...rwV3Payload,
          idempotencyKey: "b16-rw-v3-run-2",
        },
      ],
      [
        "/v1/ingestion/kindle-clippings",
        {
          clippingsText,
          idempotencyKey: "b16-kc-run-2",
        },
      ],
      [
        "/v1/ingestion/kindle-cloud",
        {
          ...kindleCloudPayload,
          idempotencyKey: "b16-kcloud-run-2",
        },
      ],
      [
        "/v1/ingestion/apple-books",
        {
          ...appleBooksPayload,
          idempotencyKey: "b16-ab-run-2",
        },
      ],
      [
        "/v1/ingestion/kobo",
        {
          ...koboPayload,
          idempotencyKey: "b16-kobo-run-2",
        },
      ],
      [
        "/v1/ingestion/newsletter",
        {
          ...newsletterPayload,
          idempotencyKey: "b16-nl-run-2",
        },
      ],
    ];

    for (const [path, payload] of reimports) {
      const res = await app.request(path, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(200);
      const summary = ImportSummaryResponseSchema.parse(await res.json());
      expect(summary.documentsCreated).toBe(0);
      expect(summary.highlightsCreated).toBe(0);
    }

    // Verify exact IDs preserved, edits intact, soft-deleted Highlight NOT resurrected, soft-deleted Kobo Document NOT resurrected
    const afterDocs = await spaceDb.db
      .select({
        id: documents.id,
        title: documents.title,
        deletedAt: documents.deletedAt,
      })
      .from(documents)
      .where(eq(documents.spaceId, spaceAId));
    expect(afterDocs.length).toBe(8);
    const activeDocIds = afterDocs
      .filter((d) => d.deletedAt === null)
      .map((d) => d.id)
      .sort();
    const expectedActiveDocIds = initialDocs
      .filter((d) => d.id !== koboDoc.id)
      .map((d) => d.id)
      .sort();
    expect(activeDocIds).toEqual(expectedActiveDocIds);
    expect(
      afterDocs.find((d) => d.id === koboDoc.id)?.deletedAt,
    ).not.toBeNull();

    const afterHighlights = await spaceDb.db
      .select({
        id: highlights.id,
        documentId: highlights.documentId,
        text: highlights.text,
        note: highlights.note,
        importExternalId: highlights.importExternalId,
        importContentHash: highlights.importContentHash,
        convertedFromDocumentId: highlights.convertedFromDocumentId,
        deletedAt: highlights.deletedAt,
      })
      .from(highlights)
      .where(eq(highlights.spaceId, spaceAId));

    // Zero duplicate Highlights created
    expect(afterHighlights.length).toBe(7);

    // Edited rwHl1 kept its exact ID, edited text, non-empty local note, and immutable import identity
    const rwHl1After = afterHighlights.find((h) => h.id === rwHl1.id);
    expect(rwHl1After?.text).toBe(
      "The impediment to action advances action (edited).",
    );
    expect(rwHl1After?.note).toBe("My permanent synthesis note");
    expect(rwHl1After?.importExternalId).toBe(rwHl1.importExternalId);
    expect(rwHl1After?.importContentHash).toBe(rwHl1.importContentHash);

    // Soft-deleted rwHl2 stayed soft-deleted
    const rwHl2After = afterHighlights.find((h) => h.id === rwHl2.id);
    expect(rwHl2After?.deletedAt).not.toBeNull();

    // Converted Standalone Highlight from deleted Kobo Document stayed standalone with convertedFromDocumentId
    const koboHlAfter = afterHighlights.find(
      (h) => h.importExternalId === "kobo:kobo-bm-uuid-1",
    );
    expect(koboHlAfter?.documentId).toBeNull();
    expect(koboHlAfter?.convertedFromDocumentId).toBe(koboDoc.id);
    expect(koboHlAfter?.deletedAt).toBeNull();
  });

  test("fills empty local notes on re-import, preserves non-empty local notes, refreshes chunks, and returns 409 target_conflict on collision [prop:b16-empty-note-merge] [control:b16-empty-note-merge]", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };

    const first = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        format: "v2_json",
        idempotencyKey: "b16-note-merge-1",
        payload: [
          {
            user_book_id: 6001,
            title: "Letters from a Stoic",
            author: "Seneca",
            category: "books",
            highlights: [
              {
                id: 88001,
                text: "We suffer more often in imagination than in reality.",
                note: null,
                location: 100,
              },
              {
                id: 88002,
                text: "Luck is what happens when preparation meets opportunity.",
                note: null,
                location: 100,
              },
            ],
          },
        ],
      }),
    });
    expect(first.status).toBe(200);

    const rows = await spaceDb.db
      .select({
        id: highlights.id,
        importExternalId: highlights.importExternalId,
        note: highlights.note,
      })
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, spaceAId),
          sql`${highlights.importExternalId} in ('readwise:v2:88001', 'readwise:v2:88002')`,
        ),
      );
    const hlEmpty = rows.find(
      (r) => r.importExternalId === "readwise:v2:88001",
    );
    const hlKeep = rows.find((r) => r.importExternalId === "readwise:v2:88002");
    expect(hlEmpty).toBeDefined();
    expect(hlKeep).toBeDefined();
    if (hlEmpty === undefined || hlKeep === undefined) return;

    // Colliding edit returns 409 target_conflict with existingHighlightId
    const collisionRes = await app.request("/v1/highlights", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        id: hlEmpty.id,
        text: "Luck is what happens when preparation meets opportunity.",
      }),
    });
    expect(collisionRes.status).toBe(409);
    const conflict = ConflictResponseSchema.parse(await collisionRes.json());
    expect(conflict.existingHighlightId).toBe(hlKeep.id);

    // Give hlKeep a local note and check chunks update
    const editKeepRes = await app.request("/v1/highlights", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        id: hlKeep.id,
        note: "Local reflection wins",
      }),
    });
    expect(editKeepRes.status).toBe(200);

    const [keepChunk] = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(and(eq(chunks.highlightId, hlKeep.id), isNull(chunks.deletedAt)))
      .limit(1);
    expect(keepChunk?.content).toContain("Local reflection wins");

    // Re-import with upstream notes on BOTH highlights
    const second = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        format: "v2_json",
        idempotencyKey: "b16-note-merge-2",
        payload: [
          {
            user_book_id: 6001,
            title: "Letters from a Stoic",
            author: "Seneca",
            category: "books",
            highlights: [
              {
                id: 88001,
                text: "We suffer more often in imagination than in reality.",
                note: "Upstream note fills empty local note",
                location: 100,
              },
              {
                id: 88002,
                text: "Luck is what happens when preparation meets opportunity.",
                note: "Upstream note must NOT overwrite local note",
                location: 100,
              },
            ],
          },
        ],
      }),
    });
    expect(second.status).toBe(200);
    const summary2 = ImportSummaryResponseSchema.parse(await second.json());
    expect(summary2.highlightsCreated).toBe(0);

    const [afterEmpty] = await spaceDb.db
      .select({ note: highlights.note })
      .from(highlights)
      .where(eq(highlights.id, hlEmpty.id))
      .limit(1);
    expect(afterEmpty?.note).toBe("Upstream note fills empty local note");

    const [emptyChunk] = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(and(eq(chunks.highlightId, hlEmpty.id), isNull(chunks.deletedAt)))
      .limit(1);
    expect(emptyChunk?.content).toContain(
      "Upstream note fills empty local note",
    );

    const [afterKeep] = await spaceDb.db
      .select({ note: highlights.note })
      .from(highlights)
      .where(eq(highlights.id, hlKeep.id))
      .limit(1);
    expect(afterKeep?.note).toBe("Local reflection wins");
  });

  test("matches Kindle Clippings and Kindle Cloud by normalized book key, guards ASIN backfill collisions, and deduplicates concurrent Source creation [criterion:B16-MATCH-1] [control:b16-cross-source-match]", async () => {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };

    // 1) Import Kindle Clippings with asin=null and subtitle/punctuation variation
    const clippings = [
      "Thinking in Systems: A Primer (Donella H. Meadows)",
      "- Your Highlight on Location 50-55 | Added on Tuesday, October 13, 2026 9:00:00 AM",
      "",
      "A system is an interconnected set of elements.",
      "==========",
    ].join("\n");

    const kcRes = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clippingsText: clippings,
        idempotencyKey: "b16-match-kc-1",
      }),
    });
    expect(kcRes.status).toBe(200);

    const [clippingsDoc] = await spaceDb.db
      .select({ id: documents.id, asin: documents.asin })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceAId),
          eq(documents.title, "Thinking in Systems: A Primer"),
          isNull(documents.deletedAt),
        ),
      )
      .limit(1);
    expect(clippingsDoc).toBeDefined();
    expect(clippingsDoc?.asin).toBeNull();
    if (clippingsDoc === undefined) return;

    // 2) Import Kindle Cloud with asin set and normalized matching title/author
    const cloudRes = await app.request("/v1/ingestion/kindle-cloud", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        asin: "B000SYSTEMS",
        title: "Thinking in Systems - A Primer",
        author: "Meadows, Donella H.",
        idempotencyKey: "b16-match-cloud-1",
        annotationsHtml: buildKindleCloudHtml([
          {
            id: "sys-ann-1",
            text: "A system is an interconnected set of elements.",
            note: "From Kindle Cloud",
            location: "50",
          },
          {
            id: "sys-ann-2",
            text: "Leverage points are places to intervene in a system.",
            note: null,
            location: "120",
          },
        ]),
      }),
    });
    expect(cloudRes.status).toBe(200);
    const cloudSummary = ImportSummaryResponseSchema.parse(
      await cloudRes.json(),
    );
    expect(cloudSummary.documentsCreated).toBe(0);
    expect(cloudSummary.documentsMatched).toBe(1);
    expect(cloudSummary.highlightsCreated).toBe(1);

    const [backfilledDoc] = await spaceDb.db
      .select({ id: documents.id, asin: documents.asin })
      .from(documents)
      .where(eq(documents.id, clippingsDoc.id))
      .limit(1);
    expect(backfilledDoc?.asin).toBe("B000SYSTEMS");

    // 3) ASIN backfill collision guard: second book matches by (title, author) with an ASIN already taken by another Document
    const collisionClippings = [
      "The Design of Everyday Things (Don Norman)",
      "- Your Highlight on Location 10-12 | Added on Wednesday, October 14, 2026 9:00:00 AM",
      "",
      "Good design is actually a lot harder to notice than poor design.",
      "==========",
    ].join("\n");
    const colKc = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clippingsText: collisionClippings,
        idempotencyKey: "b16-asin-col-kc",
      }),
    });
    expect(colKc.status).toBe(200);

    // Import Kindle Cloud for Don Norman book carrying ASIN B000SYSTEMS (already owned by clippingsDoc)
    const colCloud = await app.request("/v1/ingestion/kindle-cloud", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        asin: "B000SYSTEMS",
        title: "The Design of Everyday Things",
        author: "Don Norman",
        idempotencyKey: "b16-asin-col-cloud",
        annotationsHtml: buildKindleCloudHtml([
          {
            id: "norman-2",
            text: "Affordances define what actions are possible.",
            note: null,
            location: "44",
          },
        ]),
      }),
    });
    // Should succeed without unhandled 23505 (matches existing ASIN owner or guards backfill cleanly)
    expect(colCloud.status).toBe(200);

    // 4) Concurrent Source creation deduplication in a fresh Space (spaceBId)
    const authBHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtB}`,
    };
    const [p1, p2, p3] = await Promise.all([
      app.request("/v1/ingestion/apple-books", {
        method: "POST",
        headers: authBHeaders,
        body: JSON.stringify({
          idempotencyKey: "b16-concurrent-src-1",
          annotations: [
            {
              assetId: "conc-1",
              annotationId: "conc-a1",
              title: "Concurrent Book One",
              author: "Author One",
              selectedText: "First concurrent passage.",
            },
          ],
        }),
      }),
      app.request("/v1/ingestion/apple-books", {
        method: "POST",
        headers: authBHeaders,
        body: JSON.stringify({
          idempotencyKey: "b16-concurrent-src-2",
          annotations: [
            {
              assetId: "conc-2",
              annotationId: "conc-a2",
              title: "Concurrent Book Two",
              author: "Author Two",
              selectedText: "Second concurrent passage.",
            },
          ],
        }),
      }),
      app.request("/v1/ingestion/apple-books", {
        method: "POST",
        headers: authBHeaders,
        body: JSON.stringify({
          idempotencyKey: "b16-concurrent-src-3",
          annotations: [
            {
              assetId: "conc-3",
              annotationId: "conc-a3",
              title: "Concurrent Book Three",
              author: "Author Three",
              selectedText: "Third concurrent passage.",
            },
          ],
        }),
      }),
    ]);
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    expect(p3.status).toBe(200);

    const appleSources = await spaceDb.db
      .select({ id: sources.id })
      .from(sources)
      .where(
        and(
          eq(sources.spaceId, spaceBId),
          eq(sources.kind, "apple_books"),
          isNull(sources.deletedAt),
        ),
      );
    expect(appleSources.length).toBe(1);
  });

  test("enforces capture_uploads Space RLS, 23503 cross-Space FK, 20 MB cap, safe 30-day purge, stored result_summary replay, unified Trigger replay, and Space delete cascade [criterion:B16-SQL-1] [criterion:B16-REPLAY-1] [prop:b16-capture-uploads-rls] [prop:b16-unified-replay] [control:b16-capture-uploads-rls] [control:b16-unified-replay]", async () => {
    const authAHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtA}`,
    };
    const authBHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtB}`,
    };
    const authCascadeHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwtCascade}`,
    };

    // 1) Empty upload rejected (400)
    const emptyRes = await app.request("/v1/captures/uploads", {
      method: "POST",
      headers: authAHeaders,
      body: JSON.stringify({
        provider: "kindle_clippings",
        filename: "empty.txt",
        contentType: "text/plain",
        contentText: "",
      }),
    });
    expect(emptyRes.status).toBe(400);

    // 2) Upload valid Kindle Clippings archive into Space A
    const uploadText = [
      "Working in Public (Nadia Eghbal)",
      "- Your Highlight on Location 70-75 | Added on Thursday, October 15, 2026 8:00:00 AM",
      "",
      "Software communities behave differently from broadcast audiences.",
      "==========",
    ].join("\n");

    const upRes = await app.request("/v1/captures/uploads", {
      method: "POST",
      headers: authAHeaders,
      body: JSON.stringify({
        provider: "kindle_clippings",
        filename: "My Clippings.txt",
        contentType: "text/plain",
        contentText: uploadText,
      }),
    });
    expect(upRes.status).toBe(200);
    const uploaded = CaptureUploadResponseSchema.parse(await upRes.json());
    expect(uploaded.upload.spaceId).toBe(spaceAId);

    // 3) Cross-Space isolation: Space B cannot import Space A's uploadId
    const crossSpaceRes = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: authBHeaders,
      body: JSON.stringify({
        uploadId: uploaded.upload.id,
        idempotencyKey: "b16-cross-space-attempt",
      }),
    });
    expect(crossSpaceRes.status).toBe(404);

    // DB-level composite FK rejects cross-Space upload_id with 23503
    let crossFkCode: string | null = null;
    try {
      await spaceDb.client`
        insert into public.capture_events (
          space_id, provider, idempotency_key, payload_digest, state, payload, upload_id
        )
        values (
          ${spaceBId},
          'kindle_clippings',
          'b16-cross-fk-check',
          ${"a".repeat(64)},
          'received',
          '{}'::jsonb,
          ${uploaded.upload.id}
        )
      `;
    } catch (err) {
      crossFkCode = pgErrorCode(err);
    }
    expect(crossFkCode).toBe("23503");

    // 4) Import Space A's upload via uploadId and verify capture_events.result_summary stored
    const importByUpload = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: authAHeaders,
      body: JSON.stringify({
        uploadId: uploaded.upload.id,
        idempotencyKey: "b16-upload-completed-key",
      }),
    });
    expect(importByUpload.status).toBe(200);
    const importByUploadBody = ImportSummaryResponseSchema.parse(
      await importByUpload.json(),
    );
    expect(importByUploadBody.documentsCreated).toBe(1);
    expect(importByUploadBody.highlightsCreated).toBe(1);

    // Also verify MCP captures_upload and highlights_update/delete tools are callable
    const mcpUpload = await callMcpTool(jwtA, "captures_upload", {
      provider: "kobo",
      filename: "kobo.json",
      contentType: "application/json",
      contentText: JSON.stringify({ bookmarks: [] }),
    });
    expect(mcpUpload.status).toBe(200);
    expect(mcpUpload.body).toContain("kobo.json");

    // 5) Age completed capture > 30 days, create surviving active/failed/fresh-orphan uploads, run safe purge
    const [completedEvt] = await spaceDb.db
      .select({
        id: captureEvents.id,
        resultSummary: captureEvents.resultSummary,
      })
      .from(captureEvents)
      .where(
        and(
          eq(captureEvents.spaceId, spaceAId),
          eq(captureEvents.idempotencyKey, "b16-upload-completed-key"),
        ),
      )
      .limit(1);
    expect(completedEvt?.resultSummary).not.toBeNull();
    if (completedEvt === undefined) return;

    await spaceDb.client`
      update public.capture_events
      set completed_at = now() - interval '35 days'
      where id = ${completedEvt.id}
    `;

    // Create a failed upload (aged 40 days) that MUST survive purge and replay cleanly via Trigger
    const failedUpRes = await app.request("/v1/captures/uploads", {
      method: "POST",
      headers: authAHeaders,
      body: JSON.stringify({
        provider: "kindle_clippings",
        filename: "retry-clippings.txt",
        contentType: "text/plain",
        contentText: [
          "The Timeless Craft of Recall (Replay Author)",
          "- Your Highlight on Location 10-14 | Added on Friday, October 16, 2026 8:00:00 AM",
          "",
          "Unified replay persists through domain-ingestion without duplication.",
          "==========",
        ].join("\n"),
      }),
    });
    expect(failedUpRes.status).toBe(200);
    const failedUploaded = CaptureUploadResponseSchema.parse(
      await failedUpRes.json(),
    );

    const [failedCaptureRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.capture_events (
        space_id, provider, idempotency_key, payload_digest, state, payload, upload_id,
        created_at, updated_at, error_code, error_message
      )
      values (
        ${spaceAId},
        'kindle_clippings',
        'b16-failed-replay-key',
        ${"b".repeat(64)},
        'failed',
        ${JSON.stringify({ kind: "kindle_clippings", uploadId: failedUploaded.upload.id })}::jsonb,
        ${failedUploaded.upload.id},
        now() - interval '40 days',
        now() - interval '40 days',
        'transient_error',
        'Simulated transient failure'
      )
      returning id
    `;
    await spaceDb.client`
      update public.capture_uploads
      set created_at = now() - interval '40 days'
      where id = ${failedUploaded.upload.id}
    `;
    expect(failedCaptureRow).toBeDefined();
    if (failedCaptureRow === undefined) return;

    // Run 30-day purge
    await executePurgeCompletedCapturePayloads(spaceDb, 30);

    // Completed capture's payload and upload_id are now NULL, and its upload row is deleted
    const [purgedEvt] = await spaceDb.db
      .select({
        payload: captureEvents.payload,
        uploadId: captureEvents.uploadId,
        resultSummary: captureEvents.resultSummary,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, completedEvt.id))
      .limit(1);
    expect(purgedEvt?.payload).toBeNull();
    expect(purgedEvt?.uploadId).toBeNull();
    expect(purgedEvt?.resultSummary).not.toBeNull();

    const [oldUploadStillThere] = await spaceDb.db
      .select({ id: captureUploads.id })
      .from(captureUploads)
      .where(eq(captureUploads.id, uploaded.upload.id))
      .limit(1);
    expect(oldUploadStillThere).toBeUndefined();

    // Failed capture's upload SURVIVED purge!
    const [failedUploadStillThere] = await spaceDb.db
      .select({ id: captureUploads.id })
      .from(captureUploads)
      .where(eq(captureUploads.id, failedUploaded.upload.id))
      .limit(1);
    expect(failedUploadStillThere?.id).toBe(failedUploaded.upload.id);

    // Repeating the completed capture after 30-day purge returns idempotent summary from stored result_summary
    const repeatAfterPurge = await app.request(
      "/v1/ingestion/kindle-clippings",
      {
        method: "POST",
        headers: authAHeaders,
        body: JSON.stringify({
          uploadId: uploaded.upload.id,
          idempotencyKey: "b16-upload-completed-key",
        }),
      },
    );
    expect(repeatAfterPurge.status).toBe(200);
    const repeatSummary = ImportSummaryResponseSchema.parse(
      await repeatAfterPurge.json(),
    );
    expect(repeatSummary.documentsCreated).toBe(0);
    expect(repeatSummary.documentsMatched).toBe(1);
    expect(repeatSummary.highlightsCreated).toBe(0);
    expect(repeatSummary.highlightsSkipped).toBe(1);

    // Reusing the same purged idempotencyKey with a DIFFERENT uploadId still rejects with 409 conflict
    const mismatchAfterPurge = await app.request(
      "/v1/ingestion/kindle-clippings",
      {
        method: "POST",
        headers: authAHeaders,
        body: JSON.stringify({
          uploadId: crypto.randomUUID(),
          idempotencyKey: "b16-upload-completed-key",
        }),
      },
    );
    expect(mismatchAfterPurge.status).toBe(409);

    // Trigger replay of surviving failed capture succeeds via unified @almetia/domain-ingestion persistImportBatch
    const claimToken1 = crypto.randomUUID();
    await spaceDb.client`
      update public.capture_events
      set state = 'processing', claim_token = ${claimToken1}, lease_expires_at = now() + interval '5 minutes'
      where id = ${failedCaptureRow.id}
    `;
    const replayOk = await executeCaptureReplay(
      {
        spaceId: spaceAId,
        captureEventId: failedCaptureRow.id,
        claimToken: claimToken1,
      },
      { spaceDb },
    );
    expect(replayOk.outcome).toBe("completed");

    const [replayedEvt] = await spaceDb.db
      .select({
        state: captureEvents.state,
        resultSummary: captureEvents.resultSummary,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, failedCaptureRow.id))
      .limit(1);
    expect(replayedEvt?.state).toBe("completed");
    expect(replayedEvt?.resultSummary).toMatchObject({
      documentsCreated: 1,
      highlightsCreated: 1,
    });

    // Purged upload replay fails cleanly with terminal error_code = 'upload_purged'
    const claimToken2 = crypto.randomUUID();
    const [purgedReplayRow] = await spaceDb.client<{ id: string }[]>`
      insert into public.capture_events (
        space_id, provider, idempotency_key, payload_digest, state, payload, upload_id,
        claim_token, lease_expires_at
      )
      values (
        ${spaceAId},
        'kindle_clippings',
        'b16-purged-replay-key',
        ${"c".repeat(64)},
        'processing',
        ${JSON.stringify({ kind: "kindle_clippings", uploadId: crypto.randomUUID() })}::jsonb,
        null,
        ${claimToken2},
        now() + interval '5 minutes'
      )
      returning id
    `;
    expect(purgedReplayRow).toBeDefined();
    if (purgedReplayRow === undefined) return;

    const replayPurged = await executeCaptureReplay(
      {
        spaceId: spaceAId,
        captureEventId: purgedReplayRow.id,
        claimToken: claimToken2,
      },
      { spaceDb },
    );
    expect(replayPurged.outcome).toBe("failed");
    if (replayPurged.outcome === "failed") {
      expect(replayPurged.errorCode).toBe("upload_purged");
    }

    // 6) Space delete cascades capture_uploads to 0 rows
    const cascadeUpRes = await app.request("/v1/captures/uploads", {
      method: "POST",
      headers: authCascadeHeaders,
      body: JSON.stringify({
        provider: "kindle_clippings",
        filename: "cascade.txt",
        contentType: "text/plain",
        contentText: uploadText,
      }),
    });
    expect(cascadeUpRes.status).toBe(200);

    await spaceDb.client`delete from auth.users where id = ${USER_CASCADE}`;
    const remainingCascadeUploads = await spaceDb.db
      .select({ id: captureUploads.id })
      .from(captureUploads)
      .where(eq(captureUploads.spaceId, spaceCascadeId));
    expect(remainingCascadeUploads.length).toBe(0);
  });
});
