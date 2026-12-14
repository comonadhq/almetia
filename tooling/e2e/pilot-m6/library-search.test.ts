import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb, withSpaceTransaction } from "@almetia/db";
import { AiService, FakeAiLayer } from "@almetia/domain-ai";
import {
  chunkMarkdown,
  replaceDocumentSnapshotChunks,
} from "@almetia/domain-ingestion";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { type ApiScope, LibrarySearchOutputSchema } from "@almetia/schemas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { Effect, Layer } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const PORTAL_URL = "https://app.almetia.test";

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const PERF_OWNER = randomUUID();

const ALL_SHARED_TERM = "QuasarMeridianToken";
const LONG_BODY_PHRASE = "cobalt astrolabe meridian";
const BOUNDARY_PHRASE = "verdigris sextant horizon";
const SUPERSEDED_PHRASE = "obsolete superseded transcript";
const TITLE_ONLY_TERM = "HeliostatTitleOnlyToken";
const UNFILED_INBOX_TERM = "UnfiledInboxToken";
const ARCHIVED_TERM = "ArchivedAlmanacToken";
const DISCARDED_TERM = "DiscardedDraftToken";
const PRIVATE_C_TERM = "PrivateProjectCToken";
const SPACE_B_TERM = "SecondSpaceIsolatedToken";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function unitVector(hotIndex: number): number[] {
  return Array.from({ length: 1536 }, (_, index) =>
    index === hotIndex ? 1 : 0,
  );
}

function vectorLiteral(values: readonly number[]): string {
  return `[${values.join(",")}]`;
}

function makeFixedAiLayer(
  embedding: readonly number[],
): Layer.Layer<AiService> {
  return Layer.effect(
    AiService,
    Effect.map(AiService, (base) => ({
      ...base,
      embedTexts: (texts: readonly string[]) =>
        Effect.succeed(texts.map(() => [...embedding])),
    })),
  ).pipe(Layer.provide(FakeAiLayer));
}

function buildBoundaryCrossingMarkdown(): string {
  const filler =
    "Careful commonplace synthesis connects durable reading passages across disciplines. ";
  const leadParagraphs = Array.from({ length: 10 }, (_, idx) => {
    const body = filler.repeat(16).trim();
    return `Section ${String(idx + 1)}. ${body}`;
  });
  const boundaryParagraph = `${"alpha ".repeat(198)}${BOUNDARY_PHRASE} ${"omega ".repeat(220)}`;
  const tailParagraph = `Late chapter past twelve thousand characters containing ${LONG_BODY_PHRASE} and ${ALL_SHARED_TERM}.`;
  return [...leadParagraphs, boundaryParagraph, tailParagraph].join("\n\n");
}

async function connectMcpClient(mcpUrl: string, accessToken: string) {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: { authorization: `Bearer ${accessToken}` },
    },
  });
  const client = new Client({
    name: "almetia-194-e2e-client",
    version: "1.0.0",
  });
  const adapter: Transport = {
    start: () => transport.start(),
    send: (message, options) => transport.send(message, options),
    close: () => transport.close(),
    setProtocolVersion: (version) => transport.setProtocolVersion(version),
  };
  Object.defineProperties(adapter, {
    onclose: {
      enumerable: true,
      get: () => transport.onclose,
      set: (fn: StreamableHTTPClientTransport["onclose"]) => {
        if (fn === undefined) delete transport.onclose;
        else transport.onclose = fn;
      },
    },
    onerror: {
      enumerable: true,
      get: () => transport.onerror,
      set: (fn: StreamableHTTPClientTransport["onerror"]) => {
        if (fn === undefined) delete transport.onerror;
        else transport.onerror = fn;
      },
    },
    onmessage: {
      enumerable: true,
      get: () => transport.onmessage,
      set: (fn: StreamableHTTPClientTransport["onmessage"]) => {
        if (fn === undefined) delete transport.onmessage;
        else transport.onmessage = fn;
      },
    },
  });
  await client.connect(adapter);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

