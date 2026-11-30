import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  bootSpaceDb,
  documents,
  documentSnapshots,
  type SpaceDb,
  spaces,
} from "@almetia/db";
import { and, eq } from "drizzle-orm";
import {
  createInboundWebhookApp,
  type ResendReceivedEmail,
  verifySvixSignature,
} from "./resend-inbound";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_INBOUND = "b8888888-8888-4888-8888-888888888888";
const RAW_SECRET_BYTES = Buffer.from(
  "almetia-svix-test-secret-32bytes",
  "utf8",
);
const SVIX_SECRET = `whsec_${RAW_SECRET_BYTES.toString("base64")}`;

function signSvix(
  rawBody: string,
  svixId: string,
  timestampSec: number,
  secret = SVIX_SECRET,
): Record<string, string> {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key)
    .update(`${svixId}.${timestampSec}.${rawBody}`, "utf8")
    .digest("base64");
  return {
    "content-type": "application/json",
    "svix-id": svixId,
    "svix-timestamp": String(timestampSec),
    "svix-signature": `v1,${sig}`,
  };
}

describe("apps/api resend inbound webhook (Svix + inbox.almetia.com)", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let inboxSlug = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_INBOUND}, 'inbound-webhook@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id, inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_INBOUND));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for USER_INBOUND");
    spaceId = row.id;
    inboxSlug = row.inboxSlug;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_INBOUND}`;
    await spaceDb.close();
  });

  test("verifySvixSignature accepts valid signature and rejects tampered body or stale timestamp", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const body = '{"type":"email.received"}';
    const headers = signSvix(body, "msg_1", nowSec);

    expect(
      verifySvixSignature(
        body,
        {
          id: headers["svix-id"],
          timestamp: headers["svix-timestamp"],
          signature: headers["svix-signature"],
        },
        SVIX_SECRET,
        nowSec * 1000,
      ),
    ).toBe(true);

    expect(
      verifySvixSignature(
        '{"type":"tampered"}',
        {
          id: headers["svix-id"],
          timestamp: headers["svix-timestamp"],
          signature: headers["svix-signature"],
        },
        SVIX_SECRET,
        nowSec * 1000,
      ),
    ).toBe(false);

    expect(
      verifySvixSignature(
        body,
        {
          id: headers["svix-id"],
          timestamp: String(nowSec - 600),
          signature: signSvix(body, "msg_1", nowSec - 600)["svix-signature"],
        },
        SVIX_SECRET,
        nowSec * 1000,
      ),
    ).toBe(false);
  });

  test("verifies Resend Svix email.received webhook, fetches body via Receiving API seam, and persists newsletter in inbox", async () => {
    const fetchedIds: string[] = [];
    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => {
        fetchedIds.push(emailId);
        return {
          id: emailId,
          from: '"Stratechery" <ben@stratechery.com>',
          to: [`${inboxSlug}@inbox.almetia.com`],
          subject: "Aggregation Theory Revisited",
          html: "<h1>Aggregation Theory Revisited</h1><p>Distribution shifts power to demand aggregators.</p>",
          text: null,
          message_id: "<stratechery-svix-1@stratechery.com>",
          created_at: "2026-11-29T18:30:00.000Z",
        };
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      type: "email.received",
      created_at: "2026-11-29T18:30:01.000Z",
      data: {
        email_id: "56761188-7520-42d8-8898-ff6fc54ce618",
        created_at: "2026-11-29T18:30:00.000Z",
        from: '"Stratechery" <ben@stratechery.com>',
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Aggregation Theory Revisited",
        message_id: "<stratechery-svix-1@stratechery.com>",
        attachments: [],
      },
    });

    const res = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(rawBody, "msg_svix_1", nowSec),
      body: rawBody,
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({
      ok: true,
      inboxSlug,
      documentsCreated: 1,
    });
    expect(fetchedIds).toEqual(["56761188-7520-42d8-8898-ff6fc54ce618"]);

    const persisted = await spaceDb.db
      .select({
        title: documents.title,
        kind: documents.kind,
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
      })
      .from(documents)
      .where(eq(documents.spaceId, spaceId));

    expect(persisted).toEqual([
      {
        title: "Aggregation Theory Revisited",
        kind: "newsletter",
        readingStatus: "inbox",
        brainStatus: "none",
      },
    ]);
  });

  test("ignores non-email.received Resend events with 200 and rejects unknown inbox slugs with 404 without calling Receiving API", async () => {
    const fetchedIds: string[] = [];
    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId) => {
        fetchedIds.push(emailId);
        throw new Error("Should not fetch for ignored or unknown-slug events");
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const sentBody = JSON.stringify({
      type: "email.sent",
      created_at: "2026-11-29T18:30:01.000Z",
      data: { email_id: "evt_sent_1" },
    });
    const ignoredRes = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(sentBody, "msg_svix_2", nowSec),
      body: sentBody,
    });
    expect(ignoredRes.status).toBe(200);
    expect(await ignoredRes.json()).toEqual({
      ok: true,
      ignored: true,
      eventType: "email.sent",
    });

    const unknownSlugBody = JSON.stringify({
      type: "email.received",
      created_at: "2026-11-29T18:30:02.000Z",
      data: {
        email_id: "evt_unknown_1",
        from: "newsletter@example.com",
        to: ["zzzzzzzzzz@inbox.almetia.com"],
        subject: "Unknown recipient",
      },
    });
    const unknownRes = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(unknownSlugBody, "msg_svix_3", nowSec),
      body: unknownSlugBody,
    });
    expect(unknownRes.status).toBe(404);
    expect(fetchedIds).toEqual([]);
  });

  test("returns 503 when webhook secret is absent and 401 when Svix signature is invalid", async () => {
    const unconfigured = createInboundWebhookApp(spaceDb, {
      webhookSecret: "",
    });
    const missingSecretRes = await unconfigured.request("/resend/inbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(missingSecretRes.status).toBe(503);

    const configured = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const badRes = await configured.request("/resend/inbound", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_bad",
        "svix-timestamp": String(nowSec),
        "svix-signature": "v1,invalidbase64sig==",
      },
      body: '{"type":"email.received"}',
    });
    expect(badRes.status).toBe(401);
  });

  test("preserves literal script tag pairs and bare img mentions in text-only newsletters delivered via Resend webhook", async () => {
    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
        id: emailId,
        from: '"Plain Digest" <digest@example.com>',
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Resend Text-Only Script Pair",
        html: null,
        text: 'Use <script>example</script>.\n\nMention <img> and <img src="x" onerror="alert(1)"> here.',
        message_id: "<resend-text-only-script-1@example.com>",
        created_at: "2026-11-30T06:00:00.000Z",
      }),
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      type: "email.received",
      created_at: "2026-11-30T06:00:01.000Z",
      data: {
        email_id: "56761188-7520-42d8-8898-ff6fc54ce699",
        created_at: "2026-11-30T06:00:00.000Z",
        from: '"Plain Digest" <digest@example.com>',
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Resend Text-Only Script Pair",
        message_id: "<resend-text-only-script-1@example.com>",
        attachments: [],
      },
    });

    const res = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(rawBody, "msg_svix_text_1", nowSec),
      body: rawBody,
    });
    expect(res.status).toBe(200);

    const [doc] = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.spaceId, spaceId),
          eq(documents.title, "Resend Text-Only Script Pair"),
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
      "<p>Use &lt;script&gt;example&lt;/script&gt;.</p>\n<p>Mention &lt;img&gt; and &lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt; here.</p>",
    );
    expect(snap?.sanitizedHtml).not.toContain("<script");
    expect(snap?.sanitizedHtml).not.toContain("<img");
    expect(snap?.markdownContent).toBe(
      'Use \\<script>example\\</script>.\n\nMention \\<img> and \\<img src="x" onerror="alert(1)"> here.',
    );
  });
});
