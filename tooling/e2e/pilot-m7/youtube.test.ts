import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { Layer } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../../../apps/api/src/app";
import type { FetchLike } from "../../../apps/api/src/auth/jwks";
import { executeCacheDocumentUrl } from "../../../apps/tasks/src/trigger/documents";
import { parseTranscript } from "../../../packages/connectors/src/index";
import {
  bootSpaceDb,
  chunks,
  documents,
  documentSnapshots,
  type SpaceDb,
  spaces,
} from "../../../packages/db/src/index";
import { FakeAiLayer } from "../../../packages/domain-ai/src/index";
import {
  buildYouTubeOEmbedUrl,
  canonicalizeUrl,
  canonicalizeYouTubeUrl,
  fetchYouTubeOEmbed,
  WebFetchService,
} from "../../../packages/domain-ingestion/src/index";
import { createInMemoryJobTransport } from "../../../packages/jobs/src/dispatch";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const USER_1 = "e2600001-1111-4111-8111-111111111111";

describe("M7 B26 YouTube Metadata and Transcripts E2E", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let jwt = "";
  let jwksFetch: FetchLike;

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      delete from auth.users where id = ${USER_1}::uuid
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_1}::uuid, 'pilot-m7-b26@almetia.test')
    `;
    const [space] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_1));
    if (space === undefined) {
      throw new Error("Expected seeded Space for B26 E2E");
    }
    spaceId = space.id;

    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(publicKey)),
      kid: "b26-e2e-key",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    jwt = await new SignJWT({
      role: "authenticated",
      email: "pilot-m7-b26@almetia.test",
    })
      .setProtectedHeader({ alg: "ES256", kid: "b26-e2e-key" })
      .setSubject(USER_1)
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(privateKey);
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id = ${USER_1}::uuid
    `;
    await spaceDb.close();
  });

  test("[criterion:B26-CANON-1] [prop:b26-youtube-canonicalize] [control:b26-youtube-canon] normalizes YouTube URL forms host-scoped and preserves non-YouTube t/list params", async () => {
    const target = "https://www.youtube.com/watch?v=M7YouTube01";
    expect(
      canonicalizeYouTubeUrl(
        "https://youtu.be/M7YouTube01?si=abc&t=45&feature=share",
      ),
    ).toBe(target);
    expect(
      canonicalizeUrl("https://m.youtube.com/watch?v=M7YouTube01&list=PL99"),
    ).toBe(target);
    expect(
      canonicalizeUrl("https://www.youtube.com/shorts/M7YouTube01?pp=1"),
    ).toBe(target);
    expect(
      canonicalizeUrl("https://www.youtube-nocookie.com/embed/M7YouTube01"),
    ).toBe(target);

    expect(
      canonicalizeUrl(
        "https://articles.example.com/archive?list=reading&t=90&si=keep",
      ),
    ).toBe("https://articles.example.com/archive?list=reading&si=keep&t=90");

    expect(() =>
      canonicalizeUrl("https://www.youtube.com/watch?v=bad"),
    ).toThrow();
    await expect(
      fetchYouTubeOEmbed("https://articles.example.com/not-youtube"),
    ).rejects.toThrow();
  });

  test("[criterion:B26-OEMBED-1] [criterion:B26-TRANSCRIPT-1] [prop:b26-youtube-oembed-ready] [prop:b26-youtube-transcript-attach] [control:b26-youtube-oembed] [control:b26-youtube-transcript] caches YouTube via pinned oEmbed to ready video with 0 timedtext calls, attaches sanitized transcripts preserving Highlight anchors, and updates only Document chunks", async () => {
    const jobTransport = createInMemoryJobTransport();
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.test", fetchFn: jwksFetch },
      jobTransport,
    });

    const saveResp = await app.request("/v1/documents/save-url", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        url: "https://youtu.be/M7YouTube02?si=track123&t=60",
      }),
    });
    expect(saveResp.status).toBe(200);
    const saved = z
      .object({
        document: z.object({
          id: z.uuid(),
          canonicalUrl: z.string(),
        }),
      })
      .parse(await saveResp.json());
    expect(saved.document.canonicalUrl).toBe(
      "https://www.youtube.com/watch?v=M7YouTube02",
    );

    const fetchedUrls: string[] = [];
    const oembedLayer = Layer.succeed(WebFetchService, {
      fetchHtml: async (url: string) => {
        fetchedUrls.push(url);
        return JSON.stringify({
          title: "Pilot M7 Systems Talk",
          author_name: "Almetia Research",
          author_url: "https://www.youtube.com/@almetiaresearch",
          thumbnail_url: "https://i.ytimg.com/vi/M7YouTube02/hqdefault.jpg",
          thumbnail_width: 480,
          thumbnail_height: 360,
        });
      },
    });

    const cached = await executeCacheDocumentUrl(
      { spaceId, documentId: saved.document.id },
      { spaceDb, webFetchLayer: oembedLayer, aiLayer: FakeAiLayer },
    );
    expect(cached.status).toBe("ready");
    expect(fetchedUrls).toEqual([
      buildYouTubeOEmbedUrl("https://www.youtube.com/watch?v=M7YouTube02"),
    ]);
    expect(fetchedUrls.some((url) => url.includes("timedtext"))).toBe(false);

    const detailBefore = await app.request(
      `/v1/documents/detail?documentId=${saved.document.id}`,
      { headers: { authorization: `Bearer ${jwt}` } },
    );
    expect(detailBefore.status).toBe(200);
    const beforeJson = z
      .object({
        document: z.object({
          kind: z.string(),
          title: z.string(),
          author: z.string().nullable(),
          fetchStatus: z.string(),
          metadata: z.record(z.string(), z.unknown()),
        }),
        snapshot: z.object({
          id: z.uuid(),
          extractedWith: z.string(),
        }),
      })
      .parse(await detailBefore.json());
    expect(beforeJson.document.kind).toBe("video");
    expect(beforeJson.document.title).toBe("Pilot M7 Systems Talk");
    expect(beforeJson.document.author).toBe("Almetia Research");
    expect(beforeJson.document.fetchStatus).toBe("ready");
    expect(beforeJson.document.metadata.provider).toBe("youtube");
    expect(beforeJson.document.metadata.hasTranscript).toBe(false);
    expect(beforeJson.snapshot.extractedWith).toBe("youtube_oembed");

    const vttInput = [
      "WEBVTT",
      "",
      "00:00:08.000 --> 00:00:14.000",
      "Permitted transcripts keep Highlight anchors intact <script>alert(1)</script>.",
    ].join("\n");
    const parsedCheck = parseTranscript({ content: vttInput, format: "vtt" });
    expect(parsedCheck.ok).toBe(true);

    const attachVtt = await app.request("/v1/documents/attach-transcript", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: saved.document.id,
        transcript: vttInput,
        format: "auto",
        source: "upload",
        filename: "talk.vtt",
      }),
    });
    expect(attachVtt.status).toBe(200);
    const vttRes = z
      .object({
        snapshotId: z.uuid(),
        format: z.literal("vtt"),
        cueCount: z.number(),
      })
      .parse(await attachVtt.json());
    expect(vttRes.snapshotId).not.toBe(beforeJson.snapshot.id);

    const createHl = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: saved.document.id,
        text: "Permitted transcripts keep Highlight anchors intact .",
        anchor: {
          snapshotId: vttRes.snapshotId,
          startOffset: 8,
          endOffset: 61,
          prefix: "[00:08] ",
          exact: "Permitted transcripts keep Highlight anchors intact .",
          suffix: "",
        },
      }),
    });
    expect(createHl.status).toBe(200);
    const createdHl = z
      .object({ highlight: z.object({ id: z.uuid() }) })
      .parse(await createHl.json());

    const attachSrt = await app.request("/v1/documents/attach-transcript", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({
        documentId: saved.document.id,
        transcript:
          "1\n00:00:08,000 --> 00:00:14,000\nPermitted transcripts keep Highlight anchors intact .\n\n2\n00:00:20,000 --> 00:00:25,000\nUpdated second cue searchable in Brain.",
        format: "srt",
        source: "paste",
      }),
    });
    expect(attachSrt.status).toBe(200);

    const snaps = await spaceDb.db
      .select({ id: documentSnapshots.id })
      .from(documentSnapshots)
      .where(
        and(
          eq(documentSnapshots.spaceId, spaceId),
          eq(documentSnapshots.documentId, saved.document.id),
          isNull(documentSnapshots.deletedAt),
        ),
      );
    expect(snaps).toHaveLength(3);

    const hlChunks = await spaceDb.db
      .select({ id: chunks.id })
      .from(chunks)
      .where(
        and(
          eq(chunks.spaceId, spaceId),
          eq(chunks.highlightId, createdHl.highlight.id),
          isNull(chunks.deletedAt),
        ),
      );
    expect(hlChunks).toHaveLength(1);

    const docChunks = await spaceDb.db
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
      docChunks.some((chunk) =>
        chunk.content.includes("Updated second cue searchable in Brain."),
      ),
    ).toBe(true);
    expect(docChunks.every((chunk) => !chunk.content.includes("<script"))).toBe(
      true,
    );

    const [docFinal] = await spaceDb.db
      .select({ metadata: documents.metadata })
      .from(documents)
      .where(eq(documents.id, saved.document.id));
    expect(docFinal?.metadata).toMatchObject({
      provider: "youtube",
      videoId: "M7YouTube02",
      hasTranscript: true,
      transcriptFormat: "srt",
      transcriptSource: "paste",
    });
  });

  test("[criterion:B26-UI-1] [control:b26-youtube-ui] Web Reader YouTubeTranscriptCard uses @almetia/ui over /trpc with 0 raw controls and 0 /v1 calls", () => {
    const repoRoot = resolve(import.meta.dir, "../../..");
    const cardSrc = readFileSync(
      resolve(
        repoRoot,
        "apps/app/src/components/reader/youtube-transcript-card.tsx",
      ),
      "utf8",
    );
    expect(cardSrc).toContain('from "@almetia/ui"');
    expect(cardSrc).not.toMatch(/<(?:button|input|select|textarea)\b/);
    expect(cardSrc).not.toContain("/v1/");

    const popupSrc = readFileSync(
      resolve(repoRoot, "apps/extension/src/popup.tsx"),
      "utf8",
    );
    expect(popupSrc).not.toContain("timedtext");
    expect(popupSrc).not.toMatch(/<(?:button|input|select|textarea)\b/);
  });
});
