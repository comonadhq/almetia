import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb, spaces } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { GhostreaderResponseSchema } from "@almetia/schemas";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const M3_USER = "cc333333-3333-4333-8333-333333333333";
const WEBHOOK_SECRET = "almetia_m3_webhook_secret_test";

const ImportRespSchema = z.object({
  documentsCreated: z.number(),
  documentsMatched: z.number(),
  highlightsCreated: z.number(),
  highlightsSkipped: z.number(),
});

const DocListSchema = z.object({
  documents: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      title: z.string(),
      readingStatus: z.string(),
      brainStatus: z.string(),
    }),
  ),
});

const RelatedRespSchema = z.object({
  documentId: z.string(),
  related: z.array(
    z.object({
      highlightId: z.string(),
      documentId: z.string(),
      documentTitle: z.string(),
      sourceKind: z.string().nullable(),
      text: z.string(),
      note: z.string().nullable(),
    }),
  ),
});

describe("Almetia M3 Deep Second Brain End-to-End Journey", () => {
  let spaceDb: SpaceDb;
  let inboxSlug = "";
  let jwt = "";
  let jwksFetch: (url: string) => Promise<Response>;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 4 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${M3_USER}, 'm3-e2e@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id, inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.ownerId, M3_USER));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for M3 user");
    inboxSlug = row.inboxSlug;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "m3-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "m3-e2e-k1" })
      .setSubject(M3_USER)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${M3_USER}`;
    await spaceDb.close();
  });

  test("syncs Kindle, Apple Books, Kobo, and inbound newsletter; surfaces related Highlights in margin; renders Ghostreader @json-render Spec", async () => {
    const apiApp = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/m3", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      resendWebhookSecret: WEBHOOK_SECRET,
    });

    const authHeaders = {
      authorization: `Bearer ${jwt}`,
      "content-type": "application/json",
    };

    // 1. Import Kindle clipping on spaced repetition & retrieval
    const kindleRes = await apiApp.request("/v1/ingestion/kindle-clippings", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clippingsText: [
          "Make It Stick (Peter C. Brown)",
          "- Your Highlight on Location 412-415 | Added on Friday, November 28, 2026 9:00:00 AM",
          "",
          "Spaced retrieval practice strengthens long-term memory traces far more reliably than passive rereading.",
          "==========",
        ].join("\n"),
      }),
    });
    expect(kindleRes.status).toBe(200);
    const kindleSummary = ImportRespSchema.parse(await kindleRes.json());
    expect(kindleSummary.documentsCreated).toBe(1);
    expect(kindleSummary.highlightsCreated).toBe(1);

    // 2. Import Apple Books annotations idempotently
    const applePayload = {
      annotations: [
        {
          assetId: "apple-thinking-systems",
          title: "Thinking in Systems",
          author: "Donella H. Meadows",
          selectedText:
            "Feedback loops and deliberate curation stabilize complex personal knowledge systems over decades.",
          note: "Applies directly to evergreen second-brain curation",
          location: "epubcfi(/6/4!/4/2)",
          style: 3,
        },
      ],
    };
    const appleFirst = await apiApp.request("/v1/ingestion/apple-books", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(applePayload),
    });
    expect(appleFirst.status).toBe(200);
    expect(
      ImportRespSchema.parse(await appleFirst.json()).highlightsCreated,
    ).toBe(1);

    const appleSecond = await apiApp.request("/v1/ingestion/apple-books", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(applePayload),
    });
    expect(appleSecond.status).toBe(200);
    const appleRepeat = ImportRespSchema.parse(await appleSecond.json());
    expect(appleRepeat.highlightsCreated).toBe(0);
    expect(appleRepeat.highlightsSkipped).toBe(1);

    // 3. Import Kobo bookmarks
    const koboRes = await apiApp.request("/v1/ingestion/kobo", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        bookmarks: [
          {
            volumeId: "kobo-ddia",
            title: "Designing Data-Intensive Applications",
            author: "Martin Kleppmann",
            text: "Local-first storage with monotonic sync sequences keeps reading and retrieval responsive offline.",
            annotation: "Offline SQLite pattern",
            location: "span#kobo.4.1",
            color: 2,
          },
        ],
      }),
    });
    expect(koboRes.status).toBe(200);
    expect(ImportRespSchema.parse(await koboRes.json()).highlightsCreated).toBe(
      1,
    );

    // 4. Reject unsigned inbound newsletter webhook, then accept signed delivery to Space inboxSlug
    const newsletterBody = JSON.stringify({
      from: '"Evergreen Weekly" <editor@evergreen.example>',
      to: `${inboxSlug}@inbox.almetia.com`,
      subject: "Spaced Retrieval and Personal Knowledge Systems",
      html: "<h1>Spaced Retrieval and Personal Knowledge Systems</h1><p>Combine spaced retrieval practice with deliberate curation and feedback loops to retain complex knowledge systems.</p>",
      messageId: "<m3-newsletter-1@evergreen.example>",
    });

    const badWebhook = await apiApp.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-almetia-webhook-signature": "bad-signature",
      },
      body: newsletterBody,
    });
    expect(badWebhook.status).toBe(401);

    const validSignature = createHmac("sha256", WEBHOOK_SECRET)
      .update(newsletterBody, "utf8")
      .digest("hex");
    const goodWebhook = await apiApp.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-almetia-webhook-signature": `sha256=${validSignature}`,
      },
      body: newsletterBody,
    });
    expect(goodWebhook.status).toBe(200);

    // 5. Locate the newsletter in inbox (ADR 0004: inbox + none)
    const docsRes = await apiApp.request("/v1/documents?readingStatus=inbox", {
      headers: authHeaders,
    });
    expect(docsRes.status).toBe(200);
    const docsList = DocListSchema.parse(await docsRes.json());
    const newsletterDoc = docsList.documents.find(
      (doc) => doc.kind === "newsletter",
    );
    expect(newsletterDoc).toBeDefined();
    expect(newsletterDoc?.brainStatus).toBe("none");
    if (newsletterDoc === undefined) return;

    // 6. Surface related Highlights in the Reader margin for the newsletter
    const relatedRes = await apiApp.request(
      `/v1/brain/related-highlights?documentId=${newsletterDoc.id}&limit=5`,
      { headers: authHeaders },
    );
    expect(relatedRes.status).toBe(200);
    const relatedData = RelatedRespSchema.parse(await relatedRes.json());
    expect(relatedData.related.length).toBeGreaterThanOrEqual(2);
    const sourceKinds = relatedData.related.map((item) => item.sourceKind);
    expect(sourceKinds).toContain("kindle_usb");
    expect(sourceKinds).toContain("apple_books");
    expect(
      relatedData.related.every((item) => item.documentId !== newsletterDoc.id),
    ).toBe(true);

    // 7. Ask Ghostreader and validate the returned @json-render/react Spec
    const ghostRes = await apiApp.request("/v1/brain/ghostreader", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        documentId: newsletterDoc.id,
        prompt:
          "Synthesize this newsletter with my Kindle and Apple Books highlights",
        includeRelated: true,
      }),
    });
    expect(ghostRes.status).toBe(200);
    const ghostData = GhostreaderResponseSchema.parse(await ghostRes.json());
    expect(ghostData.spec.root).toBe("root");
    expect(ghostData.spec.elements.root?.type).toBe("GhostreaderStack");
    expect(ghostData.citedHighlightIds.length).toBeGreaterThanOrEqual(2);
    const elementTypes = Object.values(ghostData.spec.elements).map(
      (el) => el.type,
    );
    expect(elementTypes).toContain("KeyTakeawaysCard");
    expect(elementTypes).toContain("CitationCard");
    expect(elementTypes).toContain("ConceptCompareCard");
    expect(elementTypes).toContain("ActionPromptCard");
  });
});
