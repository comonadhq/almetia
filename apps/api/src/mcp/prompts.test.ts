import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import { API_SCOPES, type ApiScope } from "@almetia/schemas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { createApiApp } from "../app";
import { buildRecipePrompt, eligibleMcpRecipePrompts } from "./prompts";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function connectMcpClient(mcpUrl: string, accessToken: string) {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: { authorization: `Bearer ${accessToken}` },
    },
  });
  const client = new Client({
    name: "almetia-b22-prompts-test",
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

describe("B22 MCP recipe prompt builders and scope-gated transport", () => {
  const userId = randomUUID();
  const projectA = randomUUID();
  let db: SpaceDb;
  let spaceId = "";
  let baseUrl = "";
  let server: ReturnType<typeof Bun.serve> | null = null;
  let ownerJwt = "";

  const createGrantedToken = async (
    label: string,
    operations: readonly ApiScope[],
  ): Promise<string> => {
    const rawToken = `alm_pat_${randomUUID()}`;
    const patId = randomUUID();
    await db.client`
      insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${patId}, ${spaceId}, ${label}, ${sha256Hex(rawToken)}, ${[...API_SCOPES]})
    `;
    const grantResp = await fetch(`${baseUrl}/v1/grants`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({
        label,
        projectIds: [projectA],
        operations,
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        credential: { kind: "pat", apiTokenId: patId },
      }),
    });
    expect(grantResp.status).toBe(200);
    z.object({ id: z.uuid() }).parse(await grantResp.json());
    return rawToken;
  };

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 6 });
    await db.client`insert into auth.users (id, email) values (${userId}, ${`b22-prompts-${userId}@almetia.test`})`;
    const [space] = await db.client<{ id: string }[]>`
      select id from public.spaces where owner_id = ${userId}
    `;
    if (space === undefined) throw new Error("Missing Space for B22 prompts");
    spaceId = space.id;
    await db.client`insert into public.projects (id, space_id, name) values (${projectA}, ${spaceId}, 'B22 Study Project')`;

    const kp = await generateKeyPair("ES256");
    const jwk = await exportJWK(kp.publicKey);
    jwk.kid = "b22-prompts-key";
    jwk.alg = "ES256";
    jwk.use = "sig";

    ownerJwt = await new SignJWT({ sub: userId, role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b22-prompts-key" })
      .setIssuer("https://supabase.local/auth/v1")
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(kp.privateKey);

    const jwksFetch = (async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const app = createApiApp({
      spaceDb: db,
      jwks: { jwksUrl: "https://jwks.local/b22-prompts", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
      portalBaseUrl: "https://reader.almetia.test/",
    });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.fetch(request),
    });
    baseUrl = `http://127.0.0.1:${String(server.port)}`;
  });

  afterAll(async () => {
    if (server !== null) server.stop(true);
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  });

  test("pure builders reference only granted tools and preserve ADR 0008 FSRS boundaries [prop:b22-prompt-scope-gate] [control:b22-prompt-scope-gate]", () => {
    expect(eligibleMcpRecipePrompts(["documents:read"])).toEqual([]);

    const minimalPodcast = buildRecipePrompt(
      {
        name: "almetia_study_podcast_brief",
        args: { projectId: projectA, minutes: 12 },
      },
      ["highlights:read", "projects:read"],
    );
    const minimalText = minimalPodcast.messages[0]?.content.text ?? "";
    expect(minimalText).toContain("library_search");
    expect(minimalText).toContain(`projectIds: ["${projectA}"]`);
    expect(minimalText).toContain("appUrl");
    expect(minimalText).toContain("projects_get");
    expect(minimalText).toContain("highlights_list");
    expect(minimalText).toContain("12-minute");
    expect(minimalText).not.toContain("review_daily");
    expect(minimalText).not.toContain("brain_related_highlights");
    expect(minimalText).not.toContain("review_record_events");
    expect(minimalText).not.toContain("documents_get");

    const unscopedPodcast = buildRecipePrompt(
      { name: "almetia_study_podcast_brief", args: {} },
      ["highlights:read", "projects:read"],
    );
    expect(unscopedPodcast.messages[0]?.content.text ?? "").toContain(
      "projects_list",
    );

    const enrichedPodcast = buildRecipePrompt(
      {
        name: "almetia_study_podcast_brief",
        args: { projectId: projectA, minutes: 15, topic: "Memory" },
      },
      [
        "highlights:read",
        "projects:read",
        "recall:read",
        "brain:read",
        "recall:write",
        "documents:read",
        "source:read",
      ],
    );
    const enrichedText = enrichedPodcast.messages[0]?.content.text ?? "";
    expect(enrichedText).toContain("review_daily");
    expect(enrichedText).toContain("brain_related_highlights");
    expect(enrichedText).toContain("documents_get");
    expect(enrichedText).toContain("review_record_events");
    expect(enrichedText).toContain('mode: "exposure"');
    expect(enrichedText).toContain('surface: "agent"');
    expect(enrichedText).toContain('never submit `mode: "recall"`');

    const game = buildRecipePrompt(
      { name: "almetia_spaced_retrieval_game", args: { rounds: 7 } },
      ["recall:read", "highlights:read", "recall:write", "brain:write"],
      { grantScopeKind: "selected_projects" },
    );
    const gameText = game.messages[0]?.content.text ?? "";
    expect(gameText).toContain("7-round");
    expect(gameText).toContain("review_daily");
    expect(gameText).toContain("highlights_list");
    expect(gameText).toContain("review_record_events");
    expect(gameText).toContain("evidence");
    expect(gameText).toContain("pending_confirmation");
    expect(gameText).not.toContain("projects_list");
    expect(gameText).not.toContain("brain_related_highlights");
    expect(gameText).not.toContain("notes_create");

    const gameWithCapture = buildRecipePrompt(
      {
        name: "almetia_spaced_retrieval_game",
        args: { projectId: projectA, rounds: 4 },
      },
      [
        "recall:read",
        "highlights:read",
        "recall:write",
        "projects:read",
        "capture:write",
      ],
      { grantScopeKind: "selected_projects" },
    );
    expect(gameWithCapture.messages[0]?.content.text ?? "").toContain(
      "notes_create",
    );
    const personal = buildRecipePrompt(
      { name: "almetia_spaced_retrieval_game", args: {} },
      ["recall:read", "highlights:read", "recall:write"],
    );
    const personalText = personal.messages[0]?.content.text ?? "";
    expect(personalText).toContain("/review");
    expect(personalText).not.toContain("pending_confirmation");
  });

  test("serves scope-gated listPrompts and strictly validated getPrompt over Streamable HTTP [criterion:B22-PROMPTS-1] [prop:b22-mcp-prompt-transport] [control:b22-mcp-prompt-transport] [control:agent-practice]", async () => {
    const docsOnlyToken = await createGrantedToken("Docs Only", [
      "documents:read",
    ]);
    const docsClient = await connectMcpClient(`${baseUrl}/mcp`, docsOnlyToken);
    try {
      const listed = await docsClient.client.listPrompts();
      expect(listed.prompts).toEqual([]);
      const instructions = docsClient.client.getInstructions() ?? "";
      expect(instructions).toContain("library_search");
      expect(instructions).toContain("appUrl");
      expect(instructions).not.toContain("review_daily");
      expect(instructions).not.toContain("review_record_events");
      let blockedErr = "";
      try {
        await docsClient.client.getPrompt({
          name: "almetia_study_podcast_brief",
        });
      } catch (error) {
        blockedErr = error instanceof Error ? error.message : String(error);
      }
      expect(blockedErr).toContain("not found");
    } finally {
      await docsClient.close();
    }

    const gameOnlyToken = await createGrantedToken("Game Coach", [
      "recall:write",
      "highlights:read",
    ]);
    const gameClient = await connectMcpClient(`${baseUrl}/mcp`, gameOnlyToken);
    try {
      const listed = await gameClient.client.listPrompts();
      expect(listed.prompts.map((p) => p.name)).toEqual([
        "almetia_spaced_retrieval_game",
      ]);

      const defaultRendered = await gameClient.client.getPrompt({
        name: "almetia_spaced_retrieval_game",
      });
      expect(defaultRendered.messages[0]?.content.type).toBe("text");
      if (defaultRendered.messages[0]?.content.type === "text") {
        expect(defaultRendered.messages[0].content.text).toContain("5-round");
        const { tools } = await gameClient.client.listTools();
        const names = tools.map(({ name }) => name);
        for (const text of [
          gameClient.client.getInstructions() ?? "",
          defaultRendered.messages[0].content.text,
        ]) {
          for (const tool of [
            "library_search",
            "review_daily",
            "review_record_events",
          ]) {
            expect(names).toContain(tool);
            expect(text).toContain(tool);
          }
          expect(text).toContain("appUrl");
          expect(text).toContain("one question at a time");
          expect(text).toContain("observed answer once");
          expect(text).toContain("same `clientEventId`");
          expect(text).toContain("unclear");
          expect(text).toContain("https://reader.almetia.test/review");
          expect(text).toContain("pending_confirmation");
          expect(text).toContain("reviewedAt");
          expect(text).not.toContain("projects_list");
          expect(text).not.toContain("notes_create");
          expect(text).not.toContain("documents_get");
          expect(text).not.toContain("review_resolve_pending_agent_review");
        }
      }

      const customRounds = await gameClient.client.getPrompt({
        name: "almetia_spaced_retrieval_game",
        arguments: { rounds: "6" },
      });
      if (customRounds.messages[0]?.content.type === "text") {
        expect(customRounds.messages[0].content.text).toContain("6-round");
      }

      let missingProjectsReadErr = "";
      try {
        await gameClient.client.getPrompt({
          name: "almetia_spaced_retrieval_game",
          arguments: { projectId: projectA },
        });
      } catch (error) {
        missingProjectsReadErr =
          error instanceof Error ? error.message : String(error);
      }
      expect(missingProjectsReadErr).toContain("projects:read");

      let invalidRoundsErr = "";
      try {
        await gameClient.client.getPrompt({
          name: "almetia_spaced_retrieval_game",
          arguments: { rounds: "99" },
        });
      } catch (error) {
        invalidRoundsErr =
          error instanceof Error ? error.message : String(error);
      }
      expect(invalidRoundsErr).toContain("rounds");

      let unknownArgErr = "";
      try {
        await gameClient.client.getPrompt({
          name: "almetia_spaced_retrieval_game",
          arguments: { extra: "bad" },
        });
      } catch (error) {
        unknownArgErr = error instanceof Error ? error.message : String(error);
      }
      expect(unknownArgErr).toContain("Invalid arguments");
    } finally {
      await gameClient.close();
    }

    const fullStudyToken = await createGrantedToken("Full Study Agent", [
      "projects:read",
      "highlights:read",
      "recall:write",
      "brain:read",
    ]);
    const fullClient = await connectMcpClient(`${baseUrl}/mcp`, fullStudyToken);
    try {
      const listed = await fullClient.client.listPrompts();
      expect(listed.prompts.map((p) => p.name)).toEqual([
        "almetia_spaced_retrieval_game",
        "almetia_study_podcast_brief",
      ]);

      const podcast = await fullClient.client.getPrompt({
        name: "almetia_study_podcast_brief",
        arguments: {
          projectId: projectA,
          minutes: "14",
          topic: "Active Recall",
        },
      });
      if (podcast.messages[0]?.content.type === "text") {
        expect(podcast.messages[0].content.text).toContain("14-minute");
        expect(podcast.messages[0].content.text).toContain("Active Recall");
        expect(podcast.messages[0].content.text).toContain(projectA);
        expect(podcast.messages[0].content.text).toContain('mode: "exposure"');
      }

      let badMinutesErr = "";
      try {
        await fullClient.client.getPrompt({
          name: "almetia_study_podcast_brief",
          arguments: { minutes: "2" },
        });
      } catch (error) {
        badMinutesErr = error instanceof Error ? error.message : String(error);
      }
      expect(badMinutesErr).toContain("minutes");
    } finally {
      await fullClient.close();
    }
  });
});
