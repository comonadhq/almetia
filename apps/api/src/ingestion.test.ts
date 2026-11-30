import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parseInboundNewsletter } from "@almetia/connectors";
import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  highlights,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport, type JobTransport } from "@almetia/jobs";
import { and, eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "./app";
import type { FetchLike } from "./auth/jwks";
import { persistImportBatch } from "./services/ingestion";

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
      recallCardsCreated: 2,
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
      recallCardsEnrolled: 1,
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
});
