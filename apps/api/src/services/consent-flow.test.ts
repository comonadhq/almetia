import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bootSpaceDb } from "@almetia/db";
import {
  AgentGrantPreviewInputSchema,
  AgentGrantCreateInputSchema,
  API_SCOPES,
  decideConsent,
  type GrantDecision,
} from "@almetia/schemas";
import { z } from "zod";
import { type SpacePrincipal, sha256Hex } from "../auth/jwks";
import { inspectConsent, createAgentGrant, type GrantState } from "./grants";

type Step<A, B> = (value: A) => Promise<B>;
function compose<A, B, C>(first: Step<A, B>, second: Step<B, C>): Step<A, C> {
  return async (value) => second(await first(value));
}
async function identity<T>(value: T) {
  return value;
}

test("a failed approval preserves the first error and committed writes across compositions [control:consent-composition]", async () => {
  const db = bootSpaceDb({
    connectionString:
      process.env.ALMETIA_TEST_DATABASE_URL ??
      "postgresql://postgres:postgres@127.0.0.1:54922/postgres",
    max: 2,
  });
  const userId = randomUUID();
  try {
    await db.client`insert into auth.users(id,email) values(${userId},${userId + "@consent.test"})`;
    const [space] =
      await db.client`select id from public.spaces where owner_id=${userId}`;
    const owner = {
      userId,
      kind: "jwt",
      spaceId: z.uuid().parse(space?.id),
      scopes: API_SCOPES,
      plan: "trial",
      trialEndsAt: new Date(Date.now() + 86400000),
    } satisfies SpacePrincipal;
    const actions = ["documents:read", "documents:archive"] as const;
    const limits = ["documents:archive"] as const;
    for (const failure of [
      "none",
      "inspect",
      "denied",
      "before",
      "after",
    ] as const) {
      for (const grouping of ["left", "right", "leftId", "rightId"] as const) {
        const tokenId = randomUUID();
        const error = new Error(failure);
        await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
          values(${tokenId},${owner.spaceId},'Archive',${sha256Hex(tokenId)},${[...limits]})`;
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 86400000);
        const command = AgentGrantPreviewInputSchema.parse({
          credential: { kind: "pat", apiTokenId: tokenId },
          operations: [...limits],
          scopeKind: "entire_library",
          expiresAt: expiresAt.toISOString(),
        });
        const effects: string[] = [];
        const inspect: Step<
          typeof command,
          Awaited<ReturnType<typeof inspectConsent>>
        > = async (input) => {
          effects.push("preview");
          const facts = await db.db.transaction((tx) =>
            inspectConsent(tx, owner, input, () => {
              effects.push("clock");
              return now.getTime();
            }),
          );
          if (failure === "inspect") throw error;
          expect(facts.operations).toEqual([...actions].sort());
          return { ...facts, revokedAt: failure === "denied" ? now : null };
        };
        const decide: Step<
          Awaited<ReturnType<typeof inspectConsent>>,
          GrantDecision & { previewKey: string }
        > = async (facts) => {
          const decision = decideConsent(facts);
          if (decision.status !== "active") throw error;
          return { ...decision, previewKey: facts.previewKey };
        };
        const save = async (previewKey: string) =>
          createAgentGrant(
            db,
            owner,
            AgentGrantCreateInputSchema.parse({
              ...command,
              label: "Assistant",
              previewKey,
            }),
          );
        let committedKey: string | undefined;
        const commitConsent: Step<
          Awaited<ReturnType<typeof decide>>,
          GrantState
        > = async (decision) => {
          effects.push("write");
          if (failure === "before") throw error;
          const saved = await save(decision.previewKey);
          committedKey = decision.previewKey;
          effects.push("commit");
          if (failure === "after") throw error;
          expect([...saved.operations]).toEqual([...decision.operations]);
          return saved;
        };
        const left = compose(compose(inspect, decide), commitConsent);
        const right = compose(inspect, compose(decide, commitConsent));
        const run = {
          left,
          right,
          leftId: compose(identity<typeof command>, left),
          rightId: compose(right, identity<GrantState>),
        }[grouping];
        if (failure === "none")
          expect(await run(command)).toMatchObject({
            scopeKind: "entire_library",
            projectIds: [],
            expiresAt: command.expiresAt,
            credential: command.credential,
            operations: [...actions].sort(),
            status: "active",
            credentialStatus: "active",
          });
        else await expect(run(command)).rejects.toBe(error);
        const committed = failure === "none" || failure === "after";
        expect(effects).toEqual([
          "preview",
          "clock",
          ...(committed || failure === "before" ? ["write"] : []),
          ...(committed ? ["commit"] : []),
        ]);
        const live = async () => [
          ...(await db.client`select id,scope_kind from public.agent_grants where api_token_id=${tokenId} and revoked_at is null`),
        ];
        const previous = await live();
        expect(previous).toHaveLength(committed ? 1 : 0);
        if (failure === "after") {
          if (committedKey === undefined)
            throw new Error("Missing consent receipt");
          await expect(save(committedKey)).rejects.toMatchObject({
            code: "CONFLICT",
          });
          expect(await live()).toEqual(previous);
        }
      }
    }
  } finally {
    await db.client`delete from auth.users where id=${userId}`;
    await db.close();
  }
});
