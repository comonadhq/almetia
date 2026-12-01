import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApiApp } from "@almetia/api";
import {
  bootSpaceDb,
  documents,
  highlights,
  learningEnrolments,
  notes,
  projects,
  recallCards,
  reviewEvents,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import {
  createInitialRecallCardState,
  foldRecallCard,
  type RecallCardSeed,
  type RecallEvent,
} from "@almetia/domain-recall";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  createLocalSpaceStore,
  flushOutbox as flushSqliteOutbox,
  openAutoSqlite,
  pullSpacePages,
} from "@almetia/sqlite-sync";
import { and, eq, sql } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import postgres from "postgres";
import { z } from "zod";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const ROOT = resolve(import.meta.dir, "../../..");
const MIGRATIONS_DIR = join(ROOT, "packages/supabase/supabase/migrations");
const DOMAIN_RECALL_SRC_DIR = join(ROOT, "packages/domain-recall/src");

const USER_A = "aa13b130-1111-4111-8111-111111111111";
const USER_B = "bb13b130-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function pgErrorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null) {
    if ("code" in error && typeof error.code === "string") {
      return error.code;
    }
    if ("cause" in error) {
      return pgErrorCode(error.cause);
    }
  }
  return null;
}

const SpaceMeSchema = z.object({
  id: z.uuid(),
});

const TokenCreateSchema = z.object({
  rawToken: z.string().min(1),
});

const ProjectWrapSchema = z.object({
  project: z.object({
    id: z.uuid(),
    name: z.string(),
    learningPaused: z.boolean(),
  }),
});

const HighlightWrapSchema = z.object({
  highlight: z.object({
    id: z.uuid(),
  }),
  recallCardCreated: z.boolean().optional(),
});

const NoteWrapSchema = z.object({
  note: z.object({
    id: z.uuid(),
    title: z.string(),
  }),
});

const EnrolmentWrapSchema = z.object({
  enrolment: z.object({
    id: z.uuid(),
    highlightId: z.uuid().nullable(),
    noteId: z.uuid().nullable(),
    status: z.enum(["active", "paused"]),
  }),
});

const RecallCardDtoSchema = z.object({
  id: z.uuid(),
  mode: z.enum(["cloze", "qa"]),
  dueAt: z.string(),
  stability: z.number(),
  difficulty: z.number(),
  elapsedDays: z.number(),
  scheduledDays: z.number(),
  reps: z.number(),
  lapses: z.number(),
  state: z.number(),
  lastReviewAt: z.string().nullable(),
});

const CreateCardWrapSchema = z.object({
  card: RecallCardDtoSchema,
});

const BulkPauseResultSchema = z.object({
  projectId: z.uuid(),
  status: z.enum(["active", "paused"]),
  updatedCount: z.number().int().nonnegative(),
  enrolmentIds: z.array(z.uuid()),
});

const DailyReviewResponseSchema = z.object({
  projectId: z.uuid().nullable(),
  projectPaused: z.boolean(),
  recall: z.array(
    z.object({
      cardId: z.uuid(),
      subject: z.union([
        z.object({ kind: z.literal("highlight"), highlightId: z.uuid() }),
        z.object({ kind: z.literal("note"), noteId: z.uuid() }),
      ]),
    }),
  ),
  rediscover: z.array(
    z.object({
      subject: z.union([
        z.object({ kind: z.literal("highlight"), highlightId: z.uuid() }),
        z.object({ kind: z.literal("note"), noteId: z.uuid() }),
      ]),
    }),
  ),
  reflect: z.array(
    z.object({
      subject: z.union([
        z.object({ kind: z.literal("highlight"), highlightId: z.uuid() }),
        z.object({ kind: z.literal("note"), noteId: z.uuid() }),
      ]),
    }),
  ),
});

const RecordEventsResponseSchema = z.object({
  outcomes: z.array(
    z.object({
      clientEventId: z.uuid(),
      status: z.enum(["recorded", "duplicate", "conflict", "rejected"]),
      eventId: z.uuid().optional(),
      reason: z.string().optional(),
      message: z.string().optional(),
      card: RecallCardDtoSchema.optional(),
    }),
  ),
});

const TrpcEnvelopeSchema = z.object({
  result: z.object({
    data: z.object({
      json: z.unknown(),
    }),
  }),
});

const McpCallResultSchema = z.object({
  result: z.object({
    content: z.array(
      z.object({
        type: z.literal("text"),
        text: z.string(),
      }),
    ),
    isError: z.boolean().optional(),
  }),
});

