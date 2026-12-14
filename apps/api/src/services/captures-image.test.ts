import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { crc32 } from "node:zlib";
import {
  bootSpaceDb,
  chunks,
  documentMedia,
  documentMediaLinks,
  documentSnapshots,
  documents,
  projectItems,
  projects,
  type SpaceDb,
  withSpaceTransaction,
} from "@almetia/db";
import { ImageCaptureInputSchema } from "@almetia/schemas";
import { and, eq, isNull } from "drizzle-orm";
import type { SpacePrincipal } from "../auth/jwks";
import { captureImageDocument } from "./captures";
import { finalizeMediaUpload, reserveMediaUpload } from "./media";

function u32BE(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function pngChunk(type: string, data: readonly number[]): number[] {
  const typeAndData = [...ascii(type), ...data];
  return [
    ...u32BE(data.length),
    ...typeAndData,
    ...u32BE(crc32(Uint8Array.from(typeAndData)) >>> 0),
  ];
}

function makeValidPng(width: number, height: number, tag: number): Uint8Array {
  const ihdr = [...u32BE(width), ...u32BE(height), 8, 2, 0, 0, 0];
  const idat = [0x78, 0x9c, 0x63, tag & 0xff, 0x00, 0x00, 0x02, 0x00, 0x01];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", ihdr),
    ...pngChunk("IDAT", idat),
    ...pngChunk("IEND", []),
  ]);
}

function makeOwnerPrincipal(userId: string, spaceId: string): SpacePrincipal {
  return {
    kind: "jwt",
    userId,
    spaceId,
    scopes: ["documents:write", "projects:write"],
    plan: "trial",
    trialEndsAt: new Date(Date.now() + 7 * 86_400_000),
  };
}

const DATABASE_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

