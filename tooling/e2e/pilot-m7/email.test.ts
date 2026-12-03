import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import { createApiApp } from "../../../apps/api/src/app";
import type { FetchLike } from "../../../apps/api/src/auth/jwks";
import {
  extractEmailAttachment,
  extractInboxRecipientFromRecipients,
  matchesEmailAllowlist,
} from "../../../packages/connectors/src/index";
import {
  bootSpaceDb,
  captureEvents,
  documents,
  documentSnapshots,
  projectItems,
  projects,
  type SpaceDb,
  spaces,
} from "../../../packages/db/src/index";
import {
  buildEmailImportBatchWithAttachments,
  downloadAttachmentBytesGuarded,
} from "../../../packages/domain-ingestion/src/index";
import { createInMemoryJobTransport } from "../../../packages/jobs/src/dispatch";
import { and, eq, isNull } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_1 = "b24e1111-1111-4111-8111-111111111111";
const USER_2 = "b24e2222-2222-4222-8222-222222222222";
const SVIX_SECRET = `whsec_${Buffer.from("b24-e2e-svix-secret-32-bytes-key", "utf8").toString("base64")}`;

function signSvix(
  rawBody: string,
  svixId: string,
  timestampSec: number,
): Record<string, string> {
  const key = Buffer.from(SVIX_SECRET.replace(/^whsec_/, ""), "base64");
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

function buildMinimalPdf(text: string): Uint8Array {
  const escaped = text.replace(/([()\\])/g, "\\$1");
  const stream = `BT /F1 12 Tf (${escaped}) Tj ET`;
  const pdf = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj",
    `4 0 obj << /Length ${String(stream.length)} >> stream\n${stream}\nendstream endobj`,
    "%%EOF",
  ].join("\n");
  return new Uint8Array(Buffer.from(pdf, "utf8"));
}

