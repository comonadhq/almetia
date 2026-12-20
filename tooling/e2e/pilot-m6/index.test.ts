import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createApiApp } from "@almetia/api";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  type ApiScope,
  CitationSchema,
  PendingAgentReviewSchema,
  ReviewEventOutcomeSchema,
} from "@almetia/schemas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";
const REPO_ROOT = resolve(import.meta.dir, "../../..");

const ProjectsListSchema = z.object({
  projects: z.array(z.object({ id: z.uuid(), name: z.string() })),
});

const DocumentsGetSchema = z.object({
  document: z.object({ id: z.uuid(), title: z.string() }),
  snapshot: z.object({ markdownContent: z.string() }).nullable(),
  sourceTextRedacted: z.boolean(),
  citation: CitationSchema,
});

const HighlightsListSchema = z.object({
  highlights: z.array(
    z.object({
      id: z.uuid(),
      text: z.string(),
      citation: CitationSchema,
    }),
  ),
});

const LibrarySearchSchema = z.object({
  hits: z.array(
    z.object({
      kind: z.enum(["document", "highlight", "note"]),
      id: z.uuid(),
      citation: CitationSchema,
    }),
  ),
});

const DailyReviewSchema = z.object({
  recall: z.array(
    z.object({
      cardId: z.uuid(),
      appUrl: z.url(),
      citation: CitationSchema,
    }),
  ),
});

const RecordEventsStructuredSchema = z.object({
  outcomes: z.array(ReviewEventOutcomeSchema),
});

const ListPendingResponseSchema = z.object({
  pendingReviews: z.array(PendingAgentReviewSchema),
});

const ResolvePendingResponseSchema = z.object({
  pendingReview: PendingAgentReviewSchema,
  eventId: z.uuid().nullable(),
  card: z
    .object({
      id: z.uuid(),
      reps: z.number().int(),
      stability: z.number(),
      dueAt: z.iso.datetime(),
    })
    .nullable(),
});

const GrantEventsResponseSchema = z.object({
  events: z.array(
    z.object({
      kind: z.string(),
      door: z.string().nullable(),
      outcome: z.string().nullable(),
    }),
  ),
});

