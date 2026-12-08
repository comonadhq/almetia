import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import {
  bootSpaceDb,
  captureEvents,
  documentMedia,
  documentMediaLinks,
  documents,
  documentSnapshots,
  projectItems,
  projects,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { FetchFailed } from "@almetia/domain-ingestion";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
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
    if (spaceId.length > 0) {
      await spaceDb.client`
        delete from private.document_media_purge_queue
        where space_id = ${spaceId}::uuid
      `;
    }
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

  test("discards non-allowlisted and spoofed display-name senders before fetching body or attachments [criterion:B24-RULES-1]", async () => {
    await spaceDb.db
      .update(spaces)
      .set({
        settings: {
          emailAllowlist: ["@trusted.example", "alice@exact.example"],
        },
      })
      .where(eq(spaces.id, spaceId));

    try {
      const fetchedBodies: string[] = [];
      const fetchedAttachments: string[] = [];
      const app = createInboundWebhookApp(spaceDb, {
        webhookSecret: SVIX_SECRET,
        fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => {
          fetchedBodies.push(emailId);
          return {
            id: emailId,
            from: "editor@trusted.example",
            to: [`${inboxSlug}@inbox.almetia.com`],
            subject: "Allowed Newsletter",
            html: "<p>Trusted newsletter content.</p>",
            message_id: `<${emailId}@trusted.example>`,
          };
        },
        fetchEmailAttachments: async (emailId) => {
          fetchedAttachments.push(emailId);
          return [];
        },
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const spoofedBody = JSON.stringify({
        type: "email.received",
        data: {
          email_id: "evt_b24_spoofed_1",
          from: '"alice@exact.example" <attacker@evil.test>',
          to: [`${inboxSlug}@inbox.almetia.com`],
          subject: "Spoofed Sender",
          attachments: [],
        },
      });
      const spoofedRes = await app.request("/resend/inbound", {
        method: "POST",
        headers: signSvix(spoofedBody, "msg_b24_spoofed", nowSec),
        body: spoofedBody,
      });
      expect(spoofedRes.status).toBe(200);
      const spoofedJson = (await spoofedRes.json()) as {
        ok: boolean;
        ignored: boolean;
        reason: string;
        captureEventId: string;
      };
      expect(spoofedJson.ignored).toBe(true);
      expect(spoofedJson.reason).toBe("sender_not_allowed");
      expect(fetchedBodies).toEqual([]);
      expect(fetchedAttachments).toEqual([]);

      const [discardedEvent] = await spaceDb.db
        .select({ state: captureEvents.state })
        .from(captureEvents)
        .where(eq(captureEvents.id, spoofedJson.captureEventId));
      expect(discardedEvent?.state).toBe("discarded");

      const allowedBody = JSON.stringify({
        type: "email.received",
        data: {
          email_id: "evt_b24_allowed_1",
          from: '"Editor" <editor@trusted.example>',
          to: [`${inboxSlug}@inbox.almetia.com`],
          subject: "Allowed Newsletter",
          attachments: [],
        },
      });
      const allowedRes = await app.request("/resend/inbound", {
        method: "POST",
        headers: signSvix(allowedBody, "msg_b24_allowed", nowSec),
        body: allowedBody,
      });
      expect(allowedRes.status).toBe(200);
      const allowedJson = (await allowedRes.json()) as {
        documentsCreated: number;
      };
      expect(allowedJson.documentsCreated).toBe(1);
      expect(fetchedBodies).toEqual(["evt_b24_allowed_1"]);
    } finally {
      await spaceDb.db
        .update(spaces)
        .set({ settings: {} })
        .where(eq(spaces.id, spaceId));
    }
  });

  test("routes +alias emails and extracted attachments into the matching Project and falls back to Inbox for unknown aliases [criterion:B24-RULES-1] [criterion:B24-ATTACH-1]", async () => {
    const projectId = await withSpaceTransaction(
      spaceDb,
      { userId: USER_INBOUND, role: "authenticated" },
      async (tx) => {
        const [proj] = await tx
          .insert(projects)
          .values({
            spaceId,
            name: "B24 Research",
            emailAlias: "research",
          })
          .returning({ id: projects.id });
        if (proj === undefined) throw new Error("Expected Project");
        return proj.id;
      },
    );

    const pdfStream = "BT /F1 12 Tf (B24 attached briefing findings.) Tj ET";
    const pdfBytes = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(pdfStream.length)} >> stream\n${pdfStream}\nendstream endobj`,
        "%%EOF",
      ].join("\n"),
      "utf8",
    );

    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
        id: emailId,
        from: "analyst@research.example",
        to: [
          emailId === "evt_b24_alias_match"
            ? `${inboxSlug}+research@inbox.almetia.com`
            : `${inboxSlug}+missing-alias@inbox.almetia.com`,
        ],
        subject:
          emailId === "evt_b24_alias_match"
            ? "Research Briefing With PDF"
            : "Unknown Alias Fallback",
        html: "<p>Key summary paragraph in email body.</p>",
        message_id: `<${emailId}@research.example>`,
      }),
      fetchEmailAttachments: async (emailId) =>
        emailId === "evt_b24_alias_match"
          ? [
              {
                id: "att_pdf",
                filename: "briefing.pdf",
                content_type: "application/pdf",
                download_url: "https://attachments.example.com/briefing.pdf",
              },
              {
                id: "att_img",
                filename: "banner.png",
                content_type: "image/png",
                download_url: "https://attachments.example.com/banner.png",
              },
            ]
          : [],
      downloadAttachmentBytes: async () => new Uint8Array(pdfBytes),
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const matchedRaw = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "evt_b24_alias_match",
        from: "analyst@research.example",
        to: [`${inboxSlug}+research@inbox.almetia.com`],
        subject: "Research Briefing With PDF",
        attachments: [
          {
            id: "att_pdf",
            filename: "briefing.pdf",
            content_type: "application/pdf",
          },
          {
            id: "att_img",
            filename: "banner.png",
            content_type: "image/png",
          },
        ],
      },
    });
    const matchedRes = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(matchedRaw, "msg_b24_alias_match", nowSec),
      body: matchedRaw,
    });
    expect(matchedRes.status).toBe(200);
    const matchedJson = (await matchedRes.json()) as {
      documentsCreated: number;
      attachmentsExtracted: number;
      attachmentsSkipped: number;
      projectId: string | null;
      resolvedToInbox: boolean;
    };
    expect(matchedJson.documentsCreated).toBe(2);
    expect(matchedJson.attachmentsExtracted).toBe(1);
    expect(matchedJson.attachmentsSkipped).toBe(1);
    expect(matchedJson.projectId).toBe(projectId);
    expect(matchedJson.resolvedToInbox).toBe(false);

    const members = await spaceDb.db
      .select({ documentId: projectItems.documentId })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.spaceId, spaceId),
          eq(projectItems.projectId, projectId),
          isNull(projectItems.deletedAt),
        ),
      );
    expect(members).toHaveLength(2);

    const fallbackRaw = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "evt_b24_alias_missing",
        from: "analyst@research.example",
        to: [`${inboxSlug}+missing-alias@inbox.almetia.com`],
        subject: "Unknown Alias Fallback",
        attachments: [],
      },
    });
    const fallbackRes = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(fallbackRaw, "msg_b24_alias_missing", nowSec),
      body: fallbackRaw,
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackJson = (await fallbackRes.json()) as {
      captureEventId: string;
      projectId: string | null;
      resolvedToInbox: boolean;
    };
    expect(fallbackJson.projectId).toBeNull();
    expect(fallbackJson.resolvedToInbox).toBe(true);

    const [fallbackEvent] = await spaceDb.db
      .select({ resolvedToInbox: captureEvents.resolvedToInbox })
      .from(captureEvents)
      .where(eq(captureEvents.id, fallbackJson.captureEventId));
    expect(fallbackEvent?.resolvedToInbox).toBe(true);
  });

  test("marks Capture Event failed on transient attachment download error and recovers on retry", async () => {
    let downloadAttempts = 0;
    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
        id: emailId,
        from: "analyst@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Attachment Only Transient Recovery",
        html: null,
        text: "",
        message_id: `<${emailId}@research.example>`,
      }),
      fetchEmailAttachments: async () => [
        {
          id: "att_md",
          filename: "memo.md",
          content_type: "text/markdown",
          download_url: "https://attachments.example.com/memo.md",
        },
      ],
      downloadAttachmentBytes: async () => {
        downloadAttempts += 1;
        if (downloadAttempts === 1) {
          throw new Error("ETIMEDOUT downloading attachment");
        }
        return new Uint8Array(
          Buffer.from("# Recovered Memo\n\nRetried successfully.", "utf8"),
        );
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "evt_b24_transient_retry",
        from: "analyst@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Attachment Only Transient Recovery",
        attachments: [
          {
            id: "att_md",
            filename: "memo.md",
            content_type: "text/markdown",
          },
        ],
      },
    });

    const firstRes = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(rawBody, "msg_b24_transient_1", nowSec),
      body: rawBody,
    });
    expect(firstRes.status).toBe(502);
    const firstJson = (await firstRes.json()) as {
      captureEventId: string;
    };

    const [failedEvent] = await spaceDb.db
      .select({
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, firstJson.captureEventId));
    expect(failedEvent?.state).toBe("failed");
    expect(failedEvent?.errorCode).toBe("attachment_download_failed");

    const retryRes = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(rawBody, "msg_b24_transient_2", nowSec + 1),
      body: rawBody,
    });
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as {
      documentsCreated: number;
      attachmentsExtracted: number;
    };
    expect(retryJson.documentsCreated).toBe(1);
    expect(retryJson.attachmentsExtracted).toBe(1);
    expect(downloadAttempts).toBe(2);
  });

  test("derives distinct attachment external IDs from the recorded capture identity on direct HMAC submissions", async () => {
    const hmacSecret = "almetia-direct-hmac-secret";
    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: hmacSecret,
    });
    const signHmac = (rawBody: string): Record<string, string> => ({
      "content-type": "application/json",
      "x-almetia-webhook-signature": `sha256=${createHmac("sha256", hmacSecret).update(rawBody, "utf8").digest("hex")}`,
    });

    const firstBody = JSON.stringify({
      from: "analyst@research.example",
      to: [`${inboxSlug}@inbox.almetia.com`],
      subject: "Quarterly Packet",
      text: "",
      attachments: [
        {
          filename: "report.txt",
          content_type: "text/plain",
          content: Buffer.from("First quarterly report body", "utf8").toString(
            "base64",
          ),
        },
      ],
    });
    const secondBody = JSON.stringify({
      from: "analyst@research.example",
      to: [`${inboxSlug}@inbox.almetia.com`],
      subject: "Quarterly Packet",
      text: "",
      attachments: [
        {
          filename: "report.txt",
          content_type: "text/plain",
          content: Buffer.from("Second quarterly report body", "utf8").toString(
            "base64",
          ),
        },
      ],
    });

    const res1 = await app.request("/resend/inbound", {
      method: "POST",
      headers: signHmac(firstBody),
      body: firstBody,
    });
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as {
      documentsCreated: number;
      captureEventId: string;
    };
    expect(json1.documentsCreated).toBe(1);

    const res2 = await app.request("/resend/inbound", {
      method: "POST",
      headers: signHmac(secondBody),
      body: secondBody,
    });
    expect(res2.status).toBe(200);
    const json2 = (await res2.json()) as {
      documentsCreated: number;
      captureEventId: string;
    };
    expect(json2.captureEventId).not.toBe(json1.captureEventId);
    expect(json2.documentsCreated).toBe(1);

    const snaps = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.spaceId, spaceId));
    const bodies = snaps.map((row) => row.markdownContent);
    expect(bodies).toContain("First quarterly report body");
    expect(bodies).toContain("Second quarterly report body");
  });

  test("returns retryable 502 and marks capture failed when embedded CID media upload fails, then succeeds on retry without leaving placeholders", async () => {
    let shouldFailUpload = true;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const idat = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", idat),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
        id: emailId,
        from: "cid-sender@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "CID Retry Resilience",
        html: '<p>Chart below:</p><p><img src="cid:chart1@research.example" alt="Chart 1" /></p>',
        text: null,
        message_id: `<${emailId}@research.example>`,
      }),
      fetchEmailAttachments: async () => [
        {
          id: "att_cid_retry",
          filename: "chart.png",
          content_id: "<chart1@research.example>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
      ],
      mediaStorage: {
        uploadObject: async () =>
          shouldFailUpload
            ? { ok: false, message: "storage outage" }
            : { ok: true },
        deleteObject: async () => ({ ok: true, alreadyAbsent: false }),
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "evt_b07_cid_retry",
        from: "cid-sender@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "CID Retry Resilience",
        attachments: [
          {
            id: "att_cid_retry",
            filename: "chart.png",
            content_id: "<chart1@research.example>",
            content_disposition: "inline",
            content_type: "image/png",
          },
        ],
      },
    });

    const failRes = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(body, "msg_b07_cid_1", nowSec),
      body,
    });
    expect(failRes.status).toBe(502);
    const failJson = z
      .object({ captureEventId: z.string() })
      .parse(await failRes.json());
    const [failedCapture] = await spaceDb.db
      .select({
        state: captureEvents.state,
        errorCode: captureEvents.errorCode,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, failJson.captureEventId));
    expect(failedCapture?.state).toBe("failed");
    expect(failedCapture?.errorCode).toBe("media_storage_upload_failed");

    shouldFailUpload = false;
    const okRes = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(body, "msg_b07_cid_2", nowSec + 1),
      body,
    });
    expect(okRes.status).toBe(200);
    const [completedCapture] = await spaceDb.db
      .select({
        state: captureEvents.state,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, failJson.captureEventId));
    expect(completedCapture?.state).toBe("completed");
    expect(completedCapture?.resultDocumentId).toBeTruthy();

    const [snap] = await spaceDb.db
      .select({
        id: documentSnapshots.id,
        markdownContent: documentSnapshots.markdownContent,
        sanitizedHtml: documentSnapshots.sanitizedHtml,
      })
      .from(documentSnapshots)
      .where(
        eq(
          documentSnapshots.documentId,
          completedCapture?.resultDocumentId ?? "",
        ),
      );
    expect(snap?.markdownContent).toContain("almetia-media:");
    expect(snap?.markdownContent).not.toContain("almetia-cid:");
    expect(snap?.sanitizedHtml ?? "").not.toContain("almetia-cid:");

    const links = await spaceDb.db
      .select({ id: documentMediaLinks.id })
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.snapshotId, snap?.id ?? ""));
    expect(links).toHaveLength(1);
  });

  test("fetches Resend attachment list and rehosts entity-encoded cid images when initial metadata omits content and download_url", async () => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), 0x19);
    for (let y = 0; y < 4; y += 1) {
      rawScanlines[y * (1 + 4 * 3)] = 0;
    }
    const idat = deflateSync(rawScanlines);
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", idat),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    let attachmentListCalls = 0;
    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
        id: emailId,
        from: "entity-cid@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Entity Encoded CID Webhook",
        html: '<p>Before <img src="cid&#58;chart@example.test" alt="Chart"> after.</p>',
        text: null,
        message_id: `<${emailId}@research.example>`,
        attachments: [
          {
            id: "att_entity_cid",
            filename: "chart.png",
            content_id: "<chart@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
          },
        ],
      }),
      fetchEmailAttachments: async () => {
        attachmentListCalls += 1;
        return [
          {
            id: "att_entity_cid",
            filename: "chart.png",
            content_id: "<chart@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            content: validPng.toString("base64"),
          },
        ];
      },
      mediaStorage: {
        uploadObject: async () => ({ ok: true as const }),
        deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "evt_b07_entity_cid",
        from: "entity-cid@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Entity Encoded CID Webhook",
        attachments: [
          {
            id: "att_entity_cid",
            filename: "chart.png",
            content_id: "<chart@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
          },
        ],
      },
    });
    const res = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(body, "msg_b07_entity_cid", nowSec),
      body,
    });
    expect(res.status).toBe(200);
    expect(attachmentListCalls).toBe(1);
    const json = z
      .object({ captureEventId: z.string() })
      .parse(await res.json());
    const [capture] = await spaceDb.db
      .select({
        state: captureEvents.state,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, json.captureEventId));
    expect(capture?.state).toBe("completed");
    const [snap] = await spaceDb.db
      .select({
        id: documentSnapshots.id,
        markdownContent: documentSnapshots.markdownContent,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, capture?.resultDocumentId ?? ""));
    expect(snap?.markdownContent).toMatch(
      /^Before !\[Chart\]\(almetia-media:[0-9a-f-]+\) after\.$/,
    );
    const links = await spaceDb.db
      .select({ id: documentMediaLinks.id })
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.snapshotId, snap?.id ?? ""));
    expect(links).toHaveLength(1);
  });

  test("preserves usable inline CID bytes when fetching the Resend attachment list for another missing CID", async () => {
    const buildPng = (fill: number): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(4, 0);
      ihdr.writeUInt32BE(4, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), fill);
      for (let y = 0; y < 4; y += 1) {
        rawScanlines[y * (1 + 4 * 3)] = 0;
      }
      const idat = deflateSync(rawScanlines);
      const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
        return Buffer.concat([len, typeAndData, crcBuf]);
      };
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", idat),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };
    const chartPng = buildPng(0x11);
    const sidePng = buildPng(0x22);

    const downloadedUrls: string[] = [];
    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
        id: emailId,
        from: "merge-cid@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Mixed Inline And Fetched CID",
        html: '<p>Before <img src="cid&#58;chart@example.test" alt="Chart"> and <img src="cid&#58;side@example.test" alt="Side"> after.</p>',
        text: null,
        message_id: `<${emailId}@research.example>`,
        attachments: [
          {
            id: "att_chart",
            filename: "chart.png",
            content_id: "<chart@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            content: chartPng.toString("base64"),
          },
          {
            id: "att_side",
            filename: "side.png",
            content_id: "<side@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
          },
        ],
      }),
      fetchEmailAttachments: async () => [
        {
          id: "att_chart",
          filename: "chart.png",
          content_id: "<chart@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/chart-503.png",
        },
        {
          id: "att_side",
          filename: "side.png",
          content_id: "<side@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/side.png",
        },
      ],
      downloadAttachmentBytes: async (url) => {
        downloadedUrls.push(url);
        if (url.endsWith("side.png")) {
          return sidePng;
        }
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      },
      mediaStorage: {
        uploadObject: async () => ({ ok: true as const }),
        deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "evt_b07_merge_cid",
        from: "merge-cid@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Mixed Inline And Fetched CID",
      },
    });
    const res = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(body, "msg_b07_merge_cid", nowSec),
      body,
    });
    expect(res.status).toBe(200);
    expect(downloadedUrls).toEqual(["https://files.example.test/side.png"]);

    const json = z
      .object({ captureEventId: z.string() })
      .parse(await res.json());
    const [capture] = await spaceDb.db
      .select({
        state: captureEvents.state,
        resultDocumentId: captureEvents.resultDocumentId,
      })
      .from(captureEvents)
      .where(eq(captureEvents.id, json.captureEventId));
    expect(capture?.state).toBe("completed");
    const [snap] = await spaceDb.db
      .select({
        id: documentSnapshots.id,
        markdownContent: documentSnapshots.markdownContent,
      })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, capture?.resultDocumentId ?? ""));
    expect(snap?.markdownContent).toMatch(
      /^Before !\[Chart\]\(almetia-media:[0-9a-f-]+\) and !\[Side\]\(almetia-media:[0-9a-f-]+\) after\.$/,
    );
    const links = await spaceDb.db
      .select({ id: documentMediaLinks.id })
      .from(documentMediaLinks)
      .where(eq(documentMediaLinks.snapshotId, snap?.id ?? ""));
    expect(links).toHaveLength(2);
  });

  test("keeps distinct inline and fetched CID bytes separate when repeated image.png filenames arrive out of order", async () => {
    const buildPng = (fill: number): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(4, 0);
      ihdr.writeUInt32BE(4, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), fill);
      for (let y = 0; y < 4; y += 1) {
        rawScanlines[y * (1 + 4 * 3)] = 0;
      }
      const idat = deflateSync(rawScanlines);
      const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
        return Buffer.concat([len, typeAndData, crcBuf]);
      };
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", idat),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };
    const chartPng = buildPng(0x55);
    const sidePng = buildPng(0xaa);

    for (const [label, reverseOrder] of [
      ["side-first", false],
      ["chart-first", true],
    ] as const) {
      const downloadedUrls: string[] = [];
      const fetchedImages = [
        {
          id: "att_side",
          filename: "image.png",
          content_id: "<side@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/side.png",
        },
        {
          id: "att_chart",
          filename: "image.png",
          content_id: "<chart@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/chart.png",
        },
      ];
      const fetchedList = [
        ...(reverseOrder ? [...fetchedImages].reverse() : fetchedImages),
        {
          id: "att_note",
          filename: "note.md",
          content_type: "text/markdown",
          download_url: "https://files.example.test/note.md",
        },
      ];

      const app = createInboundWebhookApp(spaceDb, {
        webhookSecret: SVIX_SECRET,
        fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
          id: emailId,
          from: "repeat-name@research.example",
          to: [`${inboxSlug}@inbox.almetia.com`],
          subject: `Repeated Filename ${label}`,
          html: '<p>Before <img src="cid:chart@example.test" alt="Chart"> and <img src="cid:side@example.test" alt="Side"> after.</p>',
          text: null,
          message_id: `<${emailId}@research.example>`,
          attachments: [
            {
              id: "att_chart",
              filename: "image.png",
              content_id: "<chart@example.test>",
              content_disposition: "inline",
              content_type: "image/png",
              content: chartPng.toString("base64"),
            },
            {
              id: "att_note",
              filename: "note.md",
              content_type: "text/markdown",
            },
          ],
        }),
        fetchEmailAttachments: async () => fetchedList,
        downloadAttachmentBytes: async (url) => {
          downloadedUrls.push(url);
          if (url.endsWith("side.png")) {
            return sidePng;
          }
          if (url.endsWith("note.md")) {
            return Buffer.from("# Attached note\n\nBody text.", "utf8");
          }
          throw new FetchFailed({
            url,
            code: "http_error",
            reason: "HTTP 503",
            retryable: true,
          });
        },
        mediaStorage: {
          uploadObject: async () => ({ ok: true as const }),
          deleteObject: async () => ({
            ok: true as const,
            alreadyAbsent: false,
          }),
        },
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const body = JSON.stringify({
        type: "email.received",
        data: {
          email_id: `evt_b07_repeat_${label}`,
          from: "repeat-name@research.example",
          to: [`${inboxSlug}@inbox.almetia.com`],
          subject: `Repeated Filename ${label}`,
        },
      });
      const res = await app.request("/resend/inbound", {
        method: "POST",
        headers: signSvix(body, `msg_b07_repeat_${label}`, nowSec),
        body,
      });
      expect(res.status).toBe(200);
      expect(downloadedUrls).not.toContain(
        "https://files.example.test/chart.png",
      );
      expect(downloadedUrls).toContain("https://files.example.test/side.png");

      const json = z
        .object({ captureEventId: z.string() })
        .parse(await res.json());
      const [capture] = await spaceDb.db
        .select({ resultDocumentId: captureEvents.resultDocumentId })
        .from(captureEvents)
        .where(eq(captureEvents.id, json.captureEventId));
      const [snap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(
          eq(documentSnapshots.documentId, capture?.resultDocumentId ?? ""),
        );
      const match =
        /^Before !\[Chart\]\(almetia-media:([0-9a-f-]+)\) and !\[Side\]\(almetia-media:([0-9a-f-]+)\) after\.$/.exec(
          snap?.markdownContent ?? "",
        );
      expect(match).not.toBeNull();
      expect(match?.[1]).not.toBe(match?.[2]);
    }
  });

  test("persists distinct media hashes for overlapping percent-encoded Content-IDs regardless of image order", async () => {
    const buildPng = (fill: number): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(4, 0);
      ihdr.writeUInt32BE(4, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), fill);
      for (let y = 0; y < 4; y += 1) {
        rawScanlines[y * (1 + 4 * 3)] = 0;
      }
      const idat = deflateSync(rawScanlines);
      const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
        return Buffer.concat([len, typeAndData, crcBuf]);
      };
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", idat),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };
    const encodedPng = buildPng(0x13);
    const plusPng = buildPng(0x97);
    const encodedSha = createHash("sha256").update(encodedPng).digest("hex");
    const plusSha = createHash("sha256").update(plusPng).digest("hex");

    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
        id: emailId,
        from: "pct-cid@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Overlapping Percent CID",
        html: '<p>First <img src="cid:chart%252Bv1@example.test" alt="Encoded"> then <img src="cid:chart%2Bv1@example.test" alt="Plus"> end.</p>',
        text: null,
        message_id: `<${emailId}@research.example>`,
        attachments: [
          {
            id: "att_enc",
            filename: "encoded.png",
            content_id: "<chart%2Bv1@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            content: encodedPng.toString("base64"),
          },
          {
            id: "att_plus",
            filename: "plus.png",
            content_id: "<chart+v1@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            content: plusPng.toString("base64"),
          },
        ],
      }),
      mediaStorage: {
        uploadObject: async () => ({ ok: true as const }),
        deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "evt_b07_pct_cid_order",
        from: "pct-cid@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Overlapping Percent CID",
      },
    });
    const res = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(body, "msg_b07_pct_cid_order", nowSec),
      body,
    });
    expect(res.status).toBe(200);

    const json = z
      .object({ captureEventId: z.string() })
      .parse(await res.json());
    const [capture] = await spaceDb.db
      .select({ resultDocumentId: captureEvents.resultDocumentId })
      .from(captureEvents)
      .where(eq(captureEvents.id, json.captureEventId));
    const [snap] = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.documentId, capture?.resultDocumentId ?? ""));
    const match =
      /^First !\[Encoded\]\(almetia-media:([0-9a-f-]+)\) then !\[Plus\]\(almetia-media:([0-9a-f-]+)\) end\.$/.exec(
        snap?.markdownContent ?? "",
      );
    expect(match).not.toBeNull();
    const firstId = match?.[1] ?? "";
    const secondId = match?.[2] ?? "";
    expect(firstId).not.toBe(secondId);

    const [firstMedia] = await spaceDb.db
      .select({ contentHash: documentMedia.contentHash })
      .from(documentMedia)
      .where(eq(documentMedia.id, firstId));
    const [secondMedia] = await spaceDb.db
      .select({ contentHash: documentMedia.contentHash })
      .from(documentMedia)
      .where(eq(documentMedia.id, secondId));
    expect(firstMedia?.contentHash).toBe(encodedSha);
    expect(secondMedia?.contentHash).toBe(plusSha);
  });

  test("preserves initial MIME type for extensionless document attachments when fetched metadata has blank content_type", async () => {
    const app = createInboundWebhookApp(spaceDb, {
      webhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId): Promise<ResendReceivedEmail> => ({
        id: emailId,
        from: "blank-mime@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Extensionless Report Blank Fetched MIME",
        html: "<p>Attached report and note.</p>",
        text: null,
        message_id: `<${emailId}@research.example>`,
        attachments: [
          {
            id: "att_report",
            filename: "report",
            content_type: "text/plain",
            content: Buffer.from(
              "Extensionless plain text report body.",
              "utf8",
            ).toString("base64"),
          },
          {
            id: "att_note",
            filename: "note.md",
            content_type: "text/markdown",
          },
        ],
      }),
      fetchEmailAttachments: async () => [
        {
          id: "att_report",
          filename: "report",
          content_type: "   ",
          download_url: "https://files.example.test/report",
        },
        {
          id: "att_note",
          filename: "note.md",
          content_type: "text/markdown",
          download_url: "https://files.example.test/note.md",
        },
      ],
      downloadAttachmentBytes: async (url) => {
        if (url.endsWith("note.md")) {
          return Buffer.from("# Companion note\n\nSecond file.", "utf8");
        }
        throw new Error(`Unexpected download: ${url}`);
      },
      mediaStorage: {
        uploadObject: async () => ({ ok: true as const }),
        deleteObject: async () => ({ ok: true as const, alreadyAbsent: false }),
      },
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "evt_b07_blank_mime_report",
        from: "blank-mime@research.example",
        to: [`${inboxSlug}@inbox.almetia.com`],
        subject: "Extensionless Report Blank Fetched MIME",
      },
    });
    const res = await app.request("/resend/inbound", {
      method: "POST",
      headers: signSvix(body, "msg_b07_blank_mime_report", nowSec),
      body,
    });
    expect(res.status).toBe(200);

    const payload = z
      .object({
        attachmentsExtracted: z.number(),
        attachmentsSkipped: z.number(),
      })
      .parse(await res.json());
    expect(payload.attachmentsExtracted).toBe(2);
    expect(payload.attachmentsSkipped).toBe(0);
  });

  test("requests html_format=cid from Resend Receiving API so live inline CID images are rehosted", async () => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), 0x44);
    for (let y = 0; y < 4; y += 1) {
      rawScanlines[y * (1 + 4 * 3)] = 0;
    }
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const heroPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(rawScanlines)),
      chunk("IEND", Buffer.alloc(0)),
    ]);

    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    Reflect.set(
      globalThis,
      "fetch",
      async (input: string | URL | Request): Promise<Response> => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        requestedUrls.push(url);
        const parsedUrl = new URL(url);
        if (parsedUrl.pathname.endsWith("/attachments")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "att_hero",
                  filename: "hero.png",
                  content_id: "<hero@example.test>",
                  content_disposition: "inline",
                  content_type: "image/png",
                  download_url: "https://files.example.test/hero.png",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const wantsCid = parsedUrl.searchParams.get("html_format") === "cid";
        const html = wantsCid
          ? '<p>See figure:</p><img src="cid:hero@example.test" alt="Hero Chart">'
          : `<p>See figure:</p><img src="data:image/png;base64,${heroPng.toString("base64")}" alt="Hero Chart">`;
        return new Response(
          JSON.stringify({
            id: "evt_b07_html_format_cid",
            from: "cid-live@research.example",
            to: [`${inboxSlug}@inbox.almetia.com`],
            subject: "Live Resend CID Format",
            html,
            text: null,
            message_id: "<evt_b07_html_format_cid@research.example>",
            attachments: [
              {
                id: "att_hero",
                filename: "hero.png",
                content_id: "<hero@example.test>",
                content_disposition: "inline",
                content_type: "image/png",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    try {
      const app = createInboundWebhookApp(spaceDb, {
        webhookSecret: SVIX_SECRET,
        resendApiKey: "re_test_html_format_cid",
        downloadAttachmentBytes: async () => heroPng,
        mediaStorage: {
          uploadObject: async () => ({ ok: true as const }),
          deleteObject: async () => ({
            ok: true as const,
            alreadyAbsent: false,
          }),
        },
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const body = JSON.stringify({
        type: "email.received",
        data: {
          email_id: "evt_b07_html_format_cid",
          from: "cid-live@research.example",
          to: [`${inboxSlug}@inbox.almetia.com`],
          subject: "Live Resend CID Format",
        },
      });
      const res = await app.request("/resend/inbound", {
        method: "POST",
        headers: signSvix(body, "msg_b07_html_format_cid", nowSec),
        body,
      });
      expect(res.status).toBe(200);
      expect(requestedUrls[0]).toBe(
        "https://api.resend.com/emails/receiving/evt_b07_html_format_cid?html_format=cid",
      );

      const json = z
        .object({ captureEventId: z.string() })
        .parse(await res.json());
      const [capture] = await spaceDb.db
        .select({ resultDocumentId: captureEvents.resultDocumentId })
        .from(captureEvents)
        .where(eq(captureEvents.id, json.captureEventId));
      const [snap] = await spaceDb.db
        .select({ markdownContent: documentSnapshots.markdownContent })
        .from(documentSnapshots)
        .where(
          eq(documentSnapshots.documentId, capture?.resultDocumentId ?? ""),
        );
      expect(snap?.markdownContent).toMatch(
        /!\[Hero Chart\]\(almetia-media:[0-9a-f-]+\)/,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
