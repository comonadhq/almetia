import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootSpaceDb, documents, type SpaceDb, spaces } from "@almetia/db";
import { runWithRequestContext } from "@almetia/logger";
import { eq } from "drizzle-orm";
import { Effect, Fiber } from "effect";
import {
  makeSpaceDbLayer,
  runDomainEffect,
  runPlainEffect,
  ValidationError,
  withSpaceTxEffect,
} from "./index";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const USER_TX = "cccc3333-3333-4333-8333-333333333333";

describe("@almetia/runtime TX-1 size-1 pool guarantees", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 1 });
    await spaceDb.client`
      insert into auth.users (id, email)
      values (${USER_TX}, 'tx-pool@almetia.test')
      on conflict (id) do nothing
    `;
    const rows = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, USER_TX));
    const row = rows[0];
    if (row === undefined) throw new Error("Expected Space for USER_TX");
    spaceId = row.id;
  });

  afterAll(async () => {
    await spaceDb.client`delete from auth.users where id = ${USER_TX}`;
    await spaceDb.close();
  });

  async function countDocsAndInspectSession(): Promise<{
    count: number;
    role: string;
    claims: string;
  }> {
    const [session] = await spaceDb.client<{ role: string; claims: string }[]>`
      select current_user as role, coalesce(current_setting('request.jwt.claims', true), '') as claims
    `;
    const docRows = await spaceDb.db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.spaceId, spaceId));
    return {
      count: docRows.length,
      role: session?.role ?? "",
      claims: session?.claims ?? "",
    };
  }

  test("rolls back writes and resets pool session state on Effect.fail [criterion:TX-1]", async () => {
    const layer = makeSpaceDbLayer(spaceDb);
    const result = await runDomainEffect(
      withSpaceTxEffect({ userId: USER_TX, role: "authenticated" }, (tx) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            tx
              .insert(documents)
              .values({ spaceId, kind: "web", title: "Fail Rollback" }),
          );
          return yield* Effect.fail(
            new ValidationError({ message: "bad input" }),
          );
        }),
      ),
      layer,
    );

    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "failure") {
      expect(result.error._tag).toBe("ValidationError");
    }
    expect(await countDocsAndInspectSession()).toEqual({
      count: 0,
      role: "postgres",
      claims: "",
    });
  });

  test("rolls back writes, logs redacted defect with correlationId, and resets pool on Effect.die [criterion:TX-1]", async () => {
    const layer = makeSpaceDbLayer(spaceDb);
    const result = await runWithRequestContext(
      { correlationId: "corr-die-1", via: "rest" },
      () =>
        runDomainEffect(
          withSpaceTxEffect({ userId: USER_TX, role: "authenticated" }, (tx) =>
            Effect.gen(function* () {
              yield* Effect.promise(() =>
                tx
                  .insert(documents)
                  .values({ spaceId, kind: "web", title: "Die Rollback" }),
              );
              return yield* Effect.die(new Error("unexpected crash"));
            }),
          ),
          layer,
        ),
    );

    expect(result).toEqual({
      ok: false,
      kind: "defect",
      correlationId: "corr-die-1",
    });
    expect(await countDocsAndInspectSession()).toEqual({
      count: 0,
      role: "postgres",
      claims: "",
    });
  });

  test("rolls back writes and resets size-1 pool connection on fiber interruption [criterion:TX-1]", async () => {
    const layer = makeSpaceDbLayer(spaceDb);
    const inserted = Promise.withResolvers<void>();

    const program = Effect.provide(
      withSpaceTxEffect({ userId: USER_TX, role: "authenticated" }, (tx) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            tx
              .insert(documents)
              .values({ spaceId, kind: "web", title: "Interrupt Rollback" }),
          );
          inserted.resolve();
          return yield* Effect.never;
        }),
      ),
      layer,
    );

    const fiber = Effect.runFork(program);
    await inserted.promise;
    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(await countDocsAndInspectSession()).toEqual({
      count: 0,
      role: "postgres",
      claims: "",
    });
  });

  test("runPlainEffect maps success, typed failures, and defects into plain results", async () => {
    const ok = await runPlainEffect(Effect.succeed({ runId: "r1" }));
    expect(ok).toEqual({ ok: true, value: { runId: "r1" } });

    const failed = await runPlainEffect(
      Effect.fail(new ValidationError({ message: "bad payload" })),
    );
    expect(failed).toEqual({ ok: false, message: "bad payload" });

    const died = await runPlainEffect(Effect.die(new Error("boom")));
    expect(died.ok).toBe(false);
    if (!died.ok) {
      expect(died.message).toContain("boom");
    }
  });
});