describe("B14 image Document capture service [control:b14-image-capture]", () => {
  let spaceDb: SpaceDb;
  const createdUserIds: string[] = [];
  const createdStorageKeys: string[] = [];

  beforeAll(() => {
    spaceDb = bootSpaceDb({ connectionString: DATABASE_URL, max: 6 });
  });

  afterAll(async () => {
    if (createdStorageKeys.length > 0) {
      await spaceDb.client`
        delete from private.document_media_purge_queue
        where storage_key = any(${createdStorageKeys}::text[])
      `;
    }
    for (const userId of createdUserIds) {
      await spaceDb.client`delete from auth.users where id = ${userId}::uuid`;
    }
    await spaceDb.close();
  });

  async function seedSpace(label: string) {
    const userId = randomUUID();
    createdUserIds.push(userId);
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${userId}::uuid, ${`b14-img-${label}-${userId}@almetia.test`})
    `;
    const rows = await spaceDb.client<{ readonly id: string }[]>`
      select id from public.spaces where owner_id = ${userId}::uuid limit 1
    `;
    const spaceId = rows[0]?.id;
    if (spaceId === undefined) {
      throw new Error("Expected trigger-created Space");
    }
    return {
      userId,
      spaceId,
      principal: makeOwnerPrincipal(userId, spaceId),
    };
  }

  async function createReadyShareMedia(
    principal: SpacePrincipal,
    tag: number,
  ): Promise<string> {
    const bytes = makeValidPng(640, 480, tag);
    const storageDeps = {
      supabaseUrl: "http://storage.local",
      supabaseServiceRoleKey: "service-key",
      fetchFn: async (input: Parameters<typeof fetch>[0]) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/object/upload/sign/")) {
          return new Response(
            JSON.stringify({
              url: "/object/upload/sign/document-media/key?token=tok",
              token: "tok",
            }),
            { status: 200 },
          );
        }
        return new Response(new Uint8Array(bytes), { status: 200 });
      },
    };
    const reserved = await reserveMediaUpload(
      spaceDb,
      principal,
      {
        mimeType: "image/png",
        byteSize: bytes.byteLength,
        origin: "share",
      },
      storageDeps,
    );
    if (reserved.kind !== "ok") {
      throw new Error(`Reserve failed: ${reserved.kind}`);
    }
    createdStorageKeys.push(reserved.value.storageKey);
    const finalized = await finalizeMediaUpload(
      spaceDb,
      principal,
      { mediaId: reserved.value.mediaId },
      storageDeps,
    );
    if (finalized.kind !== "ok") {
      throw new Error(`Finalize failed: ${finalized.kind}`);
    }
    return finalized.value.media.id;
  }

  test("creates kind=image Document with Snapshot, clears media TTL, links Project, enforces idempotency, and blocks cross-tenant media [criterion:B14-IMAGE-1]", async () => {
    const tenantA = await seedSpace("a");
    const tenantB = await seedSpace("b");
    const mediaA = await createReadyShareMedia(tenantA.principal, 1);
    const mediaB = await createReadyShareMedia(tenantB.principal, 2);

    const projectA = await withSpaceTransaction(
      spaceDb,
      { userId: tenantA.userId, role: "authenticated" },
      async (tx) => {
        const [row] = await tx
          .insert(projects)
          .values({
            spaceId: tenantA.spaceId,
            name: "Visual Notes",
            descriptionMarkdown: "",
          })
          .returning({ id: projects.id });
        if (row === undefined) throw new Error("Failed to insert Project");
        return row.id;
      },
    );

    const first = await captureImageDocument(
      spaceDb,
      tenantA.principal,
      ImageCaptureInputSchema.parse({
        mediaId: mediaA,
        title: "Architecture Sketch",
        caption: "Whiteboard [notes]\nKey feedback loop.",
        projectId: projectA,
        idempotencyKey: "ios-img-capture-1",
      }),
    );
    expect(first.kind).toBe("ok");
    if (first.kind !== "ok") return;
    expect(first.result.duplicate).toBe(false);
    expect(first.result.resolvedToInbox).toBe(false);

    await withSpaceTransaction(
      spaceDb,
      { userId: tenantA.userId, role: "authenticated" },
      async (tx) => {
        const [doc] = await tx
          .select()
          .from(documents)
          .where(eq(documents.id, first.result.documentId));
        expect(doc?.kind).toBe("image");
        expect(doc?.title).toBe("Architecture Sketch");
        expect(doc?.readingStatus).toBe("inbox");
        expect(doc?.brainStatus).toBe("none");
        expect(doc?.fetchStatus).toBe("ready");

        const [snap] = await tx
          .select()
          .from(documentSnapshots)
          .where(eq(documentSnapshots.id, first.result.snapshotId));
        expect(snap?.markdownContent).toBe(
          `![](almetia-media:${mediaA})\n\nWhiteboard [notes]\nKey feedback loop.`,
        );

        const links = await tx
          .select()
          .from(documentMediaLinks)
          .where(
            and(
              eq(documentMediaLinks.documentId, first.result.documentId),
              eq(documentMediaLinks.mediaId, mediaA),
            ),
          );
        expect(links.length).toBe(1);

        const [mediaRow] = await tx
          .select()
          .from(documentMedia)
          .where(eq(documentMedia.id, mediaA));
        expect(mediaRow?.expiresAt).toBeNull();

        const memberships = await tx
          .select()
          .from(projectItems)
          .where(
            and(
              eq(projectItems.projectId, projectA),
              eq(projectItems.documentId, first.result.documentId),
            ),
          );
        expect(memberships.length).toBe(1);
      },
    );

    const replay = await captureImageDocument(
      spaceDb,
      tenantA.principal,
      ImageCaptureInputSchema.parse({
        mediaId: mediaA,
        title: "Architecture Sketch",
        caption: "Whiteboard [notes]\nKey feedback loop.",
        projectId: projectA,
        idempotencyKey: "ios-img-capture-1",
      }),
    );
    expect(replay.kind).toBe("ok");
    if (replay.kind === "ok") {
      expect(replay.result.duplicate).toBe(true);
      expect(replay.result.documentId).toBe(first.result.documentId);
      expect(replay.result.snapshotId).toBe(first.result.snapshotId);
    }

    const conflict = await captureImageDocument(
      spaceDb,
      tenantA.principal,
      ImageCaptureInputSchema.parse({
        mediaId: mediaA,
        title: "Different Title",
        idempotencyKey: "ios-img-capture-1",
      }),
    );
    expect(conflict.kind).toBe("conflict");

    const foreignMedia = await captureImageDocument(
      spaceDb,
      tenantA.principal,
      ImageCaptureInputSchema.parse({
        mediaId: mediaB,
        idempotencyKey: "ios-img-foreign-1",
      }),
    );
    expect(foreignMedia.kind).toBe("bad_request");

    const missingProjectId = randomUUID();
    const strictMissing = await captureImageDocument(
      spaceDb,
      tenantA.principal,
      ImageCaptureInputSchema.parse({
        mediaId: mediaA,
        projectId: missingProjectId,
        fallbackToInbox: false,
        idempotencyKey: "ios-img-strict-missing",
      }),
    );
    expect(strictMissing.kind).toBe("not_found");

    const fallbackMissing = await captureImageDocument(
      spaceDb,
      tenantA.principal,
      ImageCaptureInputSchema.parse({
        mediaId: mediaA,
        projectId: missingProjectId,
        fallbackToInbox: true,
        idempotencyKey: "ios-img-fallback-missing",
      }),
    );
    expect(fallbackMissing.kind).toBe("ok");
    if (fallbackMissing.kind === "ok") {
      expect(fallbackMissing.result.resolvedToInbox).toBe(true);
    }
  });

  test("persists a 1536-dim title_embedding and indexes caption-only text in body chunks, writing null when embedding fails [control:snapshot-chunks-replace]", async () => {
    const tenant = await seedSpace("embed");
    const embeddedMedia = await createReadyShareMedia(tenant.principal, 7);
    const failedMedia = await createReadyShareMedia(tenant.principal, 8);
    const caption = "Kanban sketch of the overlap chunker rollout";
    const embedCalls: string[][] = [];

    const embedded = await captureImageDocument(
      spaceDb,
      tenant.principal,
      ImageCaptureInputSchema.parse({ mediaId: embeddedMedia, caption }),
      {
        embedTexts: async (texts) => {
          embedCalls.push([...texts]);
          return texts.map((_, index) =>
            Array.from({ length: 1536 }, () => index + 1),
          );
        },
      },
    );
    const failed = await captureImageDocument(
      spaceDb,
      tenant.principal,
      ImageCaptureInputSchema.parse({ mediaId: failedMedia, caption }),
      { embedTexts: async (texts) => texts.map(() => []) },
    );
    if (embedded.kind !== "ok" || failed.kind !== "ok") {
      throw new Error("Expected both image captures to succeed");
    }

    expect(embedCalls.flat()).toContain(caption);
    await withSpaceTransaction(
      spaceDb,
      { userId: tenant.userId, role: "authenticated" },
      async (tx) => {
        const docs = await tx
          .select({
            id: documents.id,
            titleEmbedding: documents.titleEmbedding,
          })
          .from(documents)
          .where(eq(documents.spaceId, tenant.spaceId));
        const embeddedDoc = docs.find(
          (row) => row.id === embedded.result.documentId,
        );
        const failedDoc = docs.find(
          (row) => row.id === failed.result.documentId,
        );
        expect(embeddedDoc?.titleEmbedding).toHaveLength(1536);
        expect(failedDoc).toBeDefined();
        expect(failedDoc?.titleEmbedding).toBeNull();

        for (const documentId of [
          embedded.result.documentId,
          failed.result.documentId,
        ]) {
          const body = await tx
            .select({ content: chunks.content, embedding: chunks.embedding })
            .from(chunks)
            .where(
              and(
                eq(chunks.documentId, documentId),
                isNull(chunks.highlightId),
                isNull(chunks.noteId),
                isNull(chunks.deletedAt),
              ),
            );
          expect(body).toHaveLength(1);
          expect(body[0]?.content).toContain(caption);
        }
      },
    );
  });

  test("splits NOT VALID add, VALIDATE CONSTRAINT, and constraint swap across separate migration transactions so validation never holds AccessExclusiveLock [criterion:B14-IMAGE-1]", () => {
    const migrationsDir = path.resolve(
      import.meta.dir,
      "../../../../packages/supabase/supabase/migrations",
    );
    const addSql = readFileSync(
      path.join(migrationsDir, "20261215000000_b14_document_image_kind.sql"),
      "utf8",
    ).toLowerCase();
    const validateSql = readFileSync(
      path.join(
        migrationsDir,
        "20261215000001_b14_document_image_kind_validate.sql",
      ),
      "utf8",
    ).toLowerCase();
    const swapSql = readFileSync(
      path.join(
        migrationsDir,
        "20261215000002_b14_document_image_kind_swap.sql",
      ),
      "utf8",
    ).toLowerCase();

    expect(addSql).toContain("not valid");
    expect(addSql).not.toContain("validate constraint");
    expect(addSql).not.toContain("drop constraint");

    expect(validateSql).toContain(
      "validate constraint documents_kind_check_next",
    );
    expect(validateSql).not.toContain("add constraint");
    expect(validateSql).not.toContain("drop constraint");
    expect(validateSql).not.toContain("rename constraint");

    expect(swapSql).toContain("drop constraint documents_kind_check");
    expect(swapSql).toContain(
      "rename constraint documents_kind_check_next to documents_kind_check",
    );
  });
});
