import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parseInboundNewsletter } from "@almetia/connectors";
import {
  bootSpaceDb,
  captureEvents,
  chunks,
  documents,
  documentSnapshots,
  highlights,
  learningEnrolments,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport, type JobTransport } from "@almetia/jobs";
import { and, eq, isNull } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "./app";
import type { FetchLike } from "./auth/jwks";
import {
  deleteHighlightById,
  upgradeHighlightToActiveCard,
} from "./services/brain";
import { persistImportBatch } from "./services/ingestion";
import { createRecallCard } from "./services/learning";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_ING = "a9999999-9999-4999-8999-999999999999";

describe("apps/api ingestion and triage doors [control:ingestion-idempotent]", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let jwt = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 8 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_ING}, 'ingestion-test@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_ING));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for USER_ING");
    spaceId = row.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "ing-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "ing-k1" })
      .setSubject(USER_ING)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_ING}`;
    await spaceDb.close();
  });

  test("imports Readwise v2 export and Kindle Clippings idempotently with 0 duplicate Highlights", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const rwPayload = {
      format: "v2_json",
      payload: [
        {
          user_book_id: 901,
          title: "The Odyssey",
          author: "Homer",
          category: "books",
          asin: "B000INGEST1",
          highlights: [
            {
              text: "Tell me, Muse, of the man of many turns.",
              note: "Metis",
              location: 10,
            },
            {
              text: "Endure, my heart; you have endured worse.",
              note: null,
              location: 500,
            },
          ],
        },
      ],
    };

    const first = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify(rwPayload),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      documentsCreated: 1,
      highlightsCreated: 2,
      highlightsSkipped: 0,
      recallCardsCreated: 0,
    });

    const second = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify(rwPayload),
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      documentsCreated: 0,
      documentsMatched: 1,
      highlightsCreated: 0,
      highlightsSkipped: 2,
      recallCardsCreated: 0,
    });

    const clippingsBody = {
      clippingsText: [
        "Thinking in Systems (Donella Meadows)",
        "- Your Highlight on page 5 | Location 100-104 | Added on Friday, November 1, 2026 9:00:00 AM",
        "",
        "A system is an interconnected set of elements.",
        "==========",
      ].join("\n"),
    };
    const clip1 = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify(clippingsBody),
    });
    expect(clip1.status).toBe(200);
    expect(await clip1.json()).toMatchObject({
      documentsCreated: 1,
      highlightsCreated: 1,
    });

    const clip2 = await app.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify(clippingsBody),
    });
    expect(clip2.status).toBe(200);
    expect(await clip2.json()).toMatchObject({
      documentsCreated: 0,
      highlightsCreated: 0,
      highlightsSkipped: 1,
    });
  });

  test("enforces ADR 0004 triage separation: unread inbox links hold 0 Recall Cards until promoted to evergreen", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const saveResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://almetia.com/triage-test",
        title: "Triage Essay",
      }),
    });
    expect(saveResp.status).toBe(200);
    const { document } = (await saveResp.json()) as {
      document: { id: string; readingStatus: string; brainStatus: string };
    };
    expect(document.readingStatus).toBe("inbox");
    expect(document.brainStatus).toBe("none");

    // Seed a highlight on the inbox document before promotion; 0 recall cards should exist yet.
    await spaceDb.db.insert(highlights).values({
      spaceId,
      documentId: document.id,
      text: "Separate inbox triage from evergreen recall.",
      contentHash: "triage-test-hash-1",
    });

    const cardsBefore = await spaceDb.db
      .select({ id: recallCards.id })
      .from(recallCards)
      .where(
        eq(recallCards.front, "Separate inbox triage from evergreen recall."),
      );
    expect(cardsBefore.length).toBe(0);

    // Promote to evergreen via PATCH /v1/documents/triage
    const triageResp = await app.request("/v1/documents/triage", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: document.id,
        readingStatus: "archived",
        brainStatus: "evergreen",
      }),
    });
    expect(triageResp.status).toBe(200);
    expect(await triageResp.json()).toEqual({
      document: {
        id: document.id,
        readingStatus: "archived",
        brainStatus: "evergreen",
      },
      recallCardsEnrolled: 0,
    });

    // Verify GET /v1/documents/detail returns the Document + Highlights
    const detailResp = await app.request(
      `/v1/documents/detail?documentId=${document.id}`,
      {
        headers: { authorization: `Bearer ${jwt}` },
      },
    );
    expect(detailResp.status).toBe(200);
    const detail = (await detailResp.json()) as {
      document: { brainStatus: string };
      highlights: { text: string }[];
    };
    expect(detail.document.brainStatus).toBe("evergreen");
    expect(detail.highlights[0]?.text).toBe(
      "Separate inbox triage from evergreen recall.",
    );
  });

  test("sanitizes newsletter and Readwise Reader Snapshots to remove scripts, iframes, event attributes, and javascript links", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const nlResp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        from: "Security Weekly <sec@example.com>",
        to: "abc1234567@inbox.almetia.com",
        subject: "Sanitised Newsletter Issue",
        html: '<p>Safe newsletter prose.</p><script>evil()</script><img src="https://cdn.example.com/p.png" onerror="alert(1)" /><iframe src="https://evil.example"></iframe><a href="javascript:alert(2)">Click</a>',
      }),
    });
    expect(nlResp.status).toBe(200);

    const rwResp = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        format: "reader_v3",
        payload: {
          results: [
            {
              id: "rw-dirty-1",
              title: "Dirty Reader Article",
              url: "https://reader.example/dirty",
              category: "article",
              location: "new",
              html_content:
                '<article><p onclick="bad()">Clean body</p><script>steal()</script><iframe src="https://evil.example/x"></iframe><img src="https://cdn.example.com/a.png" onerror="xss()" /><a href="javascript:void(0)">Trap</a></article>',
            },
          ],
        },
      }),
    });
    expect(rwResp.status).toBe(200);

    const storedDocs = await spaceDb.db
      .select({ id: documents.id, title: documents.title })
      .from(documents)
      .where(and(eq(documents.spaceId, spaceId)));

    const nlDoc = storedDocs.find(
      (d) => d.title === "Sanitised Newsletter Issue",
    );
    const rwDoc = storedDocs.find((d) => d.title === "Dirty Reader Article");
    expect(nlDoc).toBeDefined();
    expect(rwDoc).toBeDefined();

    for (const docId of [nlDoc?.id, rwDoc?.id]) {
      if (docId === undefined) continue;
      const snaps = await spaceDb.db
        .select({
          markdownContent: documentSnapshots.markdownContent,
          sanitizedHtml: documentSnapshots.sanitizedHtml,
        })
        .from(documentSnapshots)
        .where(
          and(
            eq(documentSnapshots.spaceId, spaceId),
            eq(documentSnapshots.documentId, docId),
          ),
        );
      expect(snaps.length).toBe(1);
      const snap = snaps[0];
      expect(snap?.sanitizedHtml).not.toBeNull();
      const combined = `${snap?.markdownContent ?? ""}\n${snap?.sanitizedHtml ?? ""}`;
      expect(combined).not.toContain("<script");
      expect(combined).not.toContain("<iframe");
      expect(combined).not.toContain("onerror");
      expect(combined).not.toContain("onclick");
      expect(combined).not.toContain("javascript:");
    }
  });

  test("canonicalizes saved URLs and matches an older row holding a raw utm_source URL [control:canonical-url]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const seeded = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Legacy Raw Row",
        canonicalUrl:
          "https://Legacy.Example.COM/essays/canon/?utm_source=newsletter&b=2&a=1#top",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    const legacyId = seeded[0]?.id;
    expect(legacyId).toBeDefined();

    const SaveUrlRespSchema = z.object({
      document: z.object({
        id: z.string(),
        canonicalUrl: z.string().nullable(),
      }),
      deduplicated: z.boolean(),
    });

    const canonicalSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://legacy.example.com/essays/canon?a=1&b=2",
      }),
    });
    expect(canonicalSave.status).toBe(200);
    const canonicalBody = SaveUrlRespSchema.parse(await canonicalSave.json());
    expect(canonicalBody.document.id).toBe(legacyId ?? "");
    expect(canonicalBody.deduplicated).toBe(true);

    const form1 = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://Almetia.Example/posts/single/?utm_medium=email&z=9&a=1#frag",
        title: "Single Document",
      }),
    });
    expect(form1.status).toBe(200);
    const body1 = SaveUrlRespSchema.parse(await form1.json());
    expect(body1.document.canonicalUrl).toBe(
      "https://almetia.example/posts/single?a=1&z=9",
    );
    expect(body1.deduplicated).toBe(false);

    const form2 = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://almetia.example/posts/single?a=1&z=9&fbclid=abc123",
      }),
    });
    expect(form2.status).toBe(200);
    const body2 = SaveUrlRespSchema.parse(await form2.json());
    expect(body2.document.id).toBe(body1.document.id);
    expect(body2.deduplicated).toBe(true);
  });

  test("deduplicates legacy raw URLs with Unicode paths and encoded equivalents without creating duplicate Documents", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const SaveUrlRespSchema = z.object({
      document: z.object({
        id: z.string(),
        canonicalUrl: z.string().nullable(),
      }),
      deduplicated: z.boolean(),
    });

    const [legacyUnicode] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Legacy Unicode Path Row",
        canonicalUrl: "https://example.com/café?utm_source=rss",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    const legacyUnicodeId = legacyUnicode?.id;
    expect(legacyUnicodeId).toBeDefined();

    const saveCanonical = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://example.com/caf%C3%A9",
      }),
    });
    expect(saveCanonical.status).toBe(200);
    const canonicalBody = SaveUrlRespSchema.parse(await saveCanonical.json());
    expect(canonicalBody.document.id).toBe(legacyUnicodeId ?? "");
    expect(canonicalBody.deduplicated).toBe(true);

    const saveRawAgain = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://example.com/café?utm_source=rss",
      }),
    });
    expect(saveRawAgain.status).toBe(200);
    const rawAgainBody = SaveUrlRespSchema.parse(await saveRawAgain.json());
    expect(rawAgainBody.document.id).toBe(legacyUnicodeId ?? "");
    expect(rawAgainBody.deduplicated).toBe(true);

    const [legacyIdn] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Legacy IDN Host Row",
        canonicalUrl: "https://bücher.example/café?utm_source=rss",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    const legacyIdnId = legacyIdn?.id;
    expect(legacyIdnId).toBeDefined();

    const saveIdnCanonical = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://xn--bcher-kva.example/caf%C3%A9",
      }),
    });
    expect(saveIdnCanonical.status).toBe(200);
    const idnBody = SaveUrlRespSchema.parse(await saveIdnCanonical.json());
    expect(idnBody.document.id).toBe(legacyIdnId ?? "");
    expect(idnBody.deduplicated).toBe(true);

    const saveDifferentPath = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://example.com/tea",
      }),
    });
    expect(saveDifferentPath.status).toBe(200);
    const diffBody = SaveUrlRespSchema.parse(await saveDifferentPath.json());
    expect(diffBody.document.id).not.toBe(legacyUnicodeId ?? "");
    expect(diffBody.deduplicated).toBe(false);

    const cafeRows = await spaceDb.db
      .select({ id: documents.id, canonicalUrl: documents.canonicalUrl })
      .from(documents)
      .where(and(eq(documents.spaceId, spaceId)));
    const matchingCafeRows = cafeRows.filter(
      (r) =>
        r.canonicalUrl === "https://example.com/café?utm_source=rss" ||
        r.canonicalUrl === "https://example.com/caf%C3%A9",
    );
    expect(matchingCafeRows.length).toBe(1);
  });

  test("documents.retryCache resets a failed Document to pending with a fresh idempotency key and refuses blocked_target", async () => {
    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: transport,
    });

    const saveResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://retry.example/transient-failure",
        title: "Transient Failure",
      }),
    });
    expect(saveResp.status).toBe(200);
    const saved = z
      .object({ document: z.object({ id: z.string() }) })
      .parse(await saveResp.json());
    expect(transport.runs.length).toBe(1);
    const firstKey = transport.runs[0]?.idempotencyKey;
    expect(firstKey).toBeDefined();

    await spaceDb.db
      .update(documents)
      .set({
        fetchStatus: "failed",
        fetchError: "http_error: HTTP 503",
        fetchAttempts: 1,
      })
      .where(eq(documents.id, saved.document.id));

    const retryResp = await app.request("/v1/documents/retry-cache", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ documentId: saved.document.id }),
    });
    expect(retryResp.status).toBe(200);
    const retried = z
      .object({
        document: z.object({
          id: z.string(),
          fetchStatus: z.string(),
          fetchError: z.string().nullable(),
        }),
        jobQueued: z.boolean(),
        idempotencyKey: z.string().nullable(),
      })
      .parse(await retryResp.json());
    expect(retried.document.fetchStatus).toBe("pending");
    expect(retried.document.fetchError).toBeNull();
    expect(retried.jobQueued).toBe(true);
    expect(transport.runs.length).toBe(2);
    expect(transport.runs[1]?.idempotencyKey).not.toBe(firstKey);
    expect(retried.idempotencyKey).toBe(
      transport.runs[1]?.idempotencyKey ?? null,
    );

    await spaceDb.db
      .update(documents)
      .set({
        fetchStatus: "failed",
        fetchError: "blocked_target",
        fetchAttempts: 2,
      })
      .where(eq(documents.id, saved.document.id));

    const blockedRetry = await app.request("/v1/documents/retry-cache", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ documentId: saved.document.id }),
    });
    expect(blockedRetry.status).toBe(400);
    expect(transport.runs.length).toBe(2);
  });

  test("documents.retryCache atomically transitions failed to pending once across overlapping retry requests", async () => {
    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: transport,
    });

    const [failedDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Concurrent Retry Target",
        canonicalUrl: "https://retry.example/concurrent-race",
        fetchStatus: "failed",
        fetchError: "http_error: HTTP 503",
        fetchAttempts: 1,
      })
      .returning({ id: documents.id });
    const docId = failedDoc?.id ?? "";
    expect(docId.length).toBeGreaterThan(0);

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        app.request("/v1/documents/retry-cache", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ documentId: docId }),
        }),
      ),
    );

    const statuses = responses.map((resp) => resp.status);
    expect(statuses.filter((code) => code === 200).length).toBe(1);
    expect(statuses.filter((code) => code === 400).length).toBe(5);
    expect(transport.runs.length).toBe(1);

    const [docAfter] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, docId));
    expect(docAfter).toEqual({
      fetchStatus: "pending",
      fetchError: null,
    });
  });

  test("deduplicates saved URLs and Readwise imports under one canonical URL rule regardless of order", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const SaveUrlRespSchema = z.object({
      document: z.object({
        id: z.string(),
        canonicalUrl: z.string().nullable(),
      }),
      deduplicated: z.boolean(),
    });
    const ImportRespSchema = z.object({
      documentsCreated: z.number(),
      documentsMatched: z.number(),
    });

    const saveFirst = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://example.com/readwise-dedup?utm_source=rss",
        title: "Saved Article",
      }),
    });
    expect(saveFirst.status).toBe(200);
    const savedDoc = SaveUrlRespSchema.parse(await saveFirst.json());
    expect(savedDoc.document.canonicalUrl).toBe(
      "https://example.com/readwise-dedup",
    );

    const importAfterSave = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        format: "reader_v3",
        payload: {
          results: [
            {
              id: "rw-dedup-1",
              title: "Saved Article From Readwise",
              url: "https://example.com/readwise-dedup?utm_source=rss",
              category: "article",
              location: "new",
            },
          ],
        },
      }),
    });
    expect(importAfterSave.status).toBe(200);
    expect(ImportRespSchema.parse(await importAfterSave.json())).toEqual({
      documentsCreated: 0,
      documentsMatched: 1,
    });

    const importFirst = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        format: "reader_v3",
        payload: {
          results: [
            {
              id: "rw-import-first-1",
              title: "Imported First Article",
              url: "https://Example.COM/import-first/?utm_campaign=digest&b=2&a=1#frag",
              category: "article",
              location: "new",
            },
          ],
        },
      }),
    });
    expect(importFirst.status).toBe(200);
    expect(ImportRespSchema.parse(await importFirst.json())).toEqual({
      documentsCreated: 1,
      documentsMatched: 0,
    });

    const saveAfterImport = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://example.com/import-first?a=1&b=2&fbclid=xyz",
      }),
    });
    expect(saveAfterImport.status).toBe(200);
    const savedAfter = SaveUrlRespSchema.parse(await saveAfterImport.json());
    expect(savedAfter.deduplicated).toBe(true);
    expect(savedAfter.document.canonicalUrl).toBe(
      "https://example.com/import-first?a=1&b=2",
    );

    const [legacyRow] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId,
        kind: "web",
        title: "Legacy Raw Import Target",
        canonicalUrl: "https://Legacy.Import.Example/café/?utm_source=old",
        readingStatus: "inbox",
        brainStatus: "none",
        fetchStatus: "ready",
      })
      .returning({ id: documents.id });
    expect(legacyRow?.id).toBeDefined();

    const importLegacy = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        format: "reader_v3",
        payload: {
          results: [
            {
              id: "rw-legacy-match-1",
              title: "Readwise Legacy Match",
              url: "https://legacy.import.example/caf%C3%A9?utm_source=readwise",
              category: "article",
              location: "new",
            },
          ],
        },
      }),
    });
    expect(importLegacy.status).toBe(200);
    expect(ImportRespSchema.parse(await importLegacy.json())).toEqual({
      documentsCreated: 0,
      documentsMatched: 1,
    });

    const allDocs = await spaceDb.db
      .select({ id: documents.id, canonicalUrl: documents.canonicalUrl })
      .from(documents)
      .where(eq(documents.spaceId, spaceId));
    expect(
      allDocs.filter(
        (d) =>
          d.canonicalUrl !== null && d.canonicalUrl.includes("readwise-dedup"),
      ).length,
    ).toBe(1);
    expect(
      allDocs.filter(
        (d) =>
          d.canonicalUrl !== null &&
          d.canonicalUrl.toLowerCase().includes("import-first"),
      ).length,
    ).toBe(1);
  });

  test("preserves full text in both sanitized_html and markdown_content for inbound newsletters mentioning raw-text HTML tags", async () => {
    const parsedFromHtml = parseInboundNewsletter({
      from: "Frontend Weekly <fe@example.com>",
      to: "abc1234567@inbox.almetia.com",
      subject: "Why the Script Tag Blocks Parsing",
      html: "<p>This week: why the &lt;script&gt; tag blocks rendering.</p><p>Second paragraph explains defer and module loading.</p>",
      messageId: "<newsletter-script-prose-1@example.com>",
    });

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ING, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, parsedFromHtml.batch),
    );

    const [htmlDoc] = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.title, "Why the Script Tag Blocks Parsing"),
        ),
      );
    expect(htmlDoc?.id).toBeDefined();

    const [htmlSnap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          eq(documentSnapshots.documentId, htmlDoc?.id ?? ""),
        ),
      );
    expect(htmlSnap?.sanitizedHtml).toBe(
      "<p>This week: why the &lt;script&gt; tag blocks rendering.</p>\n<p>Second paragraph explains defer and module loading.</p>",
    );
    expect(htmlSnap?.sanitizedHtml).not.toContain("<script");
    expect(htmlSnap?.markdownContent).toBe(
      "This week: why the \\<script> tag blocks rendering.\n\nSecond paragraph explains defer and module loading.",
    );

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const pairedResp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        from: "Frontend Weekly <fe@example.com>",
        to: "abc1234567@inbox.almetia.com",
        subject: "Paired Script Tag Mention",
        html: "<p>Compare &lt;script&gt; and &lt;/script&gt; tags carefully.</p><p>Second paragraph remains intact.</p>",
        messageId: "<newsletter-script-prose-2@example.com>",
      }),
    });
    expect(pairedResp.status).toBe(200);

    const [pairedDoc] = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.title, "Paired Script Tag Mention"),
        ),
      );
    const [pairedSnap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          eq(documentSnapshots.documentId, pairedDoc?.id ?? ""),
        ),
      );
    expect(pairedSnap?.sanitizedHtml).toBe(
      "<p>Compare &lt;script&gt; and &lt;/script&gt; tags carefully.</p>\n<p>Second paragraph remains intact.</p>",
    );
    expect(pairedSnap?.sanitizedHtml).not.toContain("<script");
    expect(pairedSnap?.markdownContent).toBe(
      "Compare \\<script> and \\</script> tags carefully.\n\nSecond paragraph remains intact.",
    );
  });

  test("preserves literal script tag pairs and bare img mentions in text-only and decoded HTML newsletters across direct service and REST paths", async () => {
    const textOnlyBody =
      'Use <script>example</script>.\n\nMention <img> and <img src="x" onerror="alert(1)"> here.';
    const expectedSanitizedHtml =
      "<p>Use &lt;script&gt;example&lt;/script&gt;.</p>\n<p>Mention &lt;img&gt; and &lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt; here.</p>";
    const expectedMarkdown =
      'Use \\<script>example\\</script>.\n\nMention \\<img> and \\<img src="x" onerror="alert(1)"> here.';

    const parsedTextOnly = parseInboundNewsletter({
      from: "Plain Weekly <plain@example.com>",
      to: "abc1234567@inbox.almetia.com",
      subject: "Direct Text-Only Script Pair",
      text: textOnlyBody,
      messageId: "<newsletter-text-direct-1@example.com>",
    });
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ING, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, parsedTextOnly.batch),
    );

    const parsedHtmlPaired = parseInboundNewsletter({
      from: "HTML Weekly <html@example.com>",
      to: "abc1234567@inbox.almetia.com",
      subject: "Direct HTML Decoded Script Pair",
      html: "<p>Use &lt;script&gt;example&lt;/script&gt; &amp; verify.</p><p>Second paragraph remains intact.</p>",
      messageId: "<newsletter-html-direct-pair-1@example.com>",
    });
    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ING, role: "authenticated" },
      (tx) => persistImportBatch(tx, spaceId, parsedHtmlPaired.batch),
    );

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const restTextResp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        from: "Plain Weekly <plain@example.com>",
        to: "abc1234567@inbox.almetia.com",
        subject: "REST Text-Only Script Pair",
        text: textOnlyBody,
        messageId: "<newsletter-text-rest-1@example.com>",
      }),
    });
    expect(restTextResp.status).toBe(200);

    const restUnclosedHtmlResp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        from: "HTML Weekly <html@example.com>",
        to: "abc1234567@inbox.almetia.com",
        subject: "REST Unclosed HTML Script Tag",
        html: "<p>First paragraph with <script> mention.</p><p>Second paragraph survives.</p>",
        messageId: "<newsletter-html-unclosed-1@example.com>",
      }),
    });
    expect(restUnclosedHtmlResp.status).toBe(200);

    const loadSnapByTitle = async (title: string) => {
      const [doc] = await spaceDb.db
        .select({ id: documents.id })
        .from(documents)
        .where(and(eq(documents.spaceId, spaceId), eq(documents.title, title)));
      expect(doc?.id).toBeDefined();
      const [snap] = await spaceDb.db
        .select({
          markdownContent: documentSnapshots.markdownContent,
          sanitizedHtml: documentSnapshots.sanitizedHtml,
        })
        .from(documentSnapshots)
        .where(
          and(
            eq(documentSnapshots.spaceId, spaceId),
            eq(documentSnapshots.documentId, doc?.id ?? ""),
          ),
        );
      return snap;
    };

    for (const title of [
      "Direct Text-Only Script Pair",
      "REST Text-Only Script Pair",
    ]) {
      const snap = await loadSnapByTitle(title);
      expect(snap?.sanitizedHtml).toBe(expectedSanitizedHtml);
      expect(snap?.sanitizedHtml).not.toContain("<script");
      expect(snap?.sanitizedHtml).not.toContain("<img");
      expect(snap?.markdownContent).toBe(expectedMarkdown);
    }

    const directHtmlSnap = await loadSnapByTitle(
      "Direct HTML Decoded Script Pair",
    );
    expect(directHtmlSnap?.sanitizedHtml).toBe(
      "<p>Use &lt;script&gt;example&lt;/script&gt; &amp; verify.</p>\n<p>Second paragraph remains intact.</p>",
    );
    expect(directHtmlSnap?.sanitizedHtml).not.toContain("&amp;lt;");
    expect(directHtmlSnap?.markdownContent).toBe(
      "Use \\<script>example\\</script> & verify.\n\nSecond paragraph remains intact.",
    );

    const unclosedHtmlSnap = await loadSnapByTitle(
      "REST Unclosed HTML Script Tag",
    );
    expect(unclosedHtmlSnap?.sanitizedHtml).toBe(
      "<p>First paragraph with mention.</p>\n<p>Second paragraph survives.</p>",
    );
    expect(unclosedHtmlSnap?.markdownContent).toBe(
      "First paragraph with mention.\n\nSecond paragraph survives.",
    );

    await withSpaceTransaction(
      spaceDb,
      { userId: USER_ING, role: "authenticated" },
      (tx) =>
        persistImportBatch(
          tx,
          spaceId,
          {
            sourceKind: "newsletter",
            sourceName: "Newsletter: Explicit HTML",
            documents: [
              {
                externalId: "newsletter:explicit-html-override",
                kind: "newsletter",
                title: "Explicit HTML BodyFormat Override",
                author: "HTML Sender",
                canonicalUrl: null,
                asin: null,
                readingStatus: "inbox",
                brainStatus: "none",
                htmlContent: "<p>Kept</p><script>evil()</script>",
                tags: ["newsletter"],
                highlights: [],
              },
            ],
          },
          { bodyFormat: "html" },
        ),
    );
    const explicitHtmlSnap = await loadSnapByTitle(
      "Explicit HTML BodyFormat Override",
    );
    expect(explicitHtmlSnap?.sanitizedHtml).toBe("<p>Kept</p>");
    expect(explicitHtmlSnap?.markdownContent).toBe("<p>Kept</p>");
    expect(explicitHtmlSnap?.markdownContent).not.toContain("<script");
  });

  test("preserves both paragraphs in REST newsletter Snapshots when İ precedes a closed style block and unclosed script tag", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const resp = await app.request("/v1/ingestion/newsletter", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        from: "Global Dispatch <dispatch@example.com>",
        to: "abc1234567@inbox.almetia.com",
        subject: "REST Istanbul Style Script Newsletter",
        html: "<p>İstanbul</p><style>p{color:red}</style><script><p>Second paragraph.</p>",
        messageId: "<newsletter-istanbul-rest-1@example.com>",
      }),
    });
    expect(resp.status).toBe(200);

    const [doc] = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.title, "REST Istanbul Style Script Newsletter"),
        ),
      );
    expect(doc?.id).toBeDefined();

    const [snap] = await spaceDb.db
      .select({
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          eq(documentSnapshots.documentId, doc?.id ?? ""),
        ),
      );
    expect(snap?.sanitizedHtml).toBe(
      "<p>İstanbul</p>\n<p>Second paragraph.</p>",
    );
    expect(snap?.markdownContent).toBe("İstanbul\n\nSecond paragraph.");
  });

  test("documents.saveUrl atomically resets a retryable failed Document to pending with a fresh key and keeps blocked_target failed", async () => {
    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: transport,
    });

    const SaveUrlStateSchema = z.object({
      document: z.object({
        id: z.string(),
        fetchStatus: z.string(),
        fetchError: z.string().nullable(),
      }),
      jobQueued: z.boolean(),
      deduplicated: z.boolean(),
    });

    const url = "https://resave.example/retryable-failure";
    const initialResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url, title: "Retryable Resave" }),
    });
    expect(initialResp.status).toBe(200);
    const initialBody = SaveUrlStateSchema.parse(await initialResp.json());
    expect(initialBody.jobQueued).toBe(true);
    expect(initialBody.deduplicated).toBe(false);
    expect(transport.runs.length).toBe(1);
    const firstKey = transport.runs[0]?.idempotencyKey;
    expect(firstKey).toBeDefined();

    await spaceDb.db
      .update(documents)
      .set({
        fetchStatus: "failed",
        fetchError: "http_error: HTTP 503",
        fetchAttempts: 1,
      })
      .where(eq(documents.id, initialBody.document.id));

    const concurrentResaves = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.request("/v1/documents/save-url", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ url }),
        }),
      ),
    );
    const parsedResaves = await Promise.all(
      concurrentResaves.map(async (resp) => {
        expect(resp.status).toBe(200);
        return SaveUrlStateSchema.parse(await resp.json());
      }),
    );
    const queuedResaves = parsedResaves.filter((item) => item.jobQueued);
    const skippedResaves = parsedResaves.filter((item) => !item.jobQueued);
    expect(queuedResaves.length).toBe(1);
    expect(skippedResaves.length).toBe(3);
    expect(queuedResaves[0]?.deduplicated).toBe(true);
    expect(queuedResaves[0]?.document.fetchStatus).toBe("pending");
    expect(queuedResaves[0]?.document.fetchError).toBeNull();
    expect(transport.runs.length).toBe(2);
    expect(transport.runs[1]?.idempotencyKey).not.toBe(firstKey);

    const [rowAfterResave] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, initialBody.document.id));
    expect(rowAfterResave).toEqual({
      fetchStatus: "pending",
      fetchError: null,
    });

    await spaceDb.db
      .update(documents)
      .set({
        fetchStatus: "failed",
        fetchError: "blocked_target",
        fetchAttempts: 2,
      })
      .where(eq(documents.id, initialBody.document.id));

    const blockedResave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url }),
    });
    expect(blockedResave.status).toBe(200);
    const blockedBody = SaveUrlStateSchema.parse(await blockedResave.json());
    expect(blockedBody.deduplicated).toBe(true);
    expect(blockedBody.jobQueued).toBe(false);
    expect(blockedBody.document.fetchStatus).toBe("failed");
    expect(blockedBody.document.fetchError).toBe("blocked_target");
    expect(transport.runs.length).toBe(2);

    const [rowAfterBlocked] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
      })
      .from(documents)
      .where(eq(documents.id, initialBody.document.id));
    expect(rowAfterBlocked).toEqual({
      fetchStatus: "failed",
      fetchError: "blocked_target",
    });
  });

  test("documents.saveUrl dispatches once across 4 concurrent saves on a Document stalled before its first fetch and skips dispatch for pending rows", async () => {
    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: transport,
    });

    const SaveUrlStateSchema = z.object({
      document: z.object({
        id: z.string(),
        fetchStatus: z.string(),
        fetchError: z.string().nullable(),
        fetchAttempts: z.number(),
      }),
      jobQueued: z.boolean(),
      deduplicated: z.boolean(),
    });

    const stalledUrl = "https://resave.example/stalled-zero-attempts";
    const firstResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: stalledUrl,
        title: "Stalled Zero Attempts",
      }),
    });
    expect(firstResp.status).toBe(200);
    const firstBody = SaveUrlStateSchema.parse(await firstResp.json());
    expect(firstBody.jobQueued).toBe(true);
    expect(firstBody.deduplicated).toBe(false);
    expect(firstBody.document.fetchAttempts).toBe(0);
    expect(transport.runs.length).toBe(1);
    const firstKey = transport.runs[0]?.idempotencyKey;
    expect(firstKey).toBeDefined();

    await spaceDb.db
      .update(documents)
      .set({
        fetchStatus: "failed",
        fetchError: "stalled",
        fetchAttempts: 0,
      })
      .where(eq(documents.id, firstBody.document.id));

    const concurrentStalledSaves = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.request("/v1/documents/save-url", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ url: stalledUrl }),
        }),
      ),
    );
    const parsedStalledSaves = await Promise.all(
      concurrentStalledSaves.map(async (resp) => {
        expect(resp.status).toBe(200);
        return SaveUrlStateSchema.parse(await resp.json());
      }),
    );

    const queuedStalled = parsedStalledSaves.filter((item) => item.jobQueued);
    const skippedStalled = parsedStalledSaves.filter((item) => !item.jobQueued);
    expect(queuedStalled.length).toBe(1);
    expect(skippedStalled.length).toBe(3);
    expect(queuedStalled[0]?.deduplicated).toBe(true);
    expect(queuedStalled[0]?.document.fetchStatus).toBe("pending");
    expect(queuedStalled[0]?.document.fetchError).toBeNull();
    expect(transport.runs.length).toBe(2);
    expect(transport.runs[1]?.idempotencyKey).not.toBe(firstKey);

    const repeatWhilePending = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: stalledUrl }),
    });
    expect(repeatWhilePending.status).toBe(200);
    const repeatBody = SaveUrlStateSchema.parse(
      await repeatWhilePending.json(),
    );
    expect(repeatBody.deduplicated).toBe(true);
    expect(repeatBody.jobQueued).toBe(false);
    expect(transport.runs.length).toBe(2);

    const brandNewUrl = "https://resave.example/concurrent-brand-new";
    const concurrentNew = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.request("/v1/documents/save-url", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ url: brandNewUrl }),
        }),
      ),
    );
    const parsedNew = await Promise.all(
      concurrentNew.map(async (resp) => {
        expect(resp.status).toBe(200);
        return SaveUrlStateSchema.parse(await resp.json());
      }),
    );
    expect(parsedNew.filter((item) => item.jobQueued).length).toBe(1);
    expect(parsedNew.filter((item) => !item.jobQueued).length).toBe(3);
    expect(parsedNew.filter((item) => !item.deduplicated).length).toBe(1);
    expect(transport.runs.length).toBe(3);
  });

  test("marks pending Documents failed when initial or retry transport dispatch fails so repeats recover immediately without clobbering a racing worker", async () => {
    let shouldFail = true;
    const dispatchedCalls: {
      readonly documentId: string;
      readonly idempotencyKey: string;
      readonly succeeded: boolean;
    }[] = [];
    let onTriggerHook: ((documentId: string) => Promise<void>) | null = null;
    let seq = 0;

    const flakyTransport: JobTransport = {
      async trigger({ payload, idempotencyKey }) {
        const documentId = payload.documentId ?? "";
        if (onTriggerHook !== null) {
          await onTriggerHook(documentId);
        }
        if (shouldFail) {
          dispatchedCalls.push({
            documentId,
            idempotencyKey,
            succeeded: false,
          });
          throw new Error("Simulated transport outage");
        }
        seq += 1;
        dispatchedCalls.push({ documentId, idempotencyKey, succeeded: true });
        return { runId: `flaky_${String(seq)}_${idempotencyKey}` };
      },
    };

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: flakyTransport,
    });

    const SaveUrlStateSchema = z.object({
      document: z.object({
        id: z.string(),
        fetchStatus: z.string(),
        fetchError: z.string().nullable(),
        fetchAttempts: z.number(),
      }),
      jobQueued: z.boolean(),
      deduplicated: z.boolean(),
    });
    const RetryStateSchema = z.object({
      document: z.object({
        id: z.string(),
        fetchStatus: z.string(),
        fetchError: z.string().nullable(),
        fetchAttempts: z.number(),
      }),
      jobQueued: z.boolean(),
      idempotencyKey: z.string().nullable(),
    });

    const singleUrl = "https://dispatch-recovery.example/single";
    const firstSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: singleUrl, title: "Single Recovery" }),
    });
    expect(firstSave.status).toBe(200);
    const firstBody = SaveUrlStateSchema.parse(await firstSave.json());
    expect(firstBody.jobQueued).toBe(false);
    expect(firstBody.deduplicated).toBe(false);
    expect(firstBody.document.fetchStatus).toBe("failed");
    expect(firstBody.document.fetchError).toBe(
      "dispatch_failed: Failed to enqueue background job",
    );
    expect(firstBody.document.fetchAttempts).toBe(0);
    const firstKey = dispatchedCalls[0]?.idempotencyKey;
    expect(firstKey).toBeDefined();

    const [singleRowAfterFail] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
        fetchAttempts: documents.fetchAttempts,
      })
      .from(documents)
      .where(eq(documents.id, firstBody.document.id));
    expect(singleRowAfterFail).toEqual({
      fetchStatus: "failed",
      fetchError: "dispatch_failed: Failed to enqueue background job",
      fetchAttempts: 0,
    });

    shouldFail = false;
    const immediateRepeat = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: singleUrl }),
    });
    expect(immediateRepeat.status).toBe(200);
    const repeatBody = SaveUrlStateSchema.parse(await immediateRepeat.json());
    expect(repeatBody.deduplicated).toBe(true);
    expect(repeatBody.jobQueued).toBe(true);
    expect(repeatBody.document.fetchStatus).toBe("pending");
    expect(repeatBody.document.fetchError).toBeNull();
    expect(dispatchedCalls.length).toBe(2);
    expect(dispatchedCalls[1]?.succeeded).toBe(true);
    expect(dispatchedCalls[1]?.idempotencyKey).not.toBe(firstKey);

    const repeatWhilePending = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: singleUrl }),
    });
    expect(repeatWhilePending.status).toBe(200);
    const pendingBody = SaveUrlStateSchema.parse(
      await repeatWhilePending.json(),
    );
    expect(pendingBody.jobQueued).toBe(false);
    expect(dispatchedCalls.length).toBe(2);

    const concurrentUrl = "https://dispatch-recovery.example/concurrent";
    shouldFail = true;
    const failedConcurrentInit = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: concurrentUrl }),
    });
    expect(failedConcurrentInit.status).toBe(200);
    const failedConcurrentBody = SaveUrlStateSchema.parse(
      await failedConcurrentInit.json(),
    );
    expect(failedConcurrentBody.jobQueued).toBe(false);
    expect(failedConcurrentBody.document.fetchStatus).toBe("failed");
    const concurrentInitKey =
      dispatchedCalls[dispatchedCalls.length - 1]?.idempotencyKey;

    const callsBeforeBurst = dispatchedCalls.length;
    shouldFail = false;
    const burst = await Promise.all(
      Array.from({ length: 4 }, () =>
        app.request("/v1/documents/save-url", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ url: concurrentUrl }),
        }),
      ),
    );
    const parsedBurst = await Promise.all(
      burst.map(async (resp) => {
        expect(resp.status).toBe(200);
        return SaveUrlStateSchema.parse(await resp.json());
      }),
    );
    expect(parsedBurst.filter((item) => item.jobQueued).length).toBe(1);
    expect(parsedBurst.filter((item) => !item.jobQueued).length).toBe(3);
    expect(dispatchedCalls.length).toBe(callsBeforeBurst + 1);
    expect(
      dispatchedCalls[dispatchedCalls.length - 1]?.idempotencyKey,
    ).not.toBe(concurrentInitKey);

    await spaceDb.db
      .update(documents)
      .set({
        fetchStatus: "failed",
        fetchError: "http_error: HTTP 503",
        fetchAttempts: 1,
      })
      .where(eq(documents.id, firstBody.document.id));

    shouldFail = true;
    const failedRetryDoor = await app.request("/v1/documents/retry-cache", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ documentId: firstBody.document.id }),
    });
    expect(failedRetryDoor.status).toBe(200);
    const failedRetryBody = RetryStateSchema.parse(
      await failedRetryDoor.json(),
    );
    expect(failedRetryBody.jobQueued).toBe(false);
    expect(failedRetryBody.idempotencyKey).toBeNull();
    expect(failedRetryBody.document.fetchStatus).toBe("failed");
    expect(failedRetryBody.document.fetchError).toBe(
      "dispatch_failed: Failed to enqueue background job",
    );

    const failedSaveRetry = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: singleUrl }),
    });
    expect(failedSaveRetry.status).toBe(200);
    const failedSaveRetryBody = SaveUrlStateSchema.parse(
      await failedSaveRetry.json(),
    );
    expect(failedSaveRetryBody.jobQueued).toBe(false);
    expect(failedSaveRetryBody.document.fetchStatus).toBe("failed");
    expect(failedSaveRetryBody.document.fetchError).toBe(
      "dispatch_failed: Failed to enqueue background job",
    );

    shouldFail = false;
    const recoveredRetryDoor = await app.request("/v1/documents/retry-cache", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ documentId: firstBody.document.id }),
    });
    expect(recoveredRetryDoor.status).toBe(200);
    const recoveredRetryBody = RetryStateSchema.parse(
      await recoveredRetryDoor.json(),
    );
    expect(recoveredRetryBody.jobQueued).toBe(true);
    expect(recoveredRetryBody.idempotencyKey).not.toBeNull();
    expect(recoveredRetryBody.document.fetchStatus).toBe("pending");
    expect(recoveredRetryBody.document.fetchError).toBeNull();

    shouldFail = true;
    onTriggerHook = async (documentId) => {
      await spaceDb.db
        .update(documents)
        .set({
          fetchStatus: "fetching",
          fetchError: null,
          fetchAttempts: 1,
        })
        .where(eq(documents.id, documentId));
    };
    const racedSave = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ url: "https://dispatch-recovery.example/raced" }),
    });
    onTriggerHook = null;
    expect(racedSave.status).toBe(200);
    const racedBody = SaveUrlStateSchema.parse(await racedSave.json());
    expect(racedBody.jobQueued).toBe(false);
    expect(racedBody.document.fetchStatus).toBe("fetching");
    expect(racedBody.document.fetchAttempts).toBe(1);

    const [racedRow] = await spaceDb.db
      .select({
        fetchStatus: documents.fetchStatus,
        fetchError: documents.fetchError,
        fetchAttempts: documents.fetchAttempts,
      })
      .from(documents)
      .where(eq(documents.id, racedBody.document.id));
    expect(racedRow).toEqual({
      fetchStatus: "fetching",
      fetchError: null,
      fetchAttempts: 1,
    });
  });

  test("uploads via captures.upload, returns stored result_summary after 30-day purge, and guards highlights.update/delete across repeat imports", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const rwFile = JSON.stringify({
      results: [
        {
          user_book_id: 9801,
          title: "Antifragile",
          author: "Nassim Nicholas Taleb",
          category: "books",
          asin: "B000ANTIFRAG1",
          highlights: [
            {
              id: 41001,
              text: "Wind extinguishes a candle and energizes fire.",
              note: null,
              location: 100,
            },
            {
              id: 41002,
              text: "Some things benefit from shocks.",
              note: "Keep this highlight",
              location: 100,
            },
            {
              id: 41003,
              text: "Delete me and never resurrect.",
              note: null,
              location: 200,
            },
          ],
        },
      ],
    });

    const uploadResp = await app.request("/v1/captures/uploads", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        provider: "readwise",
        filename: "readwise-b16.json",
        contentType: "application/json",
        contentText: rwFile,
      }),
    });
    expect(uploadResp.status).toBe(200);
    const uploaded = z
      .object({
        upload: z.object({
          id: z.uuid(),
          byteSize: z.number().int().positive(),
        }),
      })
      .parse(await uploadResp.json());

    const importResp = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        format: "v2_json",
        uploadId: uploaded.upload.id,
        idempotencyKey: "b16-upload-key-1",
      }),
    });
    expect(importResp.status).toBe(200);
    const importBody = z
      .object({
        sourceId: z.uuid(),
        documentsCreated: z.number(),
        documentsMatched: z.number(),
        highlightsCreated: z.number(),
        highlightsSkipped: z.number(),
        captureEventId: z.uuid(),
      })
      .parse(await importResp.json());
    expect(importBody.documentsCreated).toBe(1);
    expect(importBody.highlightsCreated).toBe(3);

    const antifragileDocs = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.asin, "B000ANTIFRAG1"),
        ),
      );
    const docId = antifragileDocs[0]?.id ?? "";
    expect(docId.length).toBeGreaterThan(0);

    const hlRows = await spaceDb.db
      .select()
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, spaceId),
          eq(highlights.documentId, docId),
          isNull(highlights.deletedAt),
        ),
      );
    const hl1 = hlRows.find((r) => r.importExternalId === "readwise:v2:41001");
    const hl2 = hlRows.find((r) => r.importExternalId === "readwise:v2:41002");
    const hl3 = hlRows.find((r) => r.importExternalId === "readwise:v2:41003");
    expect(hl1).toBeDefined();
    expect(hl2).toBeDefined();
    expect(hl3).toBeDefined();
    if (hl1 === undefined || hl2 === undefined || hl3 === undefined) return;

    const collisionResp = await app.request("/v1/highlights", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        id: hl1.id,
        text: hl2.text,
      }),
    });
    expect(collisionResp.status).toBe(409);
    const collisionBody = z
      .object({
        reason: z.literal("target_conflict"),
        existingHighlightId: z.uuid(),
      })
      .parse(await collisionResp.json());
    expect(collisionBody.existingHighlightId).toBe(hl2.id);

    const updateResp = await app.request("/v1/highlights", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        id: hl1.id,
        text: "Wind extinguishes a candle, yet fuels fire.",
        note: "Custom reader note",
      }),
    });
    expect(updateResp.status).toBe(200);

    const [hl1AfterEdit] = await spaceDb.db
      .select()
      .from(highlights)
      .where(eq(highlights.id, hl1.id));
    expect(hl1AfterEdit?.importExternalId).toBe("readwise:v2:41001");
    expect(hl1AfterEdit?.importContentHash).toBe(hl1.importContentHash);
    expect(hl1AfterEdit?.contentHash).not.toBe(hl1.contentHash);

    const [hl1Chunk] = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(and(eq(chunks.highlightId, hl1.id), isNull(chunks.deletedAt)));
    expect(hl1Chunk?.content).toContain("Custom reader note");

    await spaceDb.db.insert(recallCards).values({
      spaceId,
      highlightId: hl3.id,
      mode: "cloze",
      front: "Delete {{c1::me}}",
    });
    await spaceDb.db.insert(learningEnrolments).values({
      spaceId,
      highlightId: hl3.id,
      status: "active",
    });

    const deleteResp = await app.request(`/v1/highlights?id=${hl3.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(deleteResp.status).toBe(200);
    const deleteBody = z
      .object({
        highlightId: z.uuid(),
        recallCardsDeleted: z.number(),
        enrolmentsDeleted: z.number(),
      })
      .parse(await deleteResp.json());
    expect(deleteBody.highlightId).toBe(hl3.id);
    expect(deleteBody.recallCardsDeleted).toBe(1);
    expect(deleteBody.enrolmentsDeleted).toBe(1);

    const activeCardsAfterDel = await spaceDb.db
      .select({ id: recallCards.id })
      .from(recallCards)
      .where(
        and(eq(recallCards.highlightId, hl3.id), isNull(recallCards.deletedAt)),
      );
    expect(activeCardsAfterDel).toHaveLength(0);

    const activeEnrolAfterDel = await spaceDb.db
      .select({ id: learningEnrolments.id })
      .from(learningEnrolments)
      .where(
        and(
          eq(learningEnrolments.highlightId, hl3.id),
          isNull(learningEnrolments.deletedAt),
        ),
      );
    expect(activeEnrolAfterDel).toHaveLength(0);

    await spaceDb.client`
      update public.capture_events
         set completed_at = now() - interval '35 days'
       where id = ${importBody.captureEventId}::uuid
    `;
    await spaceDb.client`select private.purge_completed_capture_payloads(30)`;

    const [purgedCapture] = await spaceDb.db
      .select({
        payload: captureEvents.payload,
        uploadId: captureEvents.uploadId,
        resultSummary: captureEvents.resultSummary,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, importBody.captureEventId));
    expect(purgedCapture?.payload).toBeNull();
    expect(purgedCapture?.uploadId).toBeNull();
    expect(purgedCapture?.resultSummary).not.toBeNull();

    const repeatSamePayloadResp = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        format: "v2_json",
        payload: JSON.parse(rwFile),
        idempotencyKey: "b16-fresh-repeat-key",
      }),
    });
    expect(repeatSamePayloadResp.status).toBe(200);
    const repeatFreshBody = z
      .object({
        sourceId: z.uuid(),
        documentsCreated: z.number(),
        documentsMatched: z.number(),
        highlightsCreated: z.number(),
        highlightsSkipped: z.number(),
        captureEventId: z.uuid(),
      })
      .parse(await repeatSamePayloadResp.json());
    expect(repeatFreshBody).toMatchObject({
      documentsCreated: 0,
      documentsMatched: 1,
      highlightsCreated: 0,
      highlightsSkipped: 3,
    });

    await spaceDb.client`
      update public.capture_events
         set completed_at = now() - interval '35 days'
       where id = ${repeatFreshBody.captureEventId}::uuid
    `;
    await spaceDb.client`select private.purge_completed_capture_payloads(30)`;

    const replayAfterPurgeResp = await app.request("/v1/ingestion/readwise", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        format: "v2_json",
        payload: JSON.parse(rwFile),
        idempotencyKey: "b16-fresh-repeat-key",
      }),
    });
    expect(replayAfterPurgeResp.status).toBe(200);
    expect(await replayAfterPurgeResp.json()).toMatchObject({
      sourceId: repeatFreshBody.sourceId,
      documentsCreated: 0,
      documentsMatched: 1,
      highlightsCreated: 0,
      highlightsSkipped: 3,
      captureEventId: repeatFreshBody.captureEventId,
    });

    const activeAfterRepeat = await spaceDb.db
      .select()
      .from(highlights)
      .where(
        and(
          eq(highlights.spaceId, spaceId),
          eq(highlights.documentId, docId),
          isNull(highlights.deletedAt),
        ),
      );
    expect(activeAfterRepeat).toHaveLength(2);
    expect(activeAfterRepeat.find((r) => r.id === hl1.id)?.text).toBe(
      "Wind extinguishes a candle, yet fuels fire.",
    );
    expect(activeAfterRepeat.find((r) => r.id === hl3.id)).toBeUndefined();
  });

  test("synchronizes upgradeHighlightToActiveCard and createRecallCard with concurrent deleteHighlightById so deleted Highlights keep zero active cards or enrolments", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const createHl = async (text: string): Promise<string> => {
      const resp = await app.request("/v1/highlights/standalone", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({ text, provenance: "verified" }),
      });
      expect(resp.status).toBe(200);
      const body = z
        .object({ highlight: z.object({ id: z.uuid() }) })
        .parse(await resp.json());
      return body.highlight.id;
    };

    const hlUpgradeId = await createHl(
      "Card upgrade race passage must never leave orphaned active cards.",
    );
    const hlCreateId = await createHl(
      "Direct card creation race passage must never leave orphaned active cards.",
    );

    let markDeletedReady!: () => void;
    const deletedReady = new Promise<void>((resolve) => {
      markDeletedReady = resolve;
    });
    let releaseDeleteTx!: () => void;
    const deleteBarrier = new Promise<void>((resolve) => {
      releaseDeleteTx = resolve;
    });

    const deleteTxPromise = withSpaceTransaction(
      spaceDb,
      { userId: USER_ING, role: "authenticated" },
      async (tx) => {
        const res1 = await deleteHighlightById(tx, spaceId, hlUpgradeId);
        const res2 = await deleteHighlightById(tx, spaceId, hlCreateId);
        expect(res1).not.toBeNull();
        expect(res2).not.toBeNull();
        markDeletedReady();
        await deleteBarrier;
      },
    );

    await deletedReady;

    let upgradeFinishedEarly = false;
    let createFinishedEarly = false;
    const upgradeTxPromise = withSpaceTransaction(
      spaceDb,
      { userId: USER_ING, role: "authenticated" },
      (tx) =>
        upgradeHighlightToActiveCard(tx, spaceId, {
          highlightId: hlUpgradeId,
          mode: "cloze",
          front: "Card upgrade {{c1::race}} passage.",
          back: "race",
        }),
    ).then((res) => {
      upgradeFinishedEarly = true;
      return res;
    });

    const createCardTxPromise = withSpaceTransaction(
      spaceDb,
      { userId: USER_ING, role: "authenticated" },
      (tx) =>
        createRecallCard(tx, spaceId, {
          subject: { kind: "highlight", highlightId: hlCreateId },
          mode: "cloze",
          front: "Direct card {{c1::creation}} race.",
          back: "creation",
        }),
    ).then((res) => {
      createFinishedEarly = true;
      return res;
    });

    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
      if (upgradeFinishedEarly && createFinishedEarly) {
        break;
      }
      const blocked = await spaceDb.client<{ count: string }[]>`
        select count(*)::text as count
        from pg_locks
        where granted = false
      `;
      if (Number(blocked[0]?.count ?? "0") >= 2) {
        break;
      }
      await Bun.sleep(10);
    }

    releaseDeleteTx();
    const [, upgradeResult, createResult] = await Promise.all([
      deleteTxPromise,
      upgradeTxPromise,
      createCardTxPromise,
    ]);

    expect(upgradeResult).toBeNull();
    expect(createResult.kind).toBe("not_found");

    for (const deletedId of [hlUpgradeId, hlCreateId]) {
      const activeCards = await spaceDb.db
        .select({ id: recallCards.id })
        .from(recallCards)
        .where(
          and(
            eq(recallCards.spaceId, spaceId),
            eq(recallCards.highlightId, deletedId),
            isNull(recallCards.deletedAt),
          ),
        );
      expect(activeCards).toHaveLength(0);

      const activeEnrolments = await spaceDb.db
        .select({ id: learningEnrolments.id })
        .from(learningEnrolments)
        .where(
          and(
            eq(learningEnrolments.spaceId, spaceId),
            eq(learningEnrolments.highlightId, deletedId),
            isNull(learningEnrolments.deletedAt),
          ),
        );
      expect(activeEnrolments).toHaveLength(0);
    }
  });

  test("attaching a YouTube transcript appends a Snapshot, preserves prior Highlight anchors and Highlight chunks, and replaces only Document-level chunks [criterion:B26-TRANSCRIPT-1]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    const malformedYt = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://www.youtube.com/watch?v=bad",
      }),
    });
    expect(malformedYt.status).toBe(400);

    const savedResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://m.youtube.com/watch?v=b26Ingest01&si=foo&t=30",
      }),
    });
    expect(savedResp.status).toBe(200);
    const saved = (await savedResp.json()) as {
      document: { id: string; canonicalUrl: string };
    };
    expect(saved.document.canonicalUrl).toBe(
      "https://www.youtube.com/watch?v=b26Ingest01",
    );

    const firstAttach = await app.request("/v1/documents/attach-transcript", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: saved.document.id,
        transcript:
          "WEBVTT\n\n00:00:05.000 --> 00:00:10.000\nSpaced repetition preserves long-term recall cleanly.",
        format: "vtt",
        source: "upload",
      }),
    });
    expect(firstAttach.status).toBe(200);
    const firstSnap = (await firstAttach.json()) as { snapshotId: string };

    const hlResp = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: saved.document.id,
        text: "Spaced repetition preserves long-term recall cleanly.",
        anchor: {
          snapshotId: firstSnap.snapshotId,
          startOffset: 8,
          endOffset: 61,
          prefix: "[00:05] ",
          exact: "Spaced repetition preserves long-term recall cleanly.",
          suffix: "",
        },
      }),
    });
    expect(hlResp.status).toBe(200);
    const createdHl = (await hlResp.json()) as { highlight: { id: string } };

    const secondAttach = await app.request("/v1/documents/attach-transcript", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: saved.document.id,
        transcript:
          "1\n00:00:05,000 --> 00:00:10,000\nSpaced repetition preserves long-term recall cleanly.\n\n2\n00:00:12,000 --> 00:00:16,000\nSecond updated cue with new phrasing.",
        format: "srt",
        source: "paste",
      }),
    });
    expect(secondAttach.status).toBe(200);
    const secondSnap = (await secondAttach.json()) as { snapshotId: string };
    expect(secondSnap.snapshotId).not.toBe(firstSnap.snapshotId);

    const allSnaps = await spaceDb.db
      .select({ id: documentSnapshots.id })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          eq(documentSnapshots.documentId, saved.document.id),
          isNull(documentSnapshots.deletedAt),
        ),
      );
    expect(allSnaps).toHaveLength(2);

    const activeDocChunks = await spaceDb.db
      .select({ content: chunks.content })
      .from(chunks)
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          eq(chunks.documentId, saved.document.id),
          isNull(chunks.highlightId),
          isNull(chunks.noteId),
          isNull(chunks.deletedAt),
        ),
      );
    expect(
      activeDocChunks.some((c) =>
        c.content.includes("Second updated cue with new phrasing."),
      ),
    ).toBe(true);

    const activeHlChunks = await spaceDb.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          eq(chunks.highlightId, createdHl.highlight.id),
          isNull(chunks.deletedAt),
        ),
      );
    expect(activeHlChunks).toHaveLength(1);

    const oversized = await app.request("/v1/documents/attach-transcript", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: saved.document.id,
        transcript: "x".repeat(2 * 1024 * 1024 + 10),
        format: "txt",
      }),
    });
    expect(oversized.status).toBe(400);
  });

  test("imports Google Play Books Notes (HTML/MD/base64 DOCX), Pocket, and Instapaper idempotently with ADR 0004 invariants, corrupt DOCX 400, and lapsed 402 [control:b30-api-replay-idempotent] [criterion:B30-DOORS-1]", async () => {
    const buildStoredDocxBase64 = (xml: string): string => {
      const nameBuf = Buffer.from("word/document.xml", "utf8");
      const dataBuf = Buffer.from(xml, "utf8");
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(dataBuf.length, 18);
      local.writeUInt32LE(dataBuf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);

      const central = Buffer.alloc(46 + nameBuf.length);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(dataBuf.length, 20);
      central.writeUInt32LE(dataBuf.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(0, 42);
      nameBuf.copy(central, 46);

      const offset = local.length + dataBuf.length;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(central.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([local, dataBuf, central, eocd]).toString("base64");
    };

    const transport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/ing", fetchFn: jwksFetch },
      jobTransport: transport,
    });
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${jwt}`,
    };

    const gpbHtml = `<!doctype html><html><body>
      <h1>Notes from "B30 Systems Book"</h1>
      <p>Donella Meadows</p>
      <h2>Chapter 1: Feedback</h2>
      <table><tr><td>
        <p>Balancing feedback loops are sources of stability and resistance to change.</p>
        <p>Core insight</p>
        <p>March 4, 2026</p>
      </td><td><a href="https://play.google.com/books/reader?pg=GBS.PA25">25</a></td></tr></table>
    </body></html>`;

    const gpbHtml1 = await app.request("/v1/ingestion/google-play-books", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        format: "html",
        filename: "B30 Systems Book.html",
        contentText: gpbHtml,
      }),
    });
    expect(gpbHtml1.status).toBe(200);
    expect(await gpbHtml1.json()).toMatchObject({
      documentsCreated: 1,
      highlightsCreated: 1,
      highlightsSkipped: 0,
      recallCardsCreated: 0,
    });

    const gpbHtml2 = await app.request("/v1/ingestion/google-play-books", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        format: "html",
        filename: "B30 Systems Book.html",
        contentText: gpbHtml,
      }),
    });
    expect(gpbHtml2.status).toBe(200);
    expect(await gpbHtml2.json()).toMatchObject({
      documentsCreated: 0,
      documentsMatched: 1,
      highlightsCreated: 0,
      highlightsSkipped: 1,
      recallCardsCreated: 0,
    });

    const docxXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Notes from "B30 DOCX Book"</w:t></w:r></w:p>
          <w:p><w:r><w:t>Martin Kleppmann</w:t></w:r></w:p>
          <w:tbl><w:tr>
            <w:tc><w:p><w:r><w:t>Eventual consistency converges when writes cease.</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>88</w:t></w:r></w:p></w:tc>
          </w:tr></w:tbl>
        </w:body>
      </w:document>`;
    const uploadResp = await app.request("/v1/captures/uploads", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        provider: "google_play_books",
        filename: "B30 DOCX Book.docx",
        contentType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        contentText: buildStoredDocxBase64(docxXml),
      }),
    });
    expect(uploadResp.status).toBe(200);
    const uploadJson = z
      .object({ upload: z.object({ id: z.uuid() }) })
      .parse(await uploadResp.json());

    const gpbDocxResp = await app.request("/v1/ingestion/google-play-books", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        format: "docx",
        uploadId: uploadJson.upload.id,
      }),
    });
    expect(gpbDocxResp.status).toBe(200);
    expect(await gpbDocxResp.json()).toMatchObject({
      documentsCreated: 1,
      highlightsCreated: 1,
      recallCardsCreated: 0,
    });

    const corruptDocxResp = await app.request(
      "/v1/ingestion/google-play-books",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          format: "docx",
          contentBase64: Buffer.from("not-a-zip-docx", "utf8").toString(
            "base64",
          ),
        }),
      },
    );
    expect(corruptDocxResp.status).toBe(400);

    const pocketCsv = [
      "title,url,time_added,tags,status",
      '"B30 Unread Pocket Essay","https://b30.example/pocket-unread?utm_source=test",1730000000,"systems|reading","unread"',
      '"B30 Archived Pocket Essay","https://b30.example/pocket-archive",1730000100,"done","archive"',
      '"Bad JS Link","javascript:alert(1)",1730000200,"bad","unread"',
    ].join("\n");
    const pocket1 = await app.request("/v1/ingestion/pocket", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ format: "csv", contentText: pocketCsv }),
    });
    expect(pocket1.status).toBe(200);
    expect(await pocket1.json()).toMatchObject({
      documentsCreated: 2,
      highlightsCreated: 0,
      recallCardsCreated: 0,
    });

    const pocket2 = await app.request("/v1/ingestion/pocket", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ format: "csv", contentText: pocketCsv }),
    });
    expect(pocket2.status).toBe(200);
    expect(await pocket2.json()).toMatchObject({
      documentsCreated: 0,
      documentsMatched: 2,
      recallCardsCreated: 0,
    });

    const instapaperCsv = [
      "URL,Title,Selection,Folder,Timestamp",
      '"https://b30.example/instapaper-unread","B30 Instapaper Unread","Short saved selection","Unread",1730000300',
      '"https://b30.example/instapaper-folder","B30 Instapaper Folder","","Research",1730000400',
      '"https://b30.example/instapaper-archive","B30 Instapaper Archive","","Archive",1730000500',
    ].join("\n");
    const insta1 = await app.request("/v1/ingestion/instapaper", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ format: "csv", contentText: instapaperCsv }),
    });
    expect(insta1.status).toBe(200);
    expect(await insta1.json()).toMatchObject({
      documentsCreated: 3,
      highlightsCreated: 1,
      recallCardsCreated: 0,
    });

    const insta2 = await app.request("/v1/ingestion/instapaper", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ format: "csv", contentText: instapaperCsv }),
    });
    expect(insta2.status).toBe(200);
    expect(await insta2.json()).toMatchObject({
      documentsCreated: 0,
      documentsMatched: 3,
      highlightsCreated: 0,
      highlightsSkipped: 1,
      recallCardsCreated: 0,
    });

    const persistedDocs = await spaceDb.db
      .select({
        canonicalUrl: documents.canonicalUrl,
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
      })
      .from(documents)
      .where(eq(documents.spaceId, spaceId));
    const byUrl = new Map(persistedDocs.map((row) => [row.canonicalUrl, row]));
    expect(byUrl.get("https://b30.example/pocket-unread")).toMatchObject({
      readingStatus: "inbox",
      brainStatus: "none",
    });
    expect(byUrl.get("https://b30.example/pocket-archive")).toMatchObject({
      readingStatus: "archived",
      brainStatus: "reference",
    });
    expect(byUrl.get("https://b30.example/instapaper-unread")).toMatchObject({
      readingStatus: "inbox",
      brainStatus: "none",
    });
    expect(byUrl.get("https://b30.example/instapaper-folder")).toMatchObject({
      readingStatus: "later",
      brainStatus: "none",
    });
    expect(byUrl.get("https://b30.example/instapaper-archive")).toMatchObject({
      readingStatus: "archived",
      brainStatus: "reference",
    });

    expect(
      transport.runs.filter((run) => run.taskId === "document.cache_url"),
    ).toHaveLength(0);

    const mcpResp = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...authHeaders,
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "ingestion_import_pocket",
          arguments: { format: "csv", contentText: pocketCsv },
        },
      }),
    });
    expect(mcpResp.status).toBe(200);
    const mcpBody = await mcpResp.text();
    expect(mcpBody).toContain('"documentsMatched":2');

    const lapsedUserId = "a9999999-9999-4999-8999-99999999b300";
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${lapsedUserId}, 'b30-lapsed@almetia.test')
      on conflict (id) do nothing
    `;
    try {
      await spaceDb.client`
        update public.spaces
           set plan = 'lapsed',
               trial_ends_at = now() - interval '2 days'
         where owner_id = ${lapsedUserId}::uuid
      `;
      const lapsedKey = await generateKeyPair("ES256");
      const lapsedJwk = {
        ...(await exportJWK(lapsedKey.publicKey)),
        kid: "b30-lapsed-k1",
        alg: "ES256",
        use: "sig",
      };
      const lapsedJwt = await new SignJWT({ role: "authenticated" })
        .setProtectedHeader({ alg: "ES256", kid: "b30-lapsed-k1" })
        .setSubject(lapsedUserId)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(lapsedKey.privateKey);
      const lapsedApp = createApiApp({
        spaceDb,
        jwks: {
          jwksUrl: "https://jwks.local/b30-lapsed",
          fetchFn: async () =>
            new Response(JSON.stringify({ keys: [lapsedJwk] }), {
              status: 200,
            }),
        },
        jobTransport: createInMemoryJobTransport(),
      });
      const lapsedHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${lapsedJwt}`,
      };
      for (const [path, body] of [
        [
          "/v1/ingestion/google-play-books",
          { format: "markdown", contentText: "# Notes\n> Quote" },
        ],
        ["/v1/ingestion/pocket", { format: "csv", contentText: pocketCsv }],
        [
          "/v1/ingestion/instapaper",
          { format: "csv", contentText: instapaperCsv },
        ],
      ] as const) {
        const res = await lapsedApp.request(path, {
          method: "POST",
          headers: lapsedHeaders,
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(402);
      }
    } finally {
      await spaceDb.client`delete from auth.users where id = ${lapsedUserId}::uuid`;
    }
  });
});