async function connectMcpClient(mcpUrl: string, accessToken: string) {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: { authorization: `Bearer ${accessToken}` },
    },
  });
  const client = new Client({
    name: "almetia-m6-e2e-client",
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

describe("Milestone M6 full end-to-end journey (OAuth, isolation, source:read, MCP recipes, FSRS, audit, revocation)", () => {
  const userId = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const docA = randomUUID();
  const docB = randomUUID();
  const snapA = randomUUID();
  const snapB = randomUUID();
  const hlA1 = randomUUID();
  const hlA2 = randomUUID();
  const hlB = randomUUID();
  const noteA = randomUUID();
  const noteB = randomUUID();
  const cardClearA = randomUUID();
  const cardUnclearA = randomUUID();
  const cardB = randomUUID();
  const createdClientNames: string[] = [];

  let db: SpaceDb;
  let spaceId = "";
  let ownerJwt = "";
  let baseUrl = "";
  let server: ReturnType<typeof Bun.serve> | null = null;

  const issueOAuthGrant = async (
    clientLabel: string,
    projectIds: readonly string[],
    operations: readonly ApiScope[],
  ): Promise<{ readonly accessToken: string; readonly grantId: string }> => {
    const redirectUri = "http://127.0.0.1:49221/callback";
    const clientName = `${clientLabel}-${randomUUID().slice(0, 8)}`;
    createdClientNames.push(clientName);

    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: clientName,
        redirect_uris: [redirectUri],
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = z
      .object({ client_id: z.string().min(1) })
      .parse(await regRes.json());

    const verifier = `m6_pkce_verifier_${randomUUID().replace(/-/g, "")}_${randomUUID().replace(/-/g, "")}`;
    const challenge = createHash("sha256")
      .update(verifier, "utf8")
      .digest("base64url");

    const authzRes = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({
        clientId,
        redirectUri,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scopes: [...operations],
        operations: [...operations],
        projectIds: [...projectIds],
        label: clientLabel,
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      }),
    });
    expect(authzRes.status).toBe(201);
    const { code, grant } = z
      .object({
        code: z.string().min(16),
        grant: z.object({ id: z.uuid() }),
      })
      .parse(await authzRes.json());

    const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token: accessToken } = z
      .object({ access_token: z.string().min(16) })
      .parse(await tokenRes.json());

    return { accessToken, grantId: grant.id };
  };

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await db.client`insert into auth.users (id, email) values (${userId}, ${`m6-e2e-${userId}@almetia.test`})`;
    const [space] = await db.client<{ id: string }[]>`
      select id from public.spaces where owner_id = ${userId}
    `;
    if (space === undefined) throw new Error("Missing Space for M6 E2E user");
    spaceId = space.id;

    await db.client`insert into public.projects (id, space_id, name) values
      (${projectA}, ${spaceId}, 'M6 Shared Study Project'),
      (${projectB}, ${spaceId}, 'M6 Private Vault Project')`;

    await db.client`insert into public.documents (id, space_id, kind, title, author, canonical_url, reading_status, brain_status) values
      (${docA}, ${spaceId}, 'web', 'Spacing Effect Handbook', 'Hermann Ebbinghaus', 'https://example.com/m6-spacing', 'later', 'evergreen'),
      (${docB}, ${spaceId}, 'web', 'Private Vault Memoir', 'Hidden Author', 'https://example.com/m6-private', 'later', 'evergreen')`;

    await db.client`insert into public.document_snapshots (id, space_id, document_id, markdown_content, sanitized_html, extracted_with, content_hash) values
      (${snapA}, ${spaceId}, ${docA}, 'SnapshotSecretAlpha proves full Snapshot access requires source:read.', '<p>SnapshotSecretAlpha</p>', 'defuddle', 'm6-snap-a'),
      (${snapB}, ${spaceId}, ${docB}, 'PrivateBetaSnapshot must never leak across Agent Grants.', '<p>PrivateBetaSnapshot</p>', 'defuddle', 'm6-snap-b')`;

    await db.client`insert into public.highlights (id, space_id, document_id, text, location_start, location_end, chapter, anchor, content_hash) values
      (${hlA1}, ${spaceId}, ${docA}, 'ActiveRecallAlpha strengthens memory traces more than rereading.', 'loc 12', 'loc 14', 'Chapter 1', ${JSON.stringify(
        {
          snapshotId: snapA,
          exact:
            "ActiveRecallAlpha strengthens memory traces more than rereading.",
          prefix: "",
          suffix: "",
          startOffset: 0,
          endOffset: 65,
        },
      )}::jsonb, 'm6-hl-a1'),
      (${hlA2}, ${spaceId}, ${docA}, 'SpacedPodcastAlpha reinforces familiarity without testing recall.', 'loc 28', 'loc 30', 'Chapter 2', '{}'::jsonb, 'm6-hl-a2'),
      (${hlB}, ${spaceId}, ${docB}, 'ActiveRecallAlpha PrivateBetaHighlight confidential passage.', 'loc 90', null, null, '{}'::jsonb, 'm6-hl-b')`;

    await db.client`insert into public.notes (id, space_id, title, slug, body_markdown) values
      (${noteA}, ${spaceId}, 'M6 Retrieval Synthesis', 'm6-retrieval-synthesis', 'ActiveRecallAlpha summary in Project A.'),
      (${noteB}, ${spaceId}, 'M6 Private Synthesis', 'm6-private-synthesis', 'ActiveRecallAlpha PrivateBetaNote in Project B.')`;

    await db.client`insert into public.project_items (space_id, project_id, document_id, highlight_id, note_id) values
      (${spaceId}, ${projectA}, ${docA}, null, null),
      (${spaceId}, ${projectA}, null, null, ${noteA}),
      (${spaceId}, ${projectB}, ${docB}, null, null),
      (${spaceId}, ${projectB}, null, null, ${noteB})`;

    await db.client`insert into public.chunks (space_id, document_id, highlight_id, note_id, content) values
      (${spaceId}, ${docA}, null, null, 'SnapshotSecretAlpha proves full Snapshot access requires source:read.'),
      (${spaceId}, ${docA}, ${hlA1}, null, 'ActiveRecallAlpha strengthens memory traces more than rereading.'),
      (${spaceId}, ${docA}, ${hlA2}, null, 'SpacedPodcastAlpha reinforces familiarity without testing recall.'),
      (${spaceId}, null, null, ${noteA}, 'ActiveRecallAlpha summary in Project A.'),
      (${spaceId}, ${docB}, null, null, 'SnapshotSecretAlpha PrivateBetaSnapshot secret chunk.'),
      (${spaceId}, ${docB}, ${hlB}, null, 'ActiveRecallAlpha PrivateBetaHighlight confidential passage.'),
      (${spaceId}, null, null, ${noteB}, 'ActiveRecallAlpha PrivateBetaNote in Project B.')`;

    await db.client`insert into public.learning_enrolments (space_id, highlight_id, note_id, status) values
      (${spaceId}, ${hlA1}, null, 'active'),
      (${spaceId}, ${hlA2}, null, 'active'),
      (${spaceId}, ${hlB}, null, 'active')`;

    await db.client`insert into public.recall_cards (id, space_id, highlight_id, mode, front, back, due_at) values
      (${cardClearA}, ${spaceId}, ${hlA1}, 'qa', 'Why does ActiveRecallAlpha beat rereading?', 'Active retrieval strengthens memory traces.', now() - interval '2 hours'),
      (${cardUnclearA}, ${spaceId}, ${hlA2}, 'qa', 'How does SpacedPodcastAlpha interact with FSRS?', 'Passive listening builds familiarity without testing recall.', now() - interval '1 hour'),
      (${cardB}, ${spaceId}, ${hlB}, 'qa', 'Private Project B card', 'Private answer', now() - interval '1 hour')`;

    const keys = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(keys.publicKey)),
      kid: "m6-e2e-key",
      alg: "ES256",
      use: "sig",
    };
    ownerJwt = await new SignJWT({ role: "authenticated" })
      .setSubject(userId)
      .setProtectedHeader({ alg: "ES256", kid: "m6-e2e-key" })
      .setIssuedAt()
      .setExpirationTime("30m")
      .sign(keys.privateKey);

    let apiApp: ReturnType<typeof createApiApp> | null = null;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        if (apiApp === null) return new Response("Starting", { status: 503 });
        return apiApp.fetch(request);
      },
    });
    baseUrl = `http://127.0.0.1:${String(server.port)}`;
    apiApp = createApiApp({
      spaceDb: db,
      issuerBaseUrl: baseUrl,
      portalBaseUrl: `${baseUrl}/portal`,
      jobTransport: createInMemoryJobTransport(),
      jwks: {
        jwksUrl: "https://jwks.local/m6-e2e",
        fetchFn: async () => Response.json({ keys: [jwk] }),
      },
    });
  });

  afterAll(async () => {
    server?.stop(true);
    await db.client`delete from auth.users where id = ${userId}`;
    for (const name of createdClientNames) {
      await db.client`delete from private.oauth_clients where name = ${name}`;
    }
    await db.close();
  });

  test("proves OAuth Project A isolation, source:read toggle, spaced-retrieval game, pending owner confirmation, exposure-only podcast brief, audit log, and revocation [control:practice-replay] [criterion:B22-M6-E2E-1] [prop:b22-game-podcast-fsrs] [prop:b22-pilot-m6-e2e] [control:b22-game-podcast-fsrs] [control:b22-pilot-m6-e2e]", async () => {
    const prmRes = await fetch(
      `${baseUrl}/.well-known/oauth-protected-resource`,
    );
    expect(prmRes.status).toBe(200);
    expect(await prmRes.json()).toMatchObject({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
    });

    const asRes = await fetch(
      `${baseUrl}/.well-known/oauth-authorization-server`,
    );
    expect(asRes.status).toBe(200);
    expect(await asRes.json()).toMatchObject({
      issuer: baseUrl,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
    });

    const studyGrant = await issueOAuthGrant(
      "M6 Study Client",
      [projectA],
      [
        "projects:read",
        "documents:read",
        "highlights:read",
        "brain:read",
        "recall:read",
        "recall:write",
      ],
    );

    const studyClient = await connectMcpClient(
      `${baseUrl}/mcp`,
      studyGrant.accessToken,
    );
    try {
      const tools = await studyClient.client.listTools();
      const toolNames = tools.tools.map((tool) => tool.name);
      expect(toolNames).toContain("projects_list");
      expect(toolNames).toContain("projects_get");
      expect(toolNames).toContain("documents_get");
      expect(toolNames).toContain("highlights_list");
      expect(toolNames).toContain("library_search");
      expect(toolNames).toContain("review_daily");
      expect(toolNames).toContain("review_record_events");
      expect(toolNames).not.toContain("space_me");
      expect(toolNames).not.toContain("grants_list");
      expect(toolNames).not.toContain("recall_submit_review");
      expect(toolNames).not.toContain("review_list_pending_agent_reviews");

      const prompts = await studyClient.client.listPrompts();
      expect(prompts.prompts.map((prompt) => prompt.name)).toEqual([
        "almetia_spaced_retrieval_game",
        "almetia_study_podcast_brief",
      ]);

      const listedProjects = ProjectsListSchema.parse(
        (
          await studyClient.client.callTool({
            name: "projects_list",
            arguments: {},
          })
        ).structuredContent,
      );
      expect(listedProjects.projects.map((p) => p.id)).toEqual([projectA]);

      const searchNoSourceCall = await studyClient.client.callTool({
        name: "library_search",
        arguments: {
          query: "ActiveRecallAlpha",
          brainStatuses: ["evergreen"],
        },
      });
      const searchNoSource = LibrarySearchSchema.parse(
        searchNoSourceCall.structuredContent,
      );
      expect(searchNoSource.hits.length).toBeGreaterThanOrEqual(2);
      expect(
        JSON.stringify(searchNoSourceCall.structuredContent),
      ).not.toContain("PrivateBeta");
      for (const hit of searchNoSource.hits) {
        expect(hit.id).not.toBe(docB);
        expect(hit.id).not.toBe(hlB);
        expect(hit.id).not.toBe(noteB);
        expect(hit.citation.projectIds).toEqual([projectA]);
      }

      const snapshotSearchBlocked = LibrarySearchSchema.parse(
        (
          await studyClient.client.callTool({
            name: "library_search",
            arguments: { query: "SnapshotSecretAlpha" },
          })
        ).structuredContent,
      );
      expect(snapshotSearchBlocked.hits).toEqual([]);

      const docARes = DocumentsGetSchema.parse(
        (
          await studyClient.client.callTool({
            name: "documents_get",
            arguments: { documentId: docA },
          })
        ).structuredContent,
      );
      expect(docARes.sourceTextRedacted).toBe(true);
      expect(docARes.snapshot).toBeNull();
      expect(docARes.citation.projectIds).toEqual([projectA]);

      const docBRes = await studyClient.client.callTool({
        name: "documents_get",
        arguments: { documentId: docB },
      });
      expect(docBRes.isError).toBe(true);

      const hlList = HighlightsListSchema.parse(
        (
          await studyClient.client.callTool({
            name: "highlights_list",
            arguments: { limit: 20 },
          })
        ).structuredContent,
      );
      expect(hlList.highlights.map((h) => h.id).sort()).toEqual(
        [hlA1, hlA2].sort(),
      );

      const daily = DailyReviewSchema.parse(
        (
          await studyClient.client.callTool({
            name: "review_daily",
            arguments: { projectId: projectA, recallLimit: 5 },
          })
        ).structuredContent,
      );
      expect(daily.recall.map((card) => card.cardId).sort()).toEqual(
        [cardClearA, cardUnclearA].sort(),
      );

      expect(
        daily.recall.find((item) => item.cardId === cardUnclearA),
      ).toMatchObject({
        appUrl: `${baseUrl}/portal/documents/${docA}?highlight=${hlA2}`,
        citation: { kind: "highlight", documentId: docA, highlightId: hlA2 },
      });
      const gamePrompt = await studyClient.client.getPrompt({
        name: "almetia_spaced_retrieval_game",
        arguments: { projectId: projectA, rounds: "2" },
      });
      expect(gamePrompt.messages[0]?.content.type).toBe("text");
      if (gamePrompt.messages[0]?.content.type === "text") {
        expect(gamePrompt.messages[0].content.text).toContain("2-round");
        expect(gamePrompt.messages[0].content.text).toContain(projectA);
        expect(gamePrompt.messages[0].content.text).toContain("evidence");
        expect(gamePrompt.messages[0].content.text).toContain(
          "pending_confirmation",
        );
      }

      const [clearBefore] = await db.client<{ reps: number }[]>`
        select reps from public.recall_cards where id = ${cardClearA}
      `;
      const [unclearBefore] = await db.client<
        { reps: number; stability: number; due_at: Date | string }[]
      >`
        select reps, stability, due_at from public.recall_cards where id = ${cardUnclearA}
      `;
      expect(clearBefore?.reps).toBe(0);
      expect(unclearBefore?.reps).toBe(0);

      const clearOutcome = RecordEventsStructuredSchema.parse(
        (
          await studyClient.client.callTool({
            name: "review_record_events",
            arguments: {
              events: [
                {
                  mode: "recall",
                  clientEventId: randomUUID(),
                  cardId: cardClearA,
                  rating: 3,
                  reviewedAt: new Date().toISOString(),
                  evidence: {
                    prompt: "Why does ActiveRecallAlpha beat rereading?",
                    userResponse:
                      "Retrieving from memory strengthens memory traces more than rereading.",
                    rationale:
                      "Matches the verbatim Highlight accurately and completely.",
                    confidence: "clear",
                  },
                },
              ],
            },
          })
        ).structuredContent,
      );
      expect(clearOutcome.outcomes[0]?.status).toBe("recorded");

      const [clearAfter] = await db.client<{ reps: number }[]>`
        select reps from public.recall_cards where id = ${cardClearA}
      `;
      expect(clearAfter?.reps).toBe(1);

      const answer = {
        name: "review_record_events",
        arguments: {
          events: [
            {
              mode: "recall",
              clientEventId: randomUUID(),
              cardId: cardUnclearA,
              rating: 3,
              reviewedAt: new Date().toISOString(),
              evidence: {
                prompt: "How does SpacedPodcastAlpha interact with FSRS?",
                userResponse: "Maybe it helps a bit with memory?",
                rationale:
                  "User did not mention familiarity versus active retrieval.",
                confidence: "unclear",
              },
            },
          ],
        },
      };
      const submitAnswer = async () =>
        RecordEventsStructuredSchema.parse(
          (await studyClient.client.callTool(answer)).structuredContent,
        );
      const unclearOutcome = await submitAnswer();
      expect(await submitAnswer()).toEqual(unclearOutcome);
      const pendingEntry = unclearOutcome.outcomes[0];
      expect(pendingEntry?.status).toBe("pending_confirmation");
      const pendingReviewId =
        pendingEntry?.status === "pending_confirmation"
          ? pendingEntry.pendingReviewId
          : "";
      expect(pendingReviewId.length).toBeGreaterThan(0);

      const [unclearStillHeld] = await db.client<
        { reps: number; stability: number; due_at: Date | string }[]
      >`
        select reps, stability, due_at from public.recall_cards where id = ${cardUnclearA}
      `;
      expect(unclearStillHeld?.reps).toBe(0);
      expect(unclearStillHeld?.stability).toBe(unclearBefore?.stability);
      expect(new Date(unclearStillHeld?.due_at ?? 0).getTime()).toBe(
        new Date(unclearBefore?.due_at ?? 0).getTime(),
      );

      const listPendingRes = await fetch(
        `${baseUrl}/v1/review/pending-agent-reviews`,
        {
          headers: { authorization: `Bearer ${ownerJwt}` },
        },
      );
      expect(listPendingRes.status).toBe(200);
      const pendingList = ListPendingResponseSchema.parse(
        await listPendingRes.json(),
      );
      expect(
        pendingList.pendingReviews.some((r) => r.id === pendingReviewId),
      ).toBe(true);

      const resolveRes = await fetch(
        `${baseUrl}/v1/review/pending-agent-reviews/resolve`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerJwt}`,
          },
          body: JSON.stringify({
            id: pendingReviewId,
            action: "adjust",
            rating: 2,
          }),
        },
      );
      expect(resolveRes.status).toBe(200);
      const resolved = ResolvePendingResponseSchema.parse(
        await resolveRes.json(),
      );
      expect(resolved.pendingReview.status).toBe("adjusted");
      expect(resolved.card?.reps).toBe(1);

      const podcastPrompt = await studyClient.client.getPrompt({
        name: "almetia_study_podcast_brief",
        arguments: {
          projectId: projectA,
          minutes: "8",
          topic: "Spaced Retrieval",
        },
      });
      expect(podcastPrompt.messages[0]?.content.type).toBe("text");
      if (podcastPrompt.messages[0]?.content.type === "text") {
        expect(podcastPrompt.messages[0].content.text).toContain("8-minute");
        expect(podcastPrompt.messages[0].content.text).toContain(
          "Spaced Retrieval",
        );
        expect(podcastPrompt.messages[0].content.text).toContain(
          'mode: "exposure"',
        );
        expect(podcastPrompt.messages[0].content.text).toContain(
          'surface: "agent"',
        );
        expect(podcastPrompt.messages[0].content.text).toContain("source:read");
      }

      const cardsBeforeExposure = await db.client<
        {
          id: string;
          reps: number;
          stability: number;
          difficulty: number;
          due_at: Date | string;
        }[]
      >`
        select id, reps, stability, difficulty, due_at
        from public.recall_cards
        where id in (${cardClearA}, ${cardUnclearA})
        order by id
      `;

      const exposureOutcome = RecordEventsStructuredSchema.parse(
        (
          await studyClient.client.callTool({
            name: "review_record_events",
            arguments: {
              events: [
                {
                  mode: "exposure",
                  clientEventId: randomUUID(),
                  subject: { kind: "highlight", highlightId: hlA1 },
                  reviewedAt: new Date().toISOString(),
                  surface: "agent",
                },
                {
                  mode: "exposure",
                  clientEventId: randomUUID(),
                  subject: { kind: "highlight", highlightId: hlA2 },
                  reviewedAt: new Date().toISOString(),
                  surface: "agent",
                },
              ],
            },
          })
        ).structuredContent,
      );
      expect(exposureOutcome.outcomes.map((o) => o.status)).toEqual([
        "recorded",
        "recorded",
      ]);

      const cardsAfterExposure = await db.client<
        {
          id: string;
          reps: number;
          stability: number;
          difficulty: number;
          due_at: Date | string;
        }[]
      >`
        select id, reps, stability, difficulty, due_at
        from public.recall_cards
        where id in (${cardClearA}, ${cardUnclearA})
        order by id
      `;
      expect(cardsAfterExposure).toEqual(cardsBeforeExposure);
    } finally {
      await studyClient.close();
    }

    const sourceElevatedGrant = await issueOAuthGrant(
      "M6 Source Elevated Client",
      [projectA],
      ["documents:read", "brain:read", "source:read"],
    );
    const sourceClient = await connectMcpClient(
      `${baseUrl}/mcp`,
      sourceElevatedGrant.accessToken,
    );
    try {
      const elevatedPrompts = await sourceClient.client.listPrompts();
      expect(elevatedPrompts.prompts).toEqual([]);

      const docAElevated = DocumentsGetSchema.parse(
        (
          await sourceClient.client.callTool({
            name: "documents_get",
            arguments: { documentId: docA },
          })
        ).structuredContent,
      );
      expect(docAElevated.sourceTextRedacted).toBe(false);
      expect(docAElevated.snapshot?.markdownContent).toContain(
        "SnapshotSecretAlpha",
      );

      const snapshotSearchElevatedCall = await sourceClient.client.callTool({
        name: "library_search",
        arguments: { query: "SnapshotSecretAlpha" },
      });
      const snapshotSearchElevated = LibrarySearchSchema.parse(
        snapshotSearchElevatedCall.structuredContent,
      );
      expect(snapshotSearchElevated.hits.length).toBeGreaterThanOrEqual(1);
      expect(
        JSON.stringify(snapshotSearchElevatedCall.structuredContent),
      ).not.toContain("PrivateBeta");
      for (const hit of snapshotSearchElevated.hits) {
        expect(hit.kind).toBe("document");
        expect(hit.id).toBe(docA);
        expect(hit.citation.projectIds).toEqual([]);
      }

      const docBStillHidden = await sourceClient.client.callTool({
        name: "documents_get",
        arguments: { documentId: docB },
      });
      expect(docBStillHidden.isError).toBe(true);
    } finally {
      await sourceClient.close();
    }

    const auditRes = await fetch(
      `${baseUrl}/v1/grants/events?id=${encodeURIComponent(studyGrant.grantId)}`,
      {
        headers: { authorization: `Bearer ${ownerJwt}` },
      },
    );
    expect(auditRes.status).toBe(200);
    const audit = GrantEventsResponseSchema.parse(await auditRes.json());
    const doors = new Set(audit.events.map((event) => event.door));
    expect(doors.has("projects.list")).toBe(true);
    expect(doors.has("documents.get")).toBe(true);
    expect(doors.has("review.daily")).toBe(true);
    expect(doors.has("review.recordEvents")).toBe(true);

    const revokeRes = await fetch(`${baseUrl}/v1/grants/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({ id: studyGrant.grantId }),
    });
    expect(revokeRes.status).toBe(200);

    const revokedMcpRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${studyGrant.accessToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    expect(revokedMcpRes.status).toBe(403);
  });

  test("distinguishes client setup from verified journeys [control:assistant-guides] [criterion:B22-DOCS-1] [control:b22-docs-recipes]", async () => {
    const [metaRaw, apiDocs, recipeDocs] = await Promise.all([
      readFile(resolve(REPO_ROOT, "apps/docs/content/docs/meta.json"), "utf8"),
      readFile(
        resolve(REPO_ROOT, "apps/docs/content/docs/api-and-mcp.mdx"),
        "utf8",
      ),
      readFile(
        resolve(REPO_ROOT, "apps/docs/content/docs/agent-recipes.mdx"),
        "utf8",
      ),
    ]);

    const meta = z
      .object({ pages: z.array(z.string()) })
      .parse(JSON.parse(metaRaw));
    expect(meta.pages).toContain("agent-recipes");
    expect(apiDocs).toContain("/agent-recipes");
    expect(apiDocs).toContain("## Connect an assistant");
    expect(apiDocs).toContain("offline_access");
    expect(apiDocs).toContain("Omit `scope`");
    expect(apiDocs).toContain("`scope=offline_access`");
    expect(apiDocs).toContain("`invalid_scope`");
    expect(apiDocs).toContain("Entire library");
    expect(apiDocs).toContain("captures_get");
    expect(apiDocs).toContain("webCopyStatus");
    expect(apiDocs).not.toContain("Two-step capture into granted");
    expect(apiDocs).toContain("/v1/review/events");
    expect(apiDocs).not.toContain("highlights?edit=");
    for (const page of [apiDocs, recipeDocs]) {
      expect(page).toContain("ChatGPT");
      expect(page).toContain("/review");
      expect(page).not.toContain("## Verified client");
    }
    expect(recipeDocs).toContain("almetia_spaced_retrieval_game");
    expect(recipeDocs).toContain("almetia_study_podcast_brief");
    for (const client of [
      "Claude Desktop",
      "Cursor",
      "Windsurf",
      "Codex CLI",
    ]) {
      expect(recipeDocs).toContain(client);
    }
  });
});