function buildMinimalEpub(title: string, paragraph: string): Uint8Array {
  const entries = [
    {
      name: "META-INF/container.xml",
      data: Buffer.from(
        `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
        "utf8",
      ),
    },
    {
      name: "OEBPS/content.opf",
      data: Buffer.from(
        `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>Alan Turing</dc:creator></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`,
        "utf8",
      ),
    },
    {
      name: "OEBPS/ch1.xhtml",
      data: Buffer.from(
        `<html><body><h1>${title}</h1><p>${paragraph}</p></body></html>`,
        "utf8",
      ),
    },
  ];
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.byteLength, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.byteLength, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, compressed);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, centralBuf, eocd]));
}

describe("Pilot M7 B24 Email Capture E2E", () => {
  let spaceDb: SpaceDb;
  let space1Id = "";
  let space2Id = "";
  let inboxSlug1 = "";
  let jwt1 = "";
  let jwt2 = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      delete from auth.users where id in (${USER_1}, ${USER_2})
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${USER_1}, 'b24-e2e-1@almetia.test'),
        (${USER_2}, 'b24-e2e-2@almetia.test')
    `;

    const [s1] = await spaceDb.db
      .select({ id: spaces.id, inboxSlug: spaces.inboxSlug })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_1));
    const [s2] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_2));
    if (s1 === undefined || s2 === undefined) {
      throw new Error("Expected Spaces for B24 E2E users");
    }
    space1Id = s1.id;
    inboxSlug1 = s1.inboxSlug;
    space2Id = s2.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b24-e2e-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    jwt1 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b24-e2e-k1" })
      .setSubject(USER_1)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
    jwt2 = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b24-e2e-k1" })
      .setSubject(USER_2)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${USER_1}, ${USER_2})
    `;
    await spaceDb.close();
  });

  test("[criterion:B24-SQL-1] [control:b24-sql-alias] enforces Space-scoped email_alias uniqueness, soft-delete reuse, cross-Space reuse, and export/restore fidelity", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test/b24", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      resendWebhookSecret: SVIX_SECRET,
    });

    const createRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "B24 Primary Research",
        emailAlias: "research",
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      project: { id: string; emailAlias: string | null };
    };
    expect(created.project.emailAlias).toBe("research");

    const dupRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "B24 Duplicate Alias",
        emailAlias: "research",
      }),
    });
    expect(dupRes.status).toBe(409);

    const otherSpaceRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt2}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Space 2 Research",
        emailAlias: "research",
      }),
    });
    expect(otherSpaceRes.status).toBe(200);
    expect(space2Id).toBeTruthy();

    const exportRes = await app.request("/v1/export", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(exportRes.status).toBe(200);
    const bundle = (await exportRes.json()) as {
      manifest: {
        projects: { id: string; emailAlias?: string | null }[];
      };
    };
    const exportedProj = bundle.manifest.projects.find(
      (p) => p.id === created.project.id,
    );
    expect(exportedProj?.emailAlias).toBe("research");

    await app.request("/v1/projects", {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: created.project.id }),
    });

    const restoreRes = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ manifest: bundle.manifest }),
    });
    expect(restoreRes.status).toBe(200);

    const [restoredRow] = await spaceDb.db
      .select({ emailAlias: projects.emailAlias })
      .from(projects)
      .where(
        and(
          eq(projects.spaceId, space1Id),
          eq(projects.id, created.project.id),
        ),
      );
    expect(restoredRow?.emailAlias).toBe("research");

    const createSecondRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "B24 Secondary Research",
        emailAlias: "secondary",
      }),
    });
    expect(createSecondRes.status).toBe(200);
    const secondCreated = (await createSecondRes.json()) as {
      project: { id: string; emailAlias: string | null };
    };

    const preSwapExportRes = await app.request("/v1/export", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(preSwapExportRes.status).toBe(200);
    const preSwapBundle = (await preSwapExportRes.json()) as {
      manifest: {
        projects: { id: string; emailAlias?: string | null }[];
      };
    };

    await app.request("/v1/projects", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: created.project.id, emailAlias: null }),
    });
    await app.request("/v1/projects", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: secondCreated.project.id,
        emailAlias: "research",
      }),
    });
    await app.request("/v1/projects", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: created.project.id,
        emailAlias: "secondary",
      }),
    });

    const swapRestoreRes = await app.request("/v1/export/restore", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ manifest: preSwapBundle.manifest }),
    });
    expect(swapRestoreRes.status).toBe(200);

    const postSwapRows = await spaceDb.db
      .select({ id: projects.id, emailAlias: projects.emailAlias })
      .from(projects)
      .where(eq(projects.spaceId, space1Id));
    expect(
      postSwapRows.find((r) => r.id === created.project.id)?.emailAlias,
    ).toBe("research");
    expect(
      postSwapRows.find((r) => r.id === secondCreated.project.id)?.emailAlias,
    ).toBe("secondary");
  });

  test("[criterion:B24-RULES-1] [criterion:B24-ATTACH-1] [prop:b24-email-allowlist] [prop:b24-email-project-alias] [prop:b24-email-attachments] [control:b24-allowlist-alias] [control:b24-attachments-ssrf] enforces allowlist, routes +alias with PDF/EPUB/MD extraction, and blocks SSRF", async () => {
    expect(
      matchesEmailAllowlist('"trusted@example.com" <attacker@evil.test>', [
        "trusted@example.com",
      ]),
    ).toBe(false);
    expect(
      extractInboxRecipientFromRecipients(
        `${inboxSlug1}+research@inbox.almetia.com`,
      ),
    ).toEqual({ inboxSlug: inboxSlug1, projectAlias: "research" });

    const samplePdf = buildMinimalPdf("Deterministic PDF briefing body.");
    const sampleEpub = buildMinimalEpub(
      "Computability Notes",
      "Universal machines read symbolic tapes.",
    );
    const directExtract = extractEmailAttachment({
      filename: "sample.pdf",
      contentType: "application/pdf",
      bytes: samplePdf,
    });
    expect(directExtract.ok).toBe(true);
    expect(typeof buildEmailImportBatchWithAttachments).toBe("function");

    await expect(
      downloadAttachmentBytesGuarded("http://example.com/file.pdf"),
    ).rejects.toThrow();
    await expect(
      downloadAttachmentBytesGuarded("https://127.0.0.1/file.pdf"),
    ).rejects.toThrow();

    const fetchedBodies: string[] = [];
    const fetchedAttachments: string[] = [];

    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test/b24", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      resendWebhookSecret: SVIX_SECRET,
      fetchReceivedEmail: async (emailId) => {
        fetchedBodies.push(emailId);
        return {
          id: emailId,
          from: '"Trusted Research" <briefings@trusted.example>',
          to: [
            emailId === "b24_e2e_ok"
              ? `${inboxSlug1}+research@inbox.almetia.com`
              : `${inboxSlug1}+unknown-proj@inbox.almetia.com`,
          ],
          subject:
            emailId === "b24_e2e_ok"
              ? "B24 Full Packet"
              : "B24 Unknown Alias Packet",
          html: "<p>Main email body paragraph for B24 verification.</p>",
          message_id: `<${emailId}@trusted.example>`,
        };
      },
      fetchEmailAttachments: async (emailId) => {
        fetchedAttachments.push(emailId);
        if (emailId !== "b24_e2e_ok") return [];
        return [
          {
            id: "att_pdf",
            filename: "briefing.pdf",
            content_type: "application/pdf",
            download_url: "https://cdn.trusted.example/briefing.pdf",
          },
          {
            id: "att_epub",
            filename: "monograph.epub",
            content_type: "application/epub+zip",
            download_url: "https://cdn.trusted.example/monograph.epub",
          },
          {
            id: "att_md",
            filename: "appendix.md",
            content_type: "text/markdown",
            download_url: "https://cdn.trusted.example/appendix.md",
          },
          {
            id: "att_bad",
            filename: "corrupt.pdf",
            content_type: "application/pdf",
            download_url: "https://cdn.trusted.example/corrupt.pdf",
          },
          {
            id: "att_img",
            filename: "pixel.png",
            content_type: "image/png",
            download_url: "https://cdn.trusted.example/pixel.png",
          },
        ];
      },
      downloadAttachmentBytes: async (url) => {
        if (url.endsWith("briefing.pdf")) return samplePdf;
        if (url.endsWith("monograph.epub")) return sampleEpub;
        if (url.endsWith("appendix.md")) {
          return new Uint8Array(
            Buffer.from("# Appendix\n\nStructured markdown notes.", "utf8"),
          );
        }
        return new Uint8Array(Buffer.from("not-valid-pdf"));
      },
    });

    const settingsRes = await app.request("/v1/space/settings", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${jwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        emailAllowlist: ["@trusted.example"],
      }),
    });
    expect(settingsRes.status).toBe(200);

    const meRes = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwt1}` },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as {
      settings: { emailAllowlist: string[] };
    };
    expect(meJson.settings.emailAllowlist).toEqual(["@trusted.example"]);

    const nowSec = Math.floor(Date.now() / 1000);
    const blockedRaw = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "b24_e2e_blocked",
        from: '"briefings@trusted.example" <spam@evil.test>',
        to: [`${inboxSlug1}+research@inbox.almetia.com`],
        subject: "Blocked Spam",
        attachments: [],
      },
    });
    const blockedRes = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(blockedRaw, "svix_b24_blocked", nowSec),
      body: blockedRaw,
    });
    expect(blockedRes.status).toBe(200);
    const blockedJson = (await blockedRes.json()) as {
      ignored: boolean;
      reason: string;
      captureEventId: string;
    };
    expect(blockedJson.ignored).toBe(true);
    expect(blockedJson.reason).toBe("sender_not_allowed");
    expect(fetchedBodies).toEqual([]);
    expect(fetchedAttachments).toEqual([]);

    const [discardedRow] = await spaceDb.db
      .select({ state: captureEvents.state })
      .from(captureEvents)
      .where(eq(captureEvents.id, blockedJson.captureEventId));
    expect(discardedRow?.state).toBe("discarded");

    const okRaw = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "b24_e2e_ok",
        from: '"Trusted Research" <briefings@trusted.example>',
        to: [`${inboxSlug1}+research@inbox.almetia.com`],
        subject: "B24 Full Packet",
        attachments: [
          {
            id: "att_pdf",
            filename: "briefing.pdf",
            content_type: "application/pdf",
          },
        ],
      },
    });
    const okRes = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(okRaw, "svix_b24_ok", nowSec),
      body: okRaw,
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      documentsCreated: number;
      attachmentsExtracted: number;
      attachmentsSkipped: number;
      projectId: string | null;
      resolvedToInbox: boolean;
    };
    expect(okJson.documentsCreated).toBe(4);
    expect(okJson.attachmentsExtracted).toBe(3);
    expect(okJson.attachmentsSkipped).toBe(2);
    expect(okJson.projectId).not.toBeNull();
    expect(okJson.resolvedToInbox).toBe(false);

    const spaceDocs = await spaceDb.db
      .select({
        id: documents.id,
        kind: documents.kind,
        readingStatus: documents.readingStatus,
        brainStatus: documents.brainStatus,
        fetchStatus: documents.fetchStatus,
      })
      .from(documents)
      .where(and(eq(documents.spaceId, space1Id), isNull(documents.deletedAt)));
    expect(spaceDocs).toHaveLength(4);
    expect(spaceDocs.map((d) => d.kind).sort()).toEqual([
      "epub",
      "newsletter",
      "pdf",
      "web",
    ]);
    for (const doc of spaceDocs) {
      expect(doc.readingStatus).toBe("inbox");
      expect(doc.brainStatus).toBe("none");
      expect(doc.fetchStatus).toBe("ready");
    }

    const snaps = await spaceDb.db
      .select({ markdownContent: documentSnapshots.markdownContent })
      .from(documentSnapshots)
      .where(eq(documentSnapshots.spaceId, space1Id));
    expect(snaps).toHaveLength(4);
    expect(snaps.every((s) => s.markdownContent.trim().length > 0)).toBe(true);

    const attachedItems = await spaceDb.db
      .select({ documentId: projectItems.documentId })
      .from(projectItems)
      .where(
        and(
          eq(projectItems.spaceId, space1Id),
          eq(projectItems.projectId, okJson.projectId ?? ""),
          isNull(projectItems.deletedAt),
        ),
      );
    expect(attachedItems).toHaveLength(4);

    const unknownRaw = JSON.stringify({
      type: "email.received",
      data: {
        email_id: "b24_e2e_unknown_alias",
        from: "briefings@trusted.example",
        to: [`${inboxSlug1}+unknown-proj@inbox.almetia.com`],
        subject: "B24 Unknown Alias Packet",
        attachments: [],
      },
    });
    const unknownRes = await app.request("/webhooks/resend/inbound", {
      method: "POST",
      headers: signSvix(unknownRaw, "svix_b24_unknown", nowSec),
      body: unknownRaw,
    });
    expect(unknownRes.status).toBe(200);
    const unknownJson = (await unknownRes.json()) as {
      projectId: string | null;
      resolvedToInbox: boolean;
    };
    expect(unknownJson.projectId).toBeNull();
    expect(unknownJson.resolvedToInbox).toBe(true);
  });

  test("[criterion:B24-UI-1] [control:b24-portal-email-ui] Portal allowlist and Project alias cards stay on @almetia/ui over /trpc with 0 raw controls", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const allowlistSrc = readFileSync(
      resolve(
        repoRoot,
        "apps/app/src/components/import/email-allowlist-card.tsx",
      ),
      "utf8",
    );
    const aliasSrc = readFileSync(
      resolve(
        repoRoot,
        "apps/app/src/components/projects/project-email-alias-card.tsx",
      ),
      "utf8",
    );
    for (const src of [allowlistSrc, aliasSrc]) {
      expect(src).toContain('from "@almetia/ui"');
      expect(src).not.toMatch(/<(?:button|input|select|textarea)\b/);
      expect(src).not.toContain("/v1/");
    }
  });
});