function percentile95(samplesMs: readonly number[]): number {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

const IdSchema = z.object({ id: z.uuid() });
const TextContentSchema = z.array(
  z.object({ type: z.literal("text"), text: z.string() }),
);
const DocumentDetailSchema = z.object({
  document: z.object({ id: z.uuid(), title: z.string() }),
  snapshot: z.object({ markdownContent: z.string() }).nullable(),
  sourceTextRedacted: z.boolean(),
});

describe("M6 #194 Unified Hybrid Library Search E2E", () => {
  let db: SpaceDb;
  let server: ReturnType<typeof Bun.serve> | null = null;
  let baseUrl = "";
  let app: ReturnType<typeof createApiApp>;

  let spaceA = "";
  let spaceB = "";
  let perfSpace = "";
  let ownerJwtA = "";
  let ownerJwtB = "";
  let perfJwt = "";

  const ids = {
    projectA: randomUUID(),
    projectB: randomUUID(),
    projectC: randomUUID(),
    docLongA: randomUUID(),
    docTitleOnlyA: randomUUID(),
    docOverlapABC: randomUUID(),
    docArchivedB: randomUUID(),
    docPrivateC: randomUUID(),
    docUnfiledInbox: randomUUID(),
    docDiscardedA: randomUUID(),
    docSpaceB: randomUUID(),
    hlAnchoredA: randomUUID(),
    hlStandaloneB: randomUUID(),
    hlPrivateC: randomUUID(),
    noteA: randomUUID(),
    noteB: randomUUID(),
    notePrivateC: randomUUID(),
  };

  let patOneProject = "";
  let patMultiProjectWithSource = "";
  let patMultiProjectNoSource = "";
  let patHighlightsPlusSource = "";
  let patSourceOnly = "";
  let patRevocable = "";
  let revocableGrantId = "";
  let ownerNarrowDocsPat = "";
  let ownerNarrowBrainPat = "";

  async function rest(path: string, token: string, body?: unknown) {
    return app.request(
      `/v1${path}`,
      body === undefined
        ? { headers: { authorization: `Bearer ${token}` } }
        : {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          },
    );
  }

  async function trpcLibrarySearch(
    input: Record<string, unknown>,
    token: string,
  ) {
    const encoded = encodeURIComponent(JSON.stringify({ json: input }));
    return app.request(`/trpc/library.search?input=${encoded}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  }

  async function createPatGrant(
    label: string,
    projectIds: readonly string[],
    operations: readonly ApiScope[],
  ): Promise<{ token: string; grantId: string }> {
    const tokenId = randomUUID();
    const token = `alm_pat_${randomUUID()}`;
    await db.client`
      insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${tokenId}, ${spaceA}, ${label}, ${sha256Hex(token)}, ${[...operations]})
    `;
    const created = await rest("/grants", ownerJwtA, {
      label,
      projectIds: [...projectIds],
      operations: [...operations],
      credential: { kind: "pat", apiTokenId: tokenId },
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    expect(created.status).toBe(200);
    const grantId = IdSchema.parse(await created.json()).id;
    return { token, grantId };
  }

  async function createOwnerPat(
    label: string,
    scopes: readonly ApiScope[],
  ): Promise<string> {
    const token = `alm_pat_${randomUUID()}`;
    await db.client`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (${spaceA}, ${label}, ${sha256Hex(token)}, ${[...scopes]})
    `;
    return token;
  }

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await db.client`
      insert into auth.users (id, email) values
        (${OWNER_A}, ${`ls-a-${OWNER_A}@almetia.test`}),
        (${OWNER_B}, ${`ls-b-${OWNER_B}@almetia.test`}),
        (${PERF_OWNER}, ${`ls-p-${PERF_OWNER}@almetia.test`})
    `;
    const spaceRows = await db.client<{ id: string; owner_id: string }[]>`
      select id::text as id, owner_id::text as owner_id
      from public.spaces
      where owner_id in (${OWNER_A}, ${OWNER_B}, ${PERF_OWNER})
    `;
    spaceA = spaceRows.find((r) => r.owner_id === OWNER_A)?.id ?? "";
    spaceB = spaceRows.find((r) => r.owner_id === OWNER_B)?.id ?? "";
    perfSpace = spaceRows.find((r) => r.owner_id === PERF_OWNER)?.id ?? "";
    if (!spaceA || !spaceB || !perfSpace) {
      throw new Error("Expected Spaces for #194 E2E owners");
    }

    const keys = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(keys.publicKey)),
      kid: "ls-194",
      alg: "ES256",
    };
    const sign = (sub: string) =>
      new SignJWT({ role: "authenticated" })
        .setSubject(sub)
        .setProtectedHeader({ alg: "ES256", kid: "ls-194" })
        .setExpirationTime("30m")
        .sign(keys.privateKey);
    ownerJwtA = await sign(OWNER_A);
    ownerJwtB = await sign(OWNER_B);
    perfJwt = await sign(PERF_OWNER);

    app = createApiApp({
      spaceDb: db,
      portalBaseUrl: PORTAL_URL,
      aiLayer: makeFixedAiLayer(unitVector(0)),
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1000 },
      jwks: {
        jwksUrl: "https://jwks.almetia.test/ls-194",
        fetchFn: async () => Response.json({ keys: [jwk] }),
      },
    });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.fetch(request),
    });
    baseUrl = `http://127.0.0.1:${String(server.port)}`;

    const longMd = buildBoundaryCrossingMarkdown();
    const zeroOverlapChunks = chunkMarkdown(longMd, 1200, 0);
    const overlappedChunks = chunkMarkdown(longMd);
    expect(
      zeroOverlapChunks.some((chunk) =>
        chunk.content.includes(BOUNDARY_PHRASE),
      ),
    ).toBe(false);
    expect(
      overlappedChunks.some((chunk) => chunk.content.includes(BOUNDARY_PHRASE)),
    ).toBe(true);

    const vec0 = vectorLiteral(unitVector(0));
    const vec1 = vectorLiteral(unitVector(1));

    await db.client`
      insert into public.projects (id, space_id, name) values
        (${ids.projectA}, ${spaceA}, 'Project A Research'),
        (${ids.projectB}, ${spaceA}, 'Project B Archive'),
        (${ids.projectC}, ${spaceA}, 'Project C Private')
    `;
    await db.client`
      insert into public.documents (
        id, space_id, kind, title, author, reading_status, brain_status, title_embedding
      ) values
        (${ids.docLongA}, ${spaceA}, 'web', 'Long Navigational Treatise', 'Hypatia of Alexandria', 'later', 'evergreen', ${vec1}::extensions.vector),
        (${ids.docTitleOnlyA}, ${spaceA}, 'book', ${`${TITLE_ONLY_TERM} ${ALL_SHARED_TERM} Monograph`}, 'Ada Lovelace', 'later', 'evergreen', ${vec0}::extensions.vector),
        (${ids.docOverlapABC}, ${spaceA}, 'web', ${`Overlap Synthesis ${ALL_SHARED_TERM}`}, 'Elinor Ostrom', 'later', 'evergreen', ${vec0}::extensions.vector),
        (${ids.docArchivedB}, ${spaceA}, 'web', ${`${ARCHIVED_TERM} ${ALL_SHARED_TERM}`}, 'Donella Meadows', 'archived', 'reference', ${vec0}::extensions.vector),
        (${ids.docPrivateC}, ${spaceA}, 'web', ${`${PRIVATE_C_TERM} ${ALL_SHARED_TERM}`}, 'Private Author', 'later', 'evergreen', ${vec0}::extensions.vector),
        (${ids.docUnfiledInbox}, ${spaceA}, 'web', ${`${UNFILED_INBOX_TERM} ${ALL_SHARED_TERM}`}, 'Inbox Author', 'inbox', 'none', ${vec0}::extensions.vector),
        (${ids.docDiscardedA}, ${spaceA}, 'web', ${`${DISCARDED_TERM} ${ALL_SHARED_TERM}`}, 'Discarded Author', 'discarded', 'none', ${vec0}::extensions.vector),
        (${ids.docSpaceB}, ${spaceB}, 'web', ${`${SPACE_B_TERM} ${ALL_SHARED_TERM}`}, 'Space B Author', 'later', 'evergreen', ${vec0}::extensions.vector)
    `;

    await db.client`
      insert into public.document_snapshots (
        space_id, document_id, markdown_content, extracted_with, content_hash, captured_at
      ) values
        (${spaceA}, ${ids.docLongA}, ${`Old revision containing ${SUPERSEDED_PHRASE}.`}, 'test', 'ls-194-long-old', now() - interval '1 day'),
        (${spaceA}, ${ids.docLongA}, ${longMd}, 'test', 'ls-194-long-new', now()),
        (${spaceA}, ${ids.docOverlapABC}, ${`Overlap body mentioning ${ALL_SHARED_TERM}.`}, 'test', 'ls-194-overlap', now()),
        (${spaceA}, ${ids.docArchivedB}, ${`Archived snapshot body mentioning ${ARCHIVED_TERM}.`}, 'test', 'ls-194-arch', now()),
        (${spaceA}, ${ids.docPrivateC}, ${`Private C body mentioning ${PRIVATE_C_TERM}.`}, 'test', 'ls-194-priv-c', now()),
        (${spaceA}, ${ids.docUnfiledInbox}, ${`Unfiled inbox body mentioning ${UNFILED_INBOX_TERM}.`}, 'test', 'ls-194-unfiled', now()),
        (${spaceB}, ${ids.docSpaceB}, ${`Space B body mentioning ${SPACE_B_TERM}.`}, 'test', 'ls-194-space-b', now())
    `;

    await withSpaceTransaction(
      db,
      { userId: OWNER_A, role: "authenticated" },
      async (tx) => {
        await replaceDocumentSnapshotChunks(tx, {
          spaceId: spaceA,
          documentId: ids.docLongA,
          markdownContent: `Old revision containing ${SUPERSEDED_PHRASE}.`,
          embeddings: [unitVector(0)],
        });
      },
    );
    const oldChunksBefore = await db.client<{ cnt: number }[]>`
      select count(*)::int as cnt
      from public.chunks
      where space_id = ${spaceA}::uuid
        and document_id = ${ids.docLongA}::uuid
        and highlight_id is null
        and note_id is null
        and deleted_at is null
        and content like ${`%${SUPERSEDED_PHRASE}%`}
    `;
    expect(oldChunksBefore[0]?.cnt).toBe(1);

    await withSpaceTransaction(
      db,
      { userId: OWNER_A, role: "authenticated" },
      async (tx) => {
        await replaceDocumentSnapshotChunks(tx, {
          spaceId: spaceA,
          documentId: ids.docLongA,
          markdownContent: longMd,
          embeddings: overlappedChunks.map(() => unitVector(0)),
        });
        await replaceDocumentSnapshotChunks(tx, {
          spaceId: spaceA,
          documentId: ids.docOverlapABC,
          markdownContent: `Overlap body mentioning ${ALL_SHARED_TERM}.`,
          embeddings: [unitVector(0)],
        });
        await replaceDocumentSnapshotChunks(tx, {
          spaceId: spaceA,
          documentId: ids.docArchivedB,
          markdownContent: `Archived snapshot body mentioning ${ARCHIVED_TERM}.`,
          embeddings: [unitVector(0)],
        });
        await replaceDocumentSnapshotChunks(tx, {
          spaceId: spaceA,
          documentId: ids.docPrivateC,
          markdownContent: `Private C body mentioning ${PRIVATE_C_TERM}.`,
          embeddings: [unitVector(0)],
        });
        await replaceDocumentSnapshotChunks(tx, {
          spaceId: spaceA,
          documentId: ids.docUnfiledInbox,
          markdownContent: `Unfiled inbox body mentioning ${UNFILED_INBOX_TERM}.`,
          embeddings: [unitVector(0)],
        });
      },
    );
    await withSpaceTransaction(
      db,
      { userId: OWNER_B, role: "authenticated" },
      async (tx) => {
        await replaceDocumentSnapshotChunks(tx, {
          spaceId: spaceB,
          documentId: ids.docSpaceB,
          markdownContent: `Space B body mentioning ${SPACE_B_TERM}.`,
          embeddings: [unitVector(0)],
        });
      },
    );

    await db.client`
      insert into public.highlights (
        id, space_id, document_id, text, note, provenance, attributed_to, attributed_work, content_hash
      ) values
        (${ids.hlAnchoredA}, ${spaceA}, ${ids.docLongA}, ${`Anchored highlight citing ${ALL_SHARED_TERM} in Project A.`}, 'Study annotation', null, null, null, 'ls-194-hl-a'),
        (${ids.hlStandaloneB}, ${spaceA}, null, ${`Standalone quote citing ${ALL_SHARED_TERM} in Project B.`}, null, 'secondhand', 'Seneca the Younger', 'Letters from a Stoic', 'ls-194-hl-b'),
        (${ids.hlPrivateC}, ${spaceA}, ${ids.docPrivateC}, ${`Private C highlight ${PRIVATE_C_TERM} ${ALL_SHARED_TERM}.`}, null, null, null, null, 'ls-194-hl-c')
    `;
    await db.client`
      insert into public.notes (id, space_id, title, slug, body_markdown) values
        (${ids.noteA}, ${spaceA}, ${`Project A Note ${ALL_SHARED_TERM}`}, 'meridian-project-a-slug', ${`Evergreen note in Project A mentioning ${ALL_SHARED_TERM}.`}),
        (${ids.noteB}, ${spaceA}, ${`Project B Note ${ALL_SHARED_TERM}`}, 'archive-project-b-slug', ${`Evergreen note in Project B mentioning ${ALL_SHARED_TERM}.`}),
        (${ids.notePrivateC}, ${spaceA}, ${`Private C Note ${PRIVATE_C_TERM}`}, 'private-c-slug', ${`Private note mentioning ${PRIVATE_C_TERM} and ${ALL_SHARED_TERM}.`})
    `;
    await db.client`
      insert into public.chunks (space_id, document_id, highlight_id, note_id, chunk_index, content, embedding) values
        (${spaceA}, ${ids.docLongA}, ${ids.hlAnchoredA}, null, 0, ${`Anchored highlight citing ${ALL_SHARED_TERM} in Project A.`}, ${vec0}::extensions.vector),
        (${spaceA}, null, ${ids.hlStandaloneB}, null, 0, ${`Standalone quote citing ${ALL_SHARED_TERM} in Project B.`}, ${vec0}::extensions.vector),
        (${spaceA}, ${ids.docPrivateC}, ${ids.hlPrivateC}, null, 0, ${`Private C highlight ${PRIVATE_C_TERM} ${ALL_SHARED_TERM}.`}, ${vec0}::extensions.vector),
        (${spaceA}, null, null, ${ids.noteA}, 0, ${`Evergreen note in Project A mentioning ${ALL_SHARED_TERM}.`}, ${vec0}::extensions.vector),
        (${spaceA}, null, null, ${ids.noteB}, 0, ${`Evergreen note in Project B mentioning ${ALL_SHARED_TERM}.`}, ${vec0}::extensions.vector),
        (${spaceA}, null, null, ${ids.notePrivateC}, 0, ${`Private note mentioning ${PRIVATE_C_TERM} and ${ALL_SHARED_TERM}.`}, ${vec0}::extensions.vector)
    `;

    await db.client`
      insert into public.project_items (space_id, project_id, document_id, highlight_id, note_id) values
        (${spaceA}, ${ids.projectA}, ${ids.docLongA}, null, null),
        (${spaceA}, ${ids.projectA}, ${ids.docTitleOnlyA}, null, null),
        (${spaceA}, ${ids.projectA}, ${ids.docOverlapABC}, null, null),
        (${spaceA}, ${ids.projectB}, ${ids.docOverlapABC}, null, null),
        (${spaceA}, ${ids.projectC}, ${ids.docOverlapABC}, null, null),
        (${spaceA}, ${ids.projectB}, ${ids.docArchivedB}, null, null),
        (${spaceA}, ${ids.projectC}, ${ids.docPrivateC}, null, null),
        (${spaceA}, ${ids.projectA}, ${ids.docDiscardedA}, null, null),
        (${spaceA}, ${ids.projectB}, null, ${ids.hlStandaloneB}, null),
        (${spaceA}, ${ids.projectA}, null, null, ${ids.noteA}),
        (${spaceA}, ${ids.projectB}, null, null, ${ids.noteB}),
        (${spaceA}, ${ids.projectC}, null, null, ${ids.notePrivateC})
    `;

    const fullAgentScopes: readonly ApiScope[] = [
      "projects:read",
      "documents:read",
      "highlights:read",
      "brain:read",
      "source:read",
    ];
    const noSourceScopes: readonly ApiScope[] = [
      "projects:read",
      "documents:read",
      "highlights:read",
      "brain:read",
    ];
    patOneProject = (
      await createPatGrant("One Project A", [ids.projectA], fullAgentScopes)
    ).token;
    patMultiProjectWithSource = (
      await createPatGrant(
        "Multi Project A+B with source",
        [ids.projectA, ids.projectB],
        fullAgentScopes,
      )
    ).token;
    patMultiProjectNoSource = (
      await createPatGrant(
        "Multi Project A+B without source",
        [ids.projectA, ids.projectB],
        noSourceScopes,
      )
    ).token;
    patHighlightsPlusSource = (
      await createPatGrant(
        "Highlights plus source only",
        [ids.projectA, ids.projectB],
        ["highlights:read", "source:read"],
      )
    ).token;
    patSourceOnly = (
      await createPatGrant("Source read alone", [ids.projectA], ["source:read"])
    ).token;
    const revocable = await createPatGrant(
      "Revocable A+B",
      [ids.projectA, ids.projectB],
      fullAgentScopes,
    );
    patRevocable = revocable.token;
    revocableGrantId = revocable.grantId;

    ownerNarrowDocsPat = await createOwnerPat("Owner docs only", [
      "documents:read",
    ]);
    ownerNarrowBrainPat = await createOwnerPat("Owner brain only", [
      "brain:read",
    ]);

    const perfDocCount = 180;
    const perfDocIds = Array.from({ length: perfDocCount }, () => randomUUID());
    const perfProjectId = randomUUID();
    await db.client`
      insert into public.projects (id, space_id, name)
      values (${perfProjectId}, ${perfSpace}, 'Representative Perf Project')
    `;
    await db.client`
      insert into public.documents (id, space_id, kind, title, reading_status, brain_status, title_embedding)
      select
        u.id::uuid,
        ${perfSpace}::uuid,
        'web',
        'Performance Library Essay ' || u.ord || case when u.ord % 5 = 0 then ' Spaced Retrieval' else '' end,
        case when u.ord % 3 = 0 then 'archived' else 'later' end,
        'evergreen',
        ${vec0}::extensions.vector
      from unnest(${perfDocIds}::text[]) with ordinality as u(id, ord)
    `;
    await db.client`
      insert into public.project_items (space_id, project_id, document_id)
      select ${perfSpace}::uuid, ${perfProjectId}::uuid, u.id::uuid
      from unnest(${perfDocIds}::text[]) as u(id)
    `;
    await db.client`
      insert into public.document_snapshots (space_id, document_id, markdown_content, extracted_with, content_hash)
      select
        ${perfSpace}::uuid,
        u.id::uuid,
        'Body paragraph ' || u.ord || ' examining spaced retrieval and commonplace indexing latency.',
        'test',
        'perf-snap-' || u.ord
      from unnest(${perfDocIds}::text[]) with ordinality as u(id, ord)
    `;
    await db.client`
      insert into public.chunks (space_id, document_id, chunk_index, content, embedding)
      select
        ${perfSpace}::uuid,
        u.id::uuid,
        0,
        'Body paragraph ' || u.ord || ' examining spaced retrieval and commonplace indexing latency.',
        ${vec0}::extensions.vector
      from unnest(${perfDocIds}::text[]) with ordinality as u(id, ord)
    `;
    await db.client`
      insert into public.highlights (space_id, document_id, text, content_hash)
      select
        ${perfSpace}::uuid,
        u.id::uuid,
        'Perf highlight ' || u.ord || ' on spaced retrieval cadence.',
        'perf-hl-' || u.ord
      from unnest(${perfDocIds.slice(0, 60)}::text[]) with ordinality as u(id, ord)
    `;
    await db.client`
      insert into public.notes (space_id, title, slug, body_markdown)
      select
        ${perfSpace}::uuid,
        'Perf Note ' || g || ' Spaced Retrieval',
        'perf-note-' || g,
        'Synthesis note ' || g || ' on spaced retrieval latency.'
      from generate_series(1, 40) as g
    `;
  });

  afterAll(async () => {
    if (server !== null) {
      server.stop(true);
    }
    await db.client`
      delete from auth.users where id in (${OWNER_A}, ${OWNER_B}, ${PERF_OWNER})
    `;
    await db.close();
  });

  test("finds body phrases past 12,000 chars and across chunk boundaries via tRPC, REST, and real MCP SDK with OpenAPI examples [criterion:LIB-SEARCH-PARITY-1] [control:e2e-library-search-parity]", async () => {
    const openApiRes = await app.request("/v1/openapi.json");
    expect(openApiRes.status).toBe(200);
    const openApi = z
      .object({
        paths: z.record(
          z.string(),
          z.object({
            get: z
              .object({
                parameters: z.array(z.object({ name: z.string() })).optional(),
                "x-almetia-examples": z
                  .record(z.string(), z.unknown())
                  .optional(),
              })
              .optional(),
          }),
        ),
      })
      .parse(await openApiRes.json());
    const searchOp = openApi.paths["/library/search"]?.get;
    expect(searchOp).toBeDefined();
    expect(searchOp?.parameters?.map((p) => p.name)).toContain("query");
    expect(searchOp?.parameters?.map((p) => p.name)).toContain("projectIds");
    expect(Object.keys(searchOp?.["x-almetia-examples"] ?? {}).sort()).toEqual([
      "oneProject",
      "wholeScope",
    ]);

    const mcp = await connectMcpClient(
      `${baseUrl}/mcp`,
      patMultiProjectWithSource,
    );
    try {
      for (const phrase of [LONG_BODY_PHRASE, BOUNDARY_PHRASE]) {
        const quoted = `"${phrase}"`;
        const restRes = await rest(
          `/library/search?query=${encodeURIComponent(quoted)}`,
          patMultiProjectWithSource,
        );
        expect(restRes.status).toBe(200);
        const restOut = LibrarySearchOutputSchema.parse(await restRes.json());
        expect(restOut.hits).toHaveLength(1);
        expect(restOut.hits[0]?.kind).toBe("document");
        expect(restOut.hits[0]?.id).toBe(ids.docLongA);
        expect(restOut.hits[0]?.matchedIn).toContain("body");
        expect(restOut.hits[0]?.appUrl).toBe(
          `${PORTAL_URL}/documents/${ids.docLongA}`,
        );
        expect(restOut.hits[0]?.citation).toMatchObject({
          kind: "document",
          documentId: ids.docLongA,
          projectIds: [ids.projectA],
        });

        const trpcRes = await trpcLibrarySearch(
          { query: quoted },
          patMultiProjectWithSource,
        );
        expect(trpcRes.status).toBe(200);
        const trpcOut = LibrarySearchOutputSchema.parse(
          z
            .object({
              result: z.object({ data: z.object({ json: z.unknown() }) }),
            })
            .parse(await trpcRes.json()).result.data.json,
        );
        expect(trpcOut).toEqual(restOut);

        const mcpCall = await mcp.client.callTool({
          name: "library_search",
          arguments: { query: quoted },
        });
        expect(mcpCall.isError).not.toBe(true);
        const mcpOut = LibrarySearchOutputSchema.parse(
          mcpCall.structuredContent,
        );
        expect(mcpOut).toEqual(restOut);
        const textJson = JSON.parse(
          TextContentSchema.parse(mcpCall.content)[0]?.text ?? "{}",
        );
        expect(textJson).toEqual(restOut);
      }

      for (const query of [`"${SUPERSEDED_PHRASE}"`, SUPERSEDED_PHRASE]) {
        const supersededLexical = await rest(
          `/library/search?query=${encodeURIComponent(query)}&mode=lexical`,
          patMultiProjectWithSource,
        );
        expect(supersededLexical.status).toBe(200);
        expect(
          LibrarySearchOutputSchema.parse(await supersededLexical.json()).hits,
        ).toEqual([]);
      }
      const supersededQuotedHybrid = await rest(
        `/library/search?query=${encodeURIComponent(`"${SUPERSEDED_PHRASE}"`)}&mode=hybrid`,
        patMultiProjectWithSource,
      );
      expect(supersededQuotedHybrid.status).toBe(200);
      expect(
        LibrarySearchOutputSchema.parse(await supersededQuotedHybrid.json())
          .hits,
      ).toEqual([]);
      const supersededUnquotedHybrid = await rest(
        `/library/search?query=${encodeURIComponent(SUPERSEDED_PHRASE)}&mode=hybrid`,
        patMultiProjectWithSource,
      );
      expect(supersededUnquotedHybrid.status).toBe(200);
      const supersededHybridOut = LibrarySearchOutputSchema.parse(
        await supersededUnquotedHybrid.json(),
      );
      for (const hit of supersededHybridOut.hits) {
        if (hit.kind === "document" && hit.id === ids.docLongA) {
          expect(hit.sources).not.toContain("fts");
          expect(hit.snippet).not.toContain(SUPERSEDED_PHRASE);
        }
      }
      const retiredChunks = await db.client<{ cnt: number }[]>`
        select count(*)::int as cnt
        from public.chunks
        where space_id = ${spaceA}::uuid
          and document_id = ${ids.docLongA}::uuid
          and highlight_id is null
          and note_id is null
          and deleted_at is not null
          and content like ${`%${SUPERSEDED_PHRASE}%`}
      `;
      expect(retiredChunks[0]?.cnt).toBe(1);

      const openDocRest = await rest(
        `/documents/detail?documentId=${ids.docLongA}`,
        patMultiProjectWithSource,
      );
      expect(openDocRest.status).toBe(200);
      const docDetail = DocumentDetailSchema.parse(await openDocRest.json());
      expect(docDetail.document.id).toBe(ids.docLongA);
      expect(docDetail.sourceTextRedacted).toBe(false);
      expect(docDetail.snapshot?.markdownContent).toContain(LONG_BODY_PHRASE);

      const openDocMcp = await mcp.client.callTool({
        name: "documents_get",
        arguments: { documentId: ids.docLongA },
      });
      expect(openDocMcp.isError).not.toBe(true);
      expect(
        DocumentDetailSchema.parse(openDocMcp.structuredContent).snapshot
          ?.markdownContent,
      ).toContain(BOUNDARY_PHRASE);

      const titleHitRes = await rest(
        `/library/search?query=${encodeURIComponent(TITLE_ONLY_TERM)}&mode=lexical`,
        patMultiProjectWithSource,
      );
      expect(titleHitRes.status).toBe(200);
      const titleOut = LibrarySearchOutputSchema.parse(
        await titleHitRes.json(),
      );
      expect(titleOut.hits.map((h) => `${h.kind}:${h.id}`)).toEqual([
        `document:${ids.docTitleOnlyA}`,
      ]);
      expect(titleOut.hits[0]?.matchedIn).toEqual(["title"]);

      const allKindsRest = await rest(
        `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=50`,
        patMultiProjectWithSource,
      );
      const allKindsOut = LibrarySearchOutputSchema.parse(
        await allKindsRest.json(),
      );
      const kinds = new Set(allKindsOut.hits.map((h) => h.kind));
      expect(kinds).toEqual(new Set(["document", "highlight", "note"]));

      const toolsList = await mcp.client.listTools();
      const searchTool = toolsList.tools.find(
        (tool) => tool.name === "library_search",
      );
      expect(searchTool?.inputSchema.additionalProperties).toBe(false);
      let unknownKeyRejected = false;
      try {
        const invalidCall = await mcp.client.callTool({
          name: "library_search",
          arguments: {
            query: ALL_SHARED_TERM,
            projectId: ids.projectA,
          },
        });
        unknownKeyRejected = invalidCall.isError === true;
      } catch {
        unknownKeyRejected = true;
      }
      expect(unknownKeyRejected).toBe(true);
    } finally {
      await mcp.close();
    }
  });

  test("enforces all ten #194 authorization fixtures, narrow owner PATs, and source:read blindness [criterion:LIB-SEARCH-SCOPE-1] [control:e2e-library-search-scope-fixtures]", async () => {
    const ownerRes = await rest(
      `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=50`,
      ownerJwtA,
    );
    expect(ownerRes.status).toBe(200);
    const ownerOut = LibrarySearchOutputSchema.parse(await ownerRes.json());
    const ownerKeys = new Set(ownerOut.hits.map((h) => `${h.kind}:${h.id}`));
    expect(ownerKeys.has(`document:${ids.docUnfiledInbox}`)).toBe(true);
    expect(ownerKeys.has(`document:${ids.docArchivedB}`)).toBe(true);
    expect(ownerKeys.has(`document:${ids.docPrivateC}`)).toBe(true);
    expect(ownerKeys.has(`document:${ids.docDiscardedA}`)).toBe(false);
    expect(ownerKeys.has(`document:${ids.docSpaceB}`)).toBe(false);

    const ownerOverlap = ownerOut.hits.filter(
      (h) => h.id === ids.docOverlapABC,
    );
    expect(ownerOverlap).toHaveLength(1);
    expect(ownerOverlap[0]?.citation.projectIds).toEqual(
      [ids.projectA, ids.projectB, ids.projectC].sort(),
    );

    const statusRows = await db.client<
      { reading_status: string; brain_status: string }[]
    >`
      select reading_status, brain_status from public.documents where id = ${ids.docUnfiledInbox}
    `;
    expect(statusRows[0]).toEqual({
      reading_status: "inbox",
      brain_status: "none",
    });

    const withDiscarded = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(DISCARDED_TERM)}&mode=lexical&readingStatuses=inbox,later,archived,discarded`,
          ownerJwtA,
        )
      ).json(),
    );
    expect(withDiscarded.hits.map((h) => h.id)).toEqual([ids.docDiscardedA]);

    const oneProjectOut = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=50`,
          patOneProject,
        )
      ).json(),
    );
    const oneProjectIds = new Set(oneProjectOut.hits.map((h) => h.id));
    expect(oneProjectIds.has(ids.docLongA)).toBe(true);
    expect(oneProjectIds.has(ids.docOverlapABC)).toBe(true);
    expect(oneProjectIds.has(ids.docArchivedB)).toBe(false);
    expect(oneProjectIds.has(ids.docPrivateC)).toBe(false);
    expect(oneProjectIds.has(ids.docUnfiledInbox)).toBe(false);
    expect(oneProjectIds.has(ids.hlStandaloneB)).toBe(false);
    expect(oneProjectIds.has(ids.noteB)).toBe(false);
    expect(
      oneProjectOut.hits.find((h) => h.id === ids.docOverlapABC)?.citation
        .projectIds,
    ).toEqual([ids.projectA]);

    const multiRes = await rest(
      `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=50`,
      patMultiProjectWithSource,
    );
    const multiOut = LibrarySearchOutputSchema.parse(await multiRes.json());
    const multiJson = JSON.stringify(multiOut);
    expect(multiJson).not.toContain(ids.projectC);
    expect(multiJson).not.toContain(PRIVATE_C_TERM);
    expect(multiJson).not.toContain(UNFILED_INBOX_TERM);
    expect(multiJson).not.toContain(SPACE_B_TERM);

    const multiOverlap = multiOut.hits.filter(
      (h) => h.id === ids.docOverlapABC,
    );
    expect(multiOverlap).toHaveLength(1);
    expect(multiOverlap[0]?.citation.projectIds).toEqual(
      [ids.projectA, ids.projectB].sort(),
    );

    const narrowedA = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&projectIds=${ids.projectA}&limit=50`,
          patMultiProjectWithSource,
        )
      ).json(),
    );
    expect(narrowedA.hits.some((h) => h.id === ids.docArchivedB)).toBe(false);
    expect(narrowedA.hits.some((h) => h.id === ids.docLongA)).toBe(true);

    const ungrantedC = await rest(
      `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&projectIds=${ids.projectC}`,
      patMultiProjectWithSource,
    );
    expect(ungrantedC.status).toBe(200);
    expect(
      LibrarySearchOutputSchema.parse(await ungrantedC.json()).hits,
    ).toEqual([]);

    const noSourceBody = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(`"${LONG_BODY_PHRASE}"`)}`,
          patMultiProjectNoSource,
        )
      ).json(),
    );
    expect(noSourceBody.hits).toEqual([]);

    const hlPlusSourceBody = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(`"${LONG_BODY_PHRASE}"`)}`,
          patHighlightsPlusSource,
        )
      ).json(),
    );
    expect(hlPlusSourceBody.hits).toEqual([]);
    const hlPlusSourceAll = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=50`,
          patHighlightsPlusSource,
        )
      ).json(),
    );
    expect(hlPlusSourceAll.hits.length).toBeGreaterThan(0);
    expect(hlPlusSourceAll.hits.every((h) => h.kind === "highlight")).toBe(
      true,
    );

    const sourceAloneRes = await rest(
      `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}`,
      patSourceOnly,
    );
    expect(sourceAloneRes.status).toBe(403);

    const spaceBRes = await rest(
      `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=50`,
      ownerJwtB,
    );
    expect(spaceBRes.status).toBe(200);
    const spaceBOut = LibrarySearchOutputSchema.parse(await spaceBRes.json());
    expect(spaceBOut.hits.map((h) => h.id)).toEqual([ids.docSpaceB]);

    const narrowDocs = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=50`,
          ownerNarrowDocsPat,
        )
      ).json(),
    );
    expect(narrowDocs.hits.length).toBeGreaterThan(0);
    expect(narrowDocs.hits.every((h) => h.kind === "document")).toBe(true);
    expect(
      narrowDocs.hits.every((h) => h.citation.projectIds.length === 0),
    ).toBe(true);
    expect(
      LibrarySearchOutputSchema.parse(
        await (
          await rest(
            `/library/search?query=${encodeURIComponent(`"${LONG_BODY_PHRASE}"`)}`,
            ownerNarrowDocsPat,
          )
        ).json(),
      ).hits,
    ).toEqual([]);

    const narrowBrain = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=50`,
          ownerNarrowBrainPat,
        )
      ).json(),
    );
    expect(narrowBrain.hits.length).toBeGreaterThan(0);
    expect(narrowBrain.hits.every((h) => h.kind !== "document")).toBe(true);
  });

  test("enforces limit-invariant keyset pagination across page sizes [criterion:LIB-SEARCH-CURSOR-1] [control:e2e-library-search-cursor-paging]", async () => {
    const collectAll = async (limit: number, token: string) => {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 20; guard += 1) {
        const qs = new URLSearchParams({
          query: ALL_SHARED_TERM,
          limit: String(limit),
        });
        if (cursor !== null) qs.set("cursor", cursor);
        const res = await rest(`/library/search?${qs.toString()}`, token);
        expect(res.status).toBe(200);
        const page = LibrarySearchOutputSchema.parse(await res.json());
        for (const hit of page.hits) {
          seen.push(`${hit.kind}:${hit.id}`);
        }
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      return seen;
    };

    const fullPage = await collectAll(50, patMultiProjectWithSource);
    const byTwo = await collectAll(2, patMultiProjectWithSource);
    const byOne = await collectAll(1, patMultiProjectWithSource);
    expect(fullPage.length).toBeGreaterThanOrEqual(5);
    expect(new Set(fullPage).size).toBe(fullPage.length);
    expect(byTwo).toEqual(fullPage);
    expect(byOne).toEqual(fullPage);
  });

  test("rejects mode-shift, revoked, and stale cursors across REST and MCP [criterion:LIB-SEARCH-CURSOR-1] [control:e2e-library-search-cursor-errors]", async () => {
    const lexicalPage1 = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&mode=lexical&limit=2`,
          patMultiProjectWithSource,
        )
      ).json(),
    );
    expect(lexicalPage1.nextCursor).not.toBeNull();
    const modeShiftRes = await rest(
      `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&mode=hybrid&limit=2&cursor=${encodeURIComponent(lexicalPage1.nextCursor ?? "")}`,
      patMultiProjectWithSource,
    );
    expect(modeShiftRes.status).toBe(400);

    const revocablePage1 = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=2`,
          patRevocable,
        )
      ).json(),
    );
    expect(revocablePage1.nextCursor).not.toBeNull();

    const revokeRes = await rest("/grants/revoke", ownerJwtA, {
      id: revocableGrantId,
    });
    expect(revokeRes.status).toBe(200);

    const revokedFresh = await rest(
      `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}`,
      patRevocable,
    );
    expect([401, 403]).toContain(revokedFresh.status);

    const revokedReplay = await rest(
      `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&cursor=${encodeURIComponent(revocablePage1.nextCursor ?? "")}`,
      patRevocable,
    );
    expect([401, 403]).toContain(revokedReplay.status);

    const tempDocId = randomUUID();
    const beforeMutation = LibrarySearchOutputSchema.parse(
      await (
        await rest(
          `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=2`,
          patMultiProjectWithSource,
        )
      ).json(),
    );
    expect(beforeMutation.nextCursor).not.toBeNull();

    await db.client`
      insert into public.documents (id, space_id, kind, title, reading_status, brain_status)
      values (${tempDocId}, ${spaceA}, 'web', 'Membership Shift Trigger', 'later', 'evergreen')
    `;
    await db.client`
      insert into public.project_items (space_id, project_id, document_id)
      values (${spaceA}, ${ids.projectA}, ${tempDocId})
    `;
    try {
      const staleRes = await rest(
        `/library/search?query=${encodeURIComponent(ALL_SHARED_TERM)}&limit=2&cursor=${encodeURIComponent(beforeMutation.nextCursor ?? "")}`,
        patMultiProjectWithSource,
      );
      expect(staleRes.status).toBe(400);

      const mcp = await connectMcpClient(
        `${baseUrl}/mcp`,
        patMultiProjectWithSource,
      );
      try {
        const staleMcp = await mcp.client.callTool({
          name: "library_search",
          arguments: {
            query: ALL_SHARED_TERM,
            limit: 2,
            cursor: beforeMutation.nextCursor ?? "",
          },
        });
        expect(staleMcp.isError).toBe(true);
      } finally {
        await mcp.close();
      }
    } finally {
      await db.client`delete from public.documents where id = ${tempDocId}`;
    }
  });

  test("returns zero hits for blank, punctuation, and stopword queries and delegates highlights.list and notes.list queries [criterion:LIB-SEARCH-UX-1] [control:e2e-library-search-query-lists]", async () => {
    for (const emptyQuery of ["", "   ", "--- ??? !!!", "the and of"]) {
      const res = await rest(
        `/library/search?query=${encodeURIComponent(emptyQuery)}`,
        ownerJwtA,
      );
      expect(res.status).toBe(200);
      expect(LibrarySearchOutputSchema.parse(await res.json()).hits).toEqual(
        [],
      );
    }

    const unmatchedPhrase = await rest(
      `/library/search?query=${encodeURIComponent('"nonexistent phantom phrase"')}`,
      ownerJwtA,
    );
    expect(unmatchedPhrase.status).toBe(200);
    expect(
      LibrarySearchOutputSchema.parse(await unmatchedPhrase.json()).hits,
    ).toEqual([]);

    const hlByAuthor = await rest(
      `/highlights?query=${encodeURIComponent("Hypatia")}`,
      ownerJwtA,
    );
    expect(hlByAuthor.status).toBe(200);
    const hlAuthorBody = z
      .object({ highlights: z.array(z.object({ id: z.uuid() })) })
      .parse(await hlByAuthor.json());
    expect(hlAuthorBody.highlights.map((h) => h.id)).toContain(ids.hlAnchoredA);

    const hlByAttribution = await rest(
      `/highlights?query=${encodeURIComponent("Seneca")}&projectId=${ids.projectB}`,
      ownerJwtA,
    );
    expect(hlByAttribution.status).toBe(200);
    const hlAttrBody = z
      .object({ highlights: z.array(z.object({ id: z.uuid() })) })
      .parse(await hlByAttribution.json());
    expect(hlAttrBody.highlights.map((h) => h.id)).toEqual([ids.hlStandaloneB]);

    const noteBySlug = await rest(
      `/notes?query=${encodeURIComponent("meridian-project-a-slug")}`,
      ownerJwtA,
    );
    expect(noteBySlug.status).toBe(200);
    const noteSlugBody = z
      .object({ notes: z.array(z.object({ id: z.uuid() })) })
      .parse(await noteBySlug.json());
    expect(noteSlugBody.notes.map((n) => n.id)).toContain(ids.noteA);
  });

  test("keeps 50-sample DB p95 under 300 ms separate from AI time on a representative library [criterion:LIB-SEARCH-PERF-1] [control:e2e-library-search-p95]", async () => {
    const warmup = await rest(
      `/library/search?query=${encodeURIComponent("spaced retrieval")}&limit=20`,
      perfJwt,
    );
    expect(warmup.status).toBe(200);
    const warmOut = LibrarySearchOutputSchema.parse(await warmup.json());
    expect(warmOut.hits.length).toBe(20);
    expect(warmOut.nextCursor).not.toBeNull();

    const samplesMs: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const mode = index % 2 === 0 ? "hybrid" : "lexical";
      const start = performance.now();
      const res = await rest(
        `/library/search?query=${encodeURIComponent("spaced retrieval")}&mode=${mode}&limit=20`,
        perfJwt,
      );
      const elapsed = performance.now() - start;
      expect(res.status).toBe(200);
      samplesMs.push(elapsed);
    }

    const p95 = percentile95(samplesMs);
    expect(p95).toBeLessThan(300);
  });
});