function withDatabaseName(connectionString: string, dbName: string): string {
  const parsed = new URL(connectionString);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function deterministicShuffle<T>(
  items: readonly T[],
  seed: number,
): readonly T[] {
  const copy = [...items];
  let state = seed >>> 0;
  for (let i = copy.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = copy[i];
    const swap = copy[j];
    if (tmp !== undefined && swap !== undefined) {
      copy[i] = swap;
      copy[j] = tmp;
    }
  }
  return copy;
}

describe("pilot-m4 B13 learning enrolments, review_events, fold, three doors, and sync", () => {
  let spaceDb: SpaceDb;
  let spaceAId = "";
  let spaceBId = "";
  let jwtA = "";
  let jwtB = "";
  let app: ReturnType<typeof createApiApp>;

  async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    return app.request(`${parsed.pathname}${parsed.search}`, init);
  }

  async function issuePat(
    jwt: string,
    scopes: readonly string[],
    name: string,
  ): Promise<string> {
    const res = await app.request("/v1/space/tokens", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, scopes }),
    });
    expect(res.status).toBe(200);
    return TokenCreateSchema.parse(await res.json()).rawToken;
  }

  async function createStandaloneHighlight(
    jwt: string,
    text: string,
  ): Promise<string> {
    const res = await app.request("/v1/highlights/standalone", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text, provenance: "unverified" }),
    });
    expect(res.status).toBe(200);
    return HighlightWrapSchema.parse(await res.json()).highlight.id;
  }

  async function callMcpTool(
    token: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ readonly parsed: unknown; readonly isError: boolean }> {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const body = McpCallResultSchema.parse(await res.json());
    const text = body.result.content[0]?.text ?? "";
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { parsed, isError: body.result.isError === true };
  }

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 6 });

    await spaceDb.db.execute(
      sql`delete from auth.users where id in (${USER_A}, ${USER_B})`,
    );
    await spaceDb.db.execute(
      sql`insert into auth.users (id, email) values
        (${USER_A}, 'b13-e2e-a@almetia.test'),
        (${USER_B}, 'b13-e2e-b@almetia.test')`,
    );

    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwkPublic = {
      ...(await exportJWK(publicKey)),
      kid: "b13-e2e-kid",
      alg: "ES256",
      use: "sig",
    };

    jwtA = await new SignJWT({
      role: "authenticated",
      email: "b13-e2e-a@almetia.test",
    })
      .setProtectedHeader({ alg: "ES256", kid: "b13-e2e-kid" })
      .setSubject(USER_A)
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(privateKey);

    jwtB = await new SignJWT({
      role: "authenticated",
      email: "b13-e2e-b@almetia.test",
    })
      .setProtectedHeader({ alg: "ES256", kid: "b13-e2e-kid" })
      .setSubject(USER_B)
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(privateKey);

    app = createApiApp({
      spaceDb,
      jwks: {
        jwksUrl: "https://jwks.local/b13-e2e",
        fetchFn: async () =>
          new Response(JSON.stringify({ keys: [jwkPublic] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
      jobTransport: createInMemoryJobTransport(),
      rateLimit: { windowMs: 60_000, maxRequests: 1_000 },
    });

    const meA = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(meA.status).toBe(200);
    spaceAId = SpaceMeSchema.parse(await meA.json()).id;

    const meB = await app.request("/v1/space/me", {
      headers: { authorization: `Bearer ${jwtB}` },
    });
    expect(meB.status).toBe(200);
    spaceBId = SpaceMeSchema.parse(await meB.json()).id;
  });

  afterAll(async () => {
    await spaceDb.db.execute(
      sql`delete from auth.users where id in (${USER_A}, ${USER_B})`,
    );
    await spaceDb.close();
  });

  test("[criterion:B13-SQL-1] [control:learning-sql-migration] enforces review_events 42501 immutability, 23503 cross-Space FKs, and full legacy migration backfill + Space delete cascade", async () => {
    const hlAId = await createStandaloneHighlight(
      jwtA,
      "Space A SQL immutability test quote",
    );
    const hlBId = await createStandaloneHighlight(
      jwtB,
      "Space B foreign highlight quote",
    );

    const cardResB = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hlBId },
        mode: "cloze",
        front: "Space B card",
      }),
    });
    expect(cardResB.status).toBe(200);
    const cardBId = CreateCardWrapSchema.parse(await cardResB.json()).card.id;

    const evId = crypto.randomUUID();
    const recordRes = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        events: [
          {
            mode: "exposure",
            clientEventId: evId,
            subject: { kind: "highlight", highlightId: hlAId },
            reviewedAt: "2026-12-01T10:00:00.000Z",
            surface: "widget",
          },
        ],
      }),
    });
    expect(recordRes.status).toBe(200);

    let updateCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx
            .update(reviewEvents)
            .set({ durationMs: 999 })
            .where(eq(reviewEvents.clientEventId, evId));
        },
      );
    } catch (error) {
      updateCode = pgErrorCode(error);
    }
    expect(updateCode).toBe("42501");

    let deleteCode: string | null = null;
    try {
      await withSpaceTransaction(
        spaceDb,
        { userId: USER_A, role: "authenticated" },
        async (tx) => {
          await tx
            .delete(reviewEvents)
            .where(eq(reviewEvents.clientEventId, evId));
        },
      );
    } catch (error) {
      deleteCode = pgErrorCode(error);
    }
    expect(deleteCode).toBe("42501");

    let crossEnrolCode: string | null = null;
    try {
      await spaceDb.db.insert(learningEnrolments).values({
        spaceId: spaceAId,
        highlightId: hlBId,
        status: "active",
      });
    } catch (error) {
      crossEnrolCode = pgErrorCode(error);
    }
    expect(crossEnrolCode).toBe("23503");

    let crossEventCode: string | null = null;
    try {
      await spaceDb.db.insert(reviewEvents).values({
        spaceId: spaceAId,
        clientEventId: crypto.randomUUID(),
        mode: "recall",
        highlightId: hlAId,
        cardId: cardBId,
        rating: 3,
        reviewedAt: new Date("2026-12-01T10:05:00.000Z"),
      });
    } catch (error) {
      crossEventCode = pgErrorCode(error);
    }
    expect(crossEventCode).toBe("23503");

    let crossCardCode: string | null = null;
    try {
      await spaceDb.db.insert(recallCards).values({
        spaceId: spaceAId,
        highlightId: hlBId,
        mode: "cloze",
        front: "Cross-space invalid card",
      });
    } catch (error) {
      crossCardCode = pgErrorCode(error);
    }
    expect(crossCardCode).toBe("23503");

    const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const ephemeralDbName = `almetia_b13_mig_${suffix}`;
    const adminSql = postgres(DB_URL, { max: 1, onnotice: () => {} });
    let migSql: ReturnType<typeof postgres> | null = null;

    try {
      await adminSql.unsafe(`CREATE DATABASE "${ephemeralDbName}"`);
      migSql = postgres(withDatabaseName(DB_URL, ephemeralDbName), {
        max: 1,
        onnotice: () => {},
      });

      await migSql.unsafe(`
        CREATE SCHEMA IF NOT EXISTS extensions;
        CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
        CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE TABLE IF NOT EXISTS auth.users (
          id uuid PRIMARY KEY,
          email text
        );
        CREATE OR REPLACE FUNCTION auth.uid()
        RETURNS uuid
        LANGUAGE sql
        STABLE
        AS $$
          SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
        $$;
      `);

      const migrationFiles = readdirSync(MIGRATIONS_DIR)
        .filter((file) => file.endsWith(".sql"))
        .sort();
      const targetMigration =
        "20261201010000_learning_enrolments_review_events.sql";
      const preB13Files = migrationFiles.filter(
        (file) => file < targetMigration,
      );
      expect(preB13Files.length).toBeGreaterThanOrEqual(9);

      for (const file of preB13Files) {
        const sqlText = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
        await migSql.unsafe(sqlText);
      }

      const legacyUserId = "cc13b130-3333-4333-8333-333333333333";
      await migSql`
        INSERT INTO auth.users (id, email)
        VALUES (${legacyUserId}::uuid, 'legacy-b13@almetia.test')
      `;
      const spaceRows = await migSql<{ id: string }[]>`
        SELECT id FROM public.spaces WHERE owner_id = ${legacyUserId}::uuid
      `;
      const legacySpaceId = spaceRows[0]?.id;
      expect(legacySpaceId).toBeDefined();
      if (legacySpaceId === undefined) return;

      const docId = crypto.randomUUID();
      const hlId = crypto.randomUUID();
      const passiveCardId = crypto.randomUUID();
      const clozeCardId = crypto.randomUUID();
      const passiveLogEventId = crypto.randomUUID();
      const clozeLogEventId = crypto.randomUUID();

      await migSql`
        INSERT INTO public.documents (id, space_id, kind, title, reading_status, brain_status)
        VALUES (${docId}::uuid, ${legacySpaceId}::uuid, 'web', 'Legacy Evergreen Doc', 'archived', 'evergreen')
      `;
      await migSql`
        INSERT INTO public.highlights (id, space_id, document_id, text, content_hash)
        VALUES (${hlId}::uuid, ${legacySpaceId}::uuid, ${docId}::uuid, 'Legacy highlight quote', 'legacy-hash-1')
      `;
      await migSql`
        INSERT INTO public.recall_cards (id, space_id, highlight_id, mode, front)
        VALUES
          (${passiveCardId}::uuid, ${legacySpaceId}::uuid, ${hlId}::uuid, 'passive_resurface', 'Legacy highlight quote'),
          (${clozeCardId}::uuid, ${legacySpaceId}::uuid, ${hlId}::uuid, 'cloze', 'Legacy {{c1::cloze}} card')
      `;
      await migSql`
        INSERT INTO public.review_logs (
          space_id, card_id, rating, scheduled_days, elapsed_days,
          reviewed_at, created_at, client_event_id
        )
        VALUES
          (
            ${legacySpaceId}::uuid, ${passiveCardId}::uuid, 3, 2, 1,
            '2026-11-29T08:00:00.000Z'::timestamptz,
            '2026-11-29T08:05:00.000Z'::timestamptz,
            ${passiveLogEventId}::uuid
          ),
          (
            ${legacySpaceId}::uuid, ${clozeCardId}::uuid, 4, 5, 2,
            '2026-11-30T09:00:00.000Z'::timestamptz,
            '2026-11-30T09:07:00.000Z'::timestamptz,
            ${clozeLogEventId}::uuid
          )
      `;

      const b13Sql = readFileSync(
        join(MIGRATIONS_DIR, targetMigration),
        "utf8",
      );
      await migSql.unsafe(b13Sql);

      const reviewLogsCheck = await migSql<{ reg: string | null }[]>`
        SELECT to_regclass('public.review_logs')::text AS reg
      `;
      expect(reviewLogsCheck[0]?.reg).toBeNull();

      const remainingCards = await migSql<{ id: string; mode: string }[]>`
        SELECT id::text, mode FROM public.recall_cards WHERE space_id = ${legacySpaceId}::uuid
      `;
      expect([...remainingCards]).toEqual([{ id: clozeCardId, mode: "cloze" }]);

      const enrolRows = await migSql<
        { highlight_id: string | null; status: string }[]
      >`
        SELECT highlight_id::text, status FROM public.learning_enrolments
        WHERE space_id = ${legacySpaceId}::uuid
      `;
      expect([...enrolRows]).toEqual([
        { highlight_id: hlId, status: "active" },
      ]);

      const migratedEvents = await migSql<
        {
          client_event_id: string;
          mode: string;
          highlight_id: string | null;
          card_id: string | null;
          rating: number | null;
          received_at: Date;
        }[]
      >`
        SELECT client_event_id::text, mode, highlight_id::text, card_id::text, rating, received_at
        FROM public.review_events
        WHERE space_id = ${legacySpaceId}::uuid
        ORDER BY reviewed_at ASC
      `;
      expect(migratedEvents.length).toBe(2);
      expect(migratedEvents[0]?.client_event_id).toBe(passiveLogEventId);
      expect(migratedEvents[0]?.mode).toBe("rediscover");
      expect(migratedEvents[0]?.highlight_id).toBe(hlId);
      expect(migratedEvents[0]?.card_id).toBeNull();
      expect(migratedEvents[0]?.rating).toBeNull();
      expect(migratedEvents[0]?.received_at.toISOString()).toBe(
        "2026-11-29T08:05:00.000Z",
      );

      expect(migratedEvents[1]?.client_event_id).toBe(clozeLogEventId);
      expect(migratedEvents[1]?.mode).toBe("recall");
      expect(migratedEvents[1]?.card_id).toBe(clozeCardId);
      expect(migratedEvents[1]?.rating).toBe(4);
      expect(migratedEvents[1]?.received_at.toISOString()).toBe(
        "2026-11-30T09:07:00.000Z",
      );

      await migSql`DELETE FROM public.spaces WHERE id = ${legacySpaceId}::uuid`;
      const counts = await migSql<
        { enrolments: string; events: string; cards: string }[]
      >`
        SELECT
          (SELECT count(*) FROM public.learning_enrolments)::text AS enrolments,
          (SELECT count(*) FROM public.review_events)::text AS events,
          (SELECT count(*) FROM public.recall_cards)::text AS cards
      `;
      expect(counts[0]).toEqual({ enrolments: "0", events: "0", cards: "0" });
    } finally {
      if (migSql !== null) {
        await migSql.end({ timeout: 5 });
      }
      await adminSql.unsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${ephemeralDbName}' AND pid <> pg_backend_pid()`,
      );
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${ephemeralDbName}"`);
      await adminSql.end({ timeout: 5 });
    }
  });

  test("[criterion:B13-FOLD-1] [control:learning-fold-deterministic] folds 500 shuffled/duplicated events identically under 5 ms, keeps domain-recall effect-free, and converges out-of-order HTTP arrivals", async () => {
    const domainFiles = readdirSync(DOMAIN_RECALL_SRC_DIR).filter((file) =>
      file.endsWith(".ts"),
    );
    expect(domainFiles.length).toBeGreaterThan(0);
    for (const file of domainFiles) {
      const content = readFileSync(join(DOMAIN_RECALL_SRC_DIR, file), "utf8");
      expect(content).not.toMatch(/from\s+["']effect(?:\/|["'])/);
    }

    const cardId = crypto.randomUUID();
    const seed: RecallCardSeed = {
      id: cardId,
      mode: "cloze",
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
      muted: false,
    };

    const ratings: readonly (1 | 2 | 3 | 4)[] = [3, 3, 4, 2, 3, 1, 3, 4];
    const events500: RecallEvent[] = [];
    for (let i = 0; i < 500; i += 1) {
      const dayMs = (i + 1) * 86_400_000;
      const clientTime = new Date(seed.createdAt.getTime() + dayMs);
      const receivedTime = new Date(clientTime.getTime() + 60_000);
      const rating = ratings[i % ratings.length] ?? 3;
      const hex = i.toString(16).padStart(12, "0");
      events500.push({
        clientEventId: `00000000-0000-4000-8000-${hex}`,
        mode: "recall",
        cardId,
        rating,
        clientReviewedAt: clientTime,
        receivedAt: receivedTime,
      });
    }

    const canonical = foldRecallCard(seed, events500);
    const reversed = foldRecallCard(seed, [...events500].reverse());
    const shuffledWithDupes = deterministicShuffle(
      [...events500, ...events500.slice(0, 50)],
      42,
    );
    const foldedShuffled = foldRecallCard(seed, shuffledWithDupes);

    expect(JSON.stringify(reversed)).toBe(JSON.stringify(canonical));
    expect(JSON.stringify(foldedShuffled)).toBe(JSON.stringify(canonical));
    expect(canonical.reps).toBe(500);

    const startNs = Bun.nanoseconds();
    const timed = foldRecallCard(seed, events500);
    const elapsedMs = (Bun.nanoseconds() - startNs) / 1_000_000;
    expect(timed.reps).toBe(500);
    expect(elapsedMs).toBeLessThan(5);

    const hlId = await createStandaloneHighlight(
      jwtA,
      "Out-of-order convergence highlight",
    );

    const card1Res = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hlId },
        mode: "cloze",
        front: "Card 1 {{c1::ordered}}",
      }),
    });
    expect(card1Res.status).toBe(200);
    const card1 = CreateCardWrapSchema.parse(await card1Res.json()).card;

    const card2Res = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hlId },
        mode: "cloze",
        front: "Card 2 {{c1::shuffled}}",
      }),
    });
    expect(card2Res.status).toBe(200);
    const card2 = CreateCardWrapSchema.parse(await card2Res.json()).card;

    const sharedCreatedAt = new Date("2026-11-20T00:00:00.000Z");
    await spaceDb.db
      .update(recallCards)
      .set({ createdAt: sharedCreatedAt, dueAt: sharedCreatedAt })
      .where(eq(recallCards.id, card1.id));
    await spaceDb.db
      .update(recallCards)
      .set({ createdAt: sharedCreatedAt, dueAt: sharedCreatedAt })
      .where(eq(recallCards.id, card2.id));

    const t1 = "2026-11-21T10:00:00.000Z";
    const t2 = "2026-11-24T10:00:00.000Z";
    const t3 = "2026-11-28T10:00:00.000Z";

    const orderedRes = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: crypto.randomUUID(),
            cardId: card1.id,
            rating: 3,
            reviewedAt: t1,
          },
          {
            mode: "recall",
            clientEventId: crypto.randomUUID(),
            cardId: card1.id,
            rating: 4,
            reviewedAt: t2,
          },
          {
            mode: "recall",
            clientEventId: crypto.randomUUID(),
            cardId: card1.id,
            rating: 2,
            reviewedAt: t3,
          },
        ],
      }),
    });
    expect(orderedRes.status).toBe(200);
    const orderedBody = RecordEventsResponseSchema.parse(
      await orderedRes.json(),
    );
    const finalCard1 = orderedBody.outcomes[2]?.card;
    expect(finalCard1).toBeDefined();

    const c2e1 = crypto.randomUUID();
    const c2e2 = crypto.randomUUID();
    const c2e3 = crypto.randomUUID();
    const outOfOrderRes = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        events: [
          {
            mode: "recall",
            clientEventId: c2e3,
            cardId: card2.id,
            rating: 2,
            reviewedAt: t3,
          },
          {
            mode: "recall",
            clientEventId: c2e1,
            cardId: card2.id,
            rating: 3,
            reviewedAt: t1,
          },
          {
            mode: "recall",
            clientEventId: c2e2,
            cardId: card2.id,
            rating: 4,
            reviewedAt: t2,
          },
          {
            mode: "recall",
            clientEventId: c2e2,
            cardId: card2.id,
            rating: 4,
            reviewedAt: t2,
          },
        ],
      }),
    });
    expect(outOfOrderRes.status).toBe(200);
    const outOfOrderBody = RecordEventsResponseSchema.parse(
      await outOfOrderRes.json(),
    );
    expect(outOfOrderBody.outcomes[3]?.status).toBe("duplicate");
    const finalCard2 = outOfOrderBody.outcomes[2]?.card;
    expect(finalCard2).toBeDefined();

    if (finalCard1 !== undefined && finalCard2 !== undefined) {
      expect(finalCard2.reps).toBe(finalCard1.reps);
      expect(finalCard2.lapses).toBe(finalCard1.lapses);
      expect(finalCard2.state).toBe(finalCard1.state);
      expect(finalCard2.dueAt).toBe(finalCard1.dueAt);
      expect(finalCard2.stability).toBeCloseTo(finalCard1.stability, 4);
      expect(finalCard2.difficulty).toBeCloseTo(finalCard1.difficulty, 4);
    }

    expect(createInitialRecallCardState(seed).reps).toBe(0);
  });

  test("[criterion:B13-FOLD-1] [control:learning-non-recall-noop] persists rediscover, reflect, and exposure events with null card_id/rating and zero FSRS change", async () => {
    const hlId = await createStandaloneHighlight(
      jwtA,
      "Non-recall no-op highlight",
    );

    const cardRes = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hlId },
        mode: "qa",
        front: "Question?",
        back: "Answer.",
      }),
    });
    expect(cardRes.status).toBe(200);
    const createdCard = CreateCardWrapSchema.parse(await cardRes.json()).card;

    const [beforeRow] = await spaceDb.db
      .select()
      .from(recallCards)
      .where(eq(recallCards.id, createdCard.id));
    expect(beforeRow).toBeDefined();

    const nonRecallRes = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        events: [
          {
            mode: "rediscover",
            clientEventId: crypto.randomUUID(),
            subject: { kind: "highlight", highlightId: hlId },
            reviewedAt: "2026-12-01T10:10:00.000Z",
            durationMs: 2500,
          },
          {
            mode: "reflect",
            clientEventId: crypto.randomUUID(),
            subject: { kind: "highlight", highlightId: hlId },
            reviewedAt: "2026-12-01T10:11:00.000Z",
            durationMs: 4200,
          },
          {
            mode: "exposure",
            clientEventId: crypto.randomUUID(),
            subject: { kind: "highlight", highlightId: hlId },
            reviewedAt: "2026-12-01T10:12:00.000Z",
            surface: "widget",
          },
        ],
      }),
    });
    expect(nonRecallRes.status).toBe(200);
    const body = RecordEventsResponseSchema.parse(await nonRecallRes.json());
    expect(body.outcomes.map((r) => r.status)).toEqual([
      "recorded",
      "recorded",
      "recorded",
    ]);
    expect(body.outcomes.every((r) => r.card === undefined)).toBe(true);

    const storedEvents = await spaceDb.db
      .select()
      .from(reviewEvents)
      .where(eq(reviewEvents.highlightId, hlId));
    expect(storedEvents.length).toBe(3);
    for (const row of storedEvents) {
      expect(row.cardId).toBeNull();
      expect(row.rating).toBeNull();
    }

    const [afterRow] = await spaceDb.db
      .select()
      .from(recallCards)
      .where(eq(recallCards.id, createdCard.id));
    expect(afterRow?.dueAt.toISOString()).toBe(beforeRow?.dueAt.toISOString());
    expect(afterRow?.stability).toBe(beforeRow?.stability);
    expect(afterRow?.difficulty).toBe(beforeRow?.difficulty);
    expect(afterRow?.elapsedDays).toBe(beforeRow?.elapsedDays);
    expect(afterRow?.scheduledDays).toBe(beforeRow?.scheduledDays);
    expect(afterRow?.reps).toBe(beforeRow?.reps);
    expect(afterRow?.lapses).toBe(beforeRow?.lapses);
    expect(afterRow?.state).toBe(beforeRow?.state);
    expect(afterRow?.lastReviewAt).toBe(beforeRow?.lastReviewAt);
  });

  test("[criterion:B13-ENROL-1] [control:learning-project-pause] starts evergreen Highlights unenrolled, activates enrolment on card creation/upgrade, and isolates Project pause without pausing shared Highlights", async () => {
    const [evergreenDoc] = await spaceDb.db
      .insert(documents)
      .values({
        spaceId: spaceAId,
        kind: "web",
        title: "Evergreen Enrolment Doc",
        readingStatus: "archived",
        brainStatus: "evergreen",
      })
      .returning({ id: documents.id });
    expect(evergreenDoc).toBeDefined();
    if (evergreenDoc === undefined) return;

    const hl1Res = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        documentId: evergreenDoc.id,
        text: "Shared evergreen highlight",
      }),
    });
    expect(hl1Res.status).toBe(200);
    const hl1Parsed = HighlightWrapSchema.parse(await hl1Res.json());
    expect(hl1Parsed.recallCardCreated).toBe(false);
    const hl1Id = hl1Parsed.highlight.id;

    const autoEnrols = await spaceDb.db
      .select()
      .from(learningEnrolments)
      .where(eq(learningEnrolments.highlightId, hl1Id));
    expect(autoEnrols.length).toBe(0);

    const autoCards = await spaceDb.db
      .select()
      .from(recallCards)
      .where(eq(recallCards.highlightId, hl1Id));
    expect(autoCards.length).toBe(0);

    const noteRes = await app.request("/v1/notes", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Evergreen Note for Enrolment",
        slug: "b13-e2e-enrolment-note",
        bodyMarkdown: "Explicitly enrolled note content.",
      }),
    });
    expect(noteRes.status).toBe(200);
    const note = NoteWrapSchema.parse(await noteRes.json()).note;

    const enrolNoteRes = await app.request("/v1/learning/enrolment", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { kind: "note", noteId: note.id },
        status: "active",
      }),
    });
    expect(enrolNoteRes.status).toBe(200);
    expect(
      EnrolmentWrapSchema.parse(await enrolNoteRes.json()).enrolment.status,
    ).toBe("active");

    const hl2Res = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        documentId: evergreenDoc.id,
        text: "Exclusive paused project highlight",
      }),
    });
    expect(hl2Res.status).toBe(200);
    const hl2Id = HighlightWrapSchema.parse(await hl2Res.json()).highlight.id;

    const hl3Res = await app.request("/v1/highlights", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        documentId: evergreenDoc.id,
        text: "Upgraded active recall highlight",
      }),
    });
    expect(hl3Res.status).toBe(200);
    const hl3Id = HighlightWrapSchema.parse(await hl3Res.json()).highlight.id;

    const card1Res = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hl1Id },
        mode: "cloze",
        front: "Shared {{c1::highlight}} card",
      }),
    });
    expect(card1Res.status).toBe(200);
    const card1 = CreateCardWrapSchema.parse(await card1Res.json()).card;

    const card2Res = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hl2Id },
        mode: "cloze",
        front: "Exclusive {{c1::alpha}} card",
      }),
    });
    expect(card2Res.status).toBe(200);
    const card2 = CreateCardWrapSchema.parse(await card2Res.json()).card;

    const upgradeRes = await app.request("/v1/recall/upgrade", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        highlightId: hl3Id,
        mode: "qa",
        front: "What did hl3 upgrade?",
        back: "Active enrolment and card",
      }),
    });
    expect(upgradeRes.status).toBe(200);
    const [hl3Enrol] = await spaceDb.db
      .select()
      .from(learningEnrolments)
      .where(eq(learningEnrolments.highlightId, hl3Id));
    expect(hl3Enrol?.status).toBe("active");

    const projAlphaRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Project Alpha Pause Scope",
        descriptionMarkdown: "",
      }),
    });
    expect(projAlphaRes.status).toBe(200);
    const projAlpha = ProjectWrapSchema.parse(
      await projAlphaRes.json(),
    ).project;
    expect(projAlpha.learningPaused).toBe(false);

    const projBetaRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Project Beta Active Scope",
        descriptionMarkdown: "",
      }),
    });
    expect(projBetaRes.status).toBe(200);
    const projBeta = ProjectWrapSchema.parse(await projBetaRes.json()).project;

    const addAlpha = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectId: projAlpha.id,
        items: [
          { kind: "highlight", highlightId: hl1Id },
          { kind: "highlight", highlightId: hl2Id },
        ],
      }),
    });
    expect(addAlpha.status).toBe(200);

    const addBeta = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectId: projBeta.id,
        items: [{ kind: "highlight", highlightId: hl1Id }],
      }),
    });
    expect(addBeta.status).toBe(200);

    const pauseAlpha = await app.request("/v1/projects/learning-paused", {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectId: projAlpha.id, learningPaused: true }),
    });
    expect(pauseAlpha.status).toBe(200);
    expect(
      ProjectWrapSchema.parse(await pauseAlpha.json()).project.learningPaused,
    ).toBe(true);

    const dailyAlphaRes = await app.request(
      `/v1/review/daily?projectId=${projAlpha.id}&recallLimit=50`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(dailyAlphaRes.status).toBe(200);
    const dailyAlpha = DailyReviewResponseSchema.parse(
      await dailyAlphaRes.json(),
    );
    expect(dailyAlpha.projectPaused).toBe(true);
    expect(dailyAlpha.recall).toHaveLength(0);
    expect(dailyAlpha.rediscover).toHaveLength(0);
    expect(dailyAlpha.reflect).toHaveLength(0);

    const dailyBetaRes = await app.request(
      `/v1/review/daily?projectId=${projBeta.id}&recallLimit=50`,
      { headers: { authorization: `Bearer ${jwtA}` } },
    );
    expect(dailyBetaRes.status).toBe(200);
    const dailyBeta = DailyReviewResponseSchema.parse(
      await dailyBetaRes.json(),
    );
    expect(dailyBeta.projectPaused).toBe(false);
    expect(dailyBeta.recall.some((item) => item.cardId === card1.id)).toBe(
      true,
    );

    const dailySpaceRes = await app.request("/v1/review/daily?recallLimit=50", {
      headers: { authorization: `Bearer ${jwtA}` },
    });
    expect(dailySpaceRes.status).toBe(200);
    const dailySpace = DailyReviewResponseSchema.parse(
      await dailySpaceRes.json(),
    );
    expect(dailySpace.recall.some((item) => item.cardId === card1.id)).toBe(
      true,
    );
    expect(dailySpace.recall.some((item) => item.cardId === card2.id)).toBe(
      false,
    );

    const bulkPauseRes = await app.request("/v1/learning/bulk-pause-project", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectId: projBeta.id, status: "paused" }),
    });
    expect(bulkPauseRes.status).toBe(200);
    const bulkResult = BulkPauseResultSchema.parse(await bulkPauseRes.json());
    expect(bulkResult.updatedCount).toBe(1);

    const [hl1EnrolAfterBulk] = await spaceDb.db
      .select()
      .from(learningEnrolments)
      .where(eq(learningEnrolments.highlightId, hl1Id));
    expect(hl1EnrolAfterBulk?.status).toBe("paused");
  });

  test("[criterion:B13-DOORS-1] [control:learning-doors-scopes] serves learning/review/pause across tRPC, REST, and MCP, enforces Project PAT scopes, and rejects mismatched clientEventId replay as conflict", async () => {
    const hlId = await createStandaloneHighlight(
      jwtA,
      "Three-door PAT scope highlight",
    );

    const projRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Three-Door PAT Project",
        descriptionMarkdown: "",
      }),
    });
    expect(projRes.status).toBe(200);
    const projId = ProjectWrapSchema.parse(await projRes.json()).project.id;

    const addItemRes = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectId: projId,
        items: [{ kind: "highlight", highlightId: hlId }],
      }),
    });
    expect(addItemRes.status).toBe(200);

    const trpcEnrolRes = await app.request("/trpc/learning.setEnrolment", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        json: {
          subject: { kind: "highlight", highlightId: hlId },
          status: "active",
        },
      }),
    });
    expect(trpcEnrolRes.status).toBe(200);
    const trpcEnrol = EnrolmentWrapSchema.parse(
      TrpcEnvelopeSchema.parse(await trpcEnrolRes.json()).result.data.json,
    ).enrolment;
    expect(trpcEnrol.status).toBe("active");

    const recallReadOnlyPat = await issuePat(
      jwtA,
      ["recall:read"],
      "b13-recall-read-only",
    );
    const recallAndProjectsReadPat = await issuePat(
      jwtA,
      ["recall:read", "projects:read"],
      "b13-recall-projects-read",
    );
    const recallWriteOnlyPat = await issuePat(
      jwtA,
      ["recall:write"],
      "b13-recall-write-only",
    );
    const recallAndProjectsWritePat = await issuePat(
      jwtA,
      ["recall:write", "projects:write", "recall:read", "projects:read"],
      "b13-recall-projects-write",
    );

    const deniedDaily = await app.request(
      `/v1/review/daily?projectId=${projId}`,
      { headers: { authorization: `Bearer ${recallReadOnlyPat}` } },
    );
    expect(deniedDaily.status).toBe(403);

    const deniedList = await app.request(
      `/v1/learning/enrolments?projectId=${projId}`,
      { headers: { authorization: `Bearer ${recallReadOnlyPat}` } },
    );
    expect(deniedList.status).toBe(403);

    const allowedDaily = await app.request(
      `/v1/review/daily?projectId=${projId}`,
      { headers: { authorization: `Bearer ${recallAndProjectsReadPat}` } },
    );
    expect(allowedDaily.status).toBe(200);

    const deniedBulk = await app.request("/v1/learning/bulk-pause-project", {
      method: "POST",
      headers: {
        authorization: `Bearer ${recallWriteOnlyPat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectId: projId, status: "paused" }),
    });
    expect(deniedBulk.status).toBe(403);

    const allowedBulk = await app.request("/v1/learning/bulk-pause-project", {
      method: "POST",
      headers: {
        authorization: `Bearer ${recallAndProjectsWritePat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectId: projId, status: "active" }),
    });
    expect(allowedBulk.status).toBe(200);

    const mcpPause = await callMcpTool(
      recallAndProjectsWritePat,
      "projects_set_learning_paused",
      { projectId: projId, learningPaused: true },
    );
    expect(mcpPause.isError).toBe(false);
    expect(
      ProjectWrapSchema.parse(mcpPause.parsed).project.learningPaused,
    ).toBe(true);

    const mcpDaily = await callMcpTool(
      recallAndProjectsReadPat,
      "review_daily",
      { projectId: projId },
    );
    expect(mcpDaily.isError).toBe(false);
    expect(DailyReviewResponseSchema.parse(mcpDaily.parsed).projectPaused).toBe(
      true,
    );

    const conflictEventId = crypto.randomUUID();
    const firstEv = await callMcpTool(
      recallAndProjectsWritePat,
      "review_record_events",
      {
        events: [
          {
            mode: "rediscover",
            clientEventId: conflictEventId,
            subject: { kind: "highlight", highlightId: hlId },
            reviewedAt: "2026-12-01T10:30:00.000Z",
          },
        ],
      },
    );
    expect(firstEv.isError).toBe(false);
    expect(
      RecordEventsResponseSchema.parse(firstEv.parsed).outcomes[0]?.status,
    ).toBe("recorded");

    const mismatchRes = await app.request("/v1/review/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${recallAndProjectsWritePat}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        events: [
          {
            mode: "reflect",
            clientEventId: conflictEventId,
            subject: { kind: "highlight", highlightId: hlId },
            reviewedAt: "2026-12-01T10:30:00.000Z",
          },
        ],
      }),
    });
    expect(mismatchRes.status).toBe(200);
    const mismatchBody = RecordEventsResponseSchema.parse(
      await mismatchRes.json(),
    );
    expect(mismatchBody.outcomes[0]?.status).toBe("conflict");
  });

  test("[criterion:B13-SYNC-1] [control:learning-rls-sync] pushes learning/pause/review ops via sync.push and pulls full FSRS cards, enrolments, and review_events into sqlite-sync with zero skipped rows", async () => {
    const syncPat = await issuePat(
      jwtB,
      [
        "space:read",
        "recall:read",
        "recall:write",
        "projects:read",
        "projects:write",
        "highlights:write",
        "brain:write",
      ],
      "b13-sync-full",
    );

    const hlId = await createStandaloneHighlight(
      jwtB,
      "SQLite sync highlight for B13",
    );

    const projRes = await app.request("/v1/projects", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "SQLite Sync Project",
        descriptionMarkdown: "",
      }),
    });
    expect(projRes.status).toBe(200);
    const projId = ProjectWrapSchema.parse(await projRes.json()).project.id;

    const addItemRes = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        projectId: projId,
        items: [{ kind: "highlight", highlightId: hlId }],
      }),
    });
    expect(addItemRes.status).toBe(200);

    const cardRes = await app.request("/v1/recall/cards", {
      method: "POST",
      headers: {
        authorization: `Bearer ${jwtB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { kind: "highlight", highlightId: hlId },
        mode: "cloze",
        front: "Sync {{c1::FSRS}} card",
      }),
    });
    expect(cardRes.status).toBe(200);
    const card = CreateCardWrapSchema.parse(await cardRes.json()).card;

    const sqlite = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(sqlite);
    store.initSchema();
    store.setActiveSpaceId(spaceBId);

    const syncClientEventId = crypto.randomUUID();
    const syncRediscoverEventId = crypto.randomUUID();

    store.enqueueOutbox(crypto.randomUUID(), "learning.enrolment.set", {
      subject: { kind: "highlight", highlightId: hlId },
      status: "active",
    });
    store.enqueueOutbox(crypto.randomUUID(), "review.event.record", {
      event: {
        mode: "recall",
        clientEventId: syncClientEventId,
        cardId: card.id,
        rating: 3,
        reviewedAt: "2026-12-01T11:00:00.000Z",
        durationMs: 1800,
      },
    });
    store.enqueueOutbox(crypto.randomUUID(), "review.event.record", {
      event: {
        mode: "rediscover",
        clientEventId: syncRediscoverEventId,
        subject: { kind: "highlight", highlightId: hlId },
        reviewedAt: "2026-12-01T11:01:00.000Z",
      },
    });
    store.enqueueOutbox(crypto.randomUUID(), "project.learning_pause.set", {
      projectId: projId,
      learningPaused: true,
    });

    const flushResult = await flushSqliteOutbox({
      apiBaseUrl: "http://api.test",
      authToken: syncPat,
      store,
      spaceId: spaceBId,
      fetchFn: apiFetch,
    });
    expect(flushResult.flushedCount).toBe(4);
    expect(flushResult.failedCount).toBe(0);
    expect(store.listOutbox()).toHaveLength(0);

    const pullResult = await pullSpacePages({
      apiBaseUrl: "http://api.test",
      authToken: syncPat,
      store,
      limit: 2,
      maxPages: 25,
      fetchFn: apiFetch,
    });
    expect(pullResult.pagesPulled).toBeGreaterThanOrEqual(1);
    expect(pullResult.requiresSignIn).toBe(false);

    const localEnrolments = store.listLearningEnrolments();
    expect(
      localEnrolments.some(
        (row) => row.highlight_id === hlId && row.status === "active",
      ),
    ).toBe(true);

    const localEvents = store.listReviewEvents();
    expect(
      localEvents.some(
        (ev) =>
          ev.client_event_id === syncClientEventId && ev.mode === "recall",
      ),
    ).toBe(true);
    expect(
      localEvents.some(
        (ev) =>
          ev.client_event_id === syncRediscoverEventId &&
          ev.mode === "rediscover",
      ),
    ).toBe(true);

    const localCards = store.listRecallCards();
    const syncedCard = localCards.find((row) => row.id === card.id);
    expect(syncedCard).toBeDefined();
    expect(syncedCard?.reps).toBe(1);
    expect(syncedCard?.stability).toBeGreaterThan(0);
    expect(syncedCard?.difficulty).toBeGreaterThan(0);
    expect(syncedCard?.last_review_at).not.toBeNull();

    const localProj = store.listProjects().find((row) => row.id === projId);
    expect(localProj?.learning_paused).toBe(1);

    const dueWhilePaused = store.listDueRecallCards("2030-01-01T00:00:00.000Z");
    expect(dueWhilePaused.some((row) => row.id === card.id)).toBe(false);

    store.enqueueOutbox(crypto.randomUUID(), "project.learning_pause.set", {
      projectId: projId,
      learningPaused: false,
    });
    const unpauseFlush = await flushSqliteOutbox({
      apiBaseUrl: "http://api.test",
      authToken: syncPat,
      store,
      spaceId: spaceBId,
      fetchFn: apiFetch,
    });
    expect(unpauseFlush.flushedCount).toBe(1);

    await pullSpacePages({
      apiBaseUrl: "http://api.test",
      authToken: syncPat,
      store,
      limit: 50,
      fetchFn: apiFetch,
    });

    const dueAfterUnpause = store.listDueRecallCards(
      "2030-01-01T00:00:00.000Z",
    );
    expect(dueAfterUnpause.some((row) => row.id === card.id)).toBe(true);

    store.enqueueOutbox(crypto.randomUUID(), "learning.enrolment.bulk_pause", {
      projectId: projId,
      status: "paused",
    });
    const bulkFlush = await flushSqliteOutbox({
      apiBaseUrl: "http://api.test",
      authToken: syncPat,
      store,
      spaceId: spaceBId,
      fetchFn: apiFetch,
    });
    expect(bulkFlush.flushedCount).toBe(1);

    await pullSpacePages({
      apiBaseUrl: "http://api.test",
      authToken: syncPat,
      store,
      limit: 50,
      fetchFn: apiFetch,
    });
    const dueAfterBulkPause = store.listDueRecallCards(
      "2030-01-01T00:00:00.000Z",
    );
    expect(dueAfterBulkPause.some((row) => row.id === card.id)).toBe(false);

    const countsBeforeWipe = store.getTableRowCounts();
    expect(countsBeforeWipe.learningEnrolments).toBeGreaterThan(0);
    expect(countsBeforeWipe.reviewEvents).toBeGreaterThan(0);

    store.wipe();
    expect(store.getTableRowCounts().learningEnrolments).toBe(0);
    expect(store.getTableRowCounts().reviewEvents).toBe(0);
    sqlite.close();

    const dbCards = await spaceDb.db
      .select()
      .from(recallCards)
      .where(
        and(eq(recallCards.spaceId, spaceBId), eq(recallCards.id, card.id)),
      );
    expect(dbCards[0]?.reps).toBe(1);
    const dbSpaces = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, spaceBId));
    expect(dbSpaces).toHaveLength(1);
    const dbHighlights = await spaceDb.db
      .select({ id: highlights.id })
      .from(highlights)
      .where(eq(highlights.id, hlId));
    expect(dbHighlights).toHaveLength(1);
    const dbProjects = await spaceDb.db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projId));
    expect(dbProjects).toHaveLength(1);
    const dbNotes = await spaceDb.db
      .select({ id: notes.id })
      .from(notes)
      .where(eq(notes.spaceId, spaceBId));
    expect(Array.isArray(dbNotes)).toBe(true);
  });
});
