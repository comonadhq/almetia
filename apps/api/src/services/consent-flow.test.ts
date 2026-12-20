import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { bootSpaceDb } from "@almetia/db";
import {
  AuthorizeOAuthClientInputSchema,
  API_SCOPES,
  decideConsent,
  type GrantDecision,
} from "@almetia/schemas";
import { z } from "zod";
import { type SpacePrincipal, sha256Hex } from "../auth/jwks";
import { inspectConsent } from "./grants";
import { authorizeOAuthClient, commitConsent } from "../oauth/consent";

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
  const clientIds: string[] = [];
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
    const actions: GrantDecision["operations"] = [
      "documents:archive",
      "documents:read",
    ];
    const redirectUri = "https://client.example/consent";
    type Facts = Awaited<ReturnType<typeof inspectConsent>>;
    type Receipt = Awaited<ReturnType<typeof commitConsent>>;
    for (const failure of [
      "none",
      "inspect",
      "denied",
      "before",
      "rollback",
      "after",
    ] as const) {
      for (const grouping of ["left", "right", "leftId", "rightId"] as const) {
        const clientId = randomUUID();
        clientIds.push(clientId);
        const error = new Error(failure);
        await db.client`insert into private.oauth_clients(client_id,name,redirect_uris)
          values(${clientId},'Assistant',${[redirectUri]})`;
        const now = Date.now();
        const expiry = now + 86400000;
        const command = AuthorizeOAuthClientInputSchema.parse({
          clientId,
          redirectUri,
          label: "Assistant",
          codeChallenge: "A".repeat(43),
          codeChallengeMethod: "S256",
          scopes: ["documents:archive"],
          operations: ["documents:archive", "source:read"],
          scopeKind: "entire_library",
          expiresAt: new Date(expiry).toISOString(),
        });
        const effects: string[] = [];
        const run = async () => {
          const receipt = await db.db.transaction(async (tx) => {
            const inspect: Step<typeof command, Facts> = async (input) => {
              effects.push("inspect");
              const facts = await inspectConsent(
                tx,
                owner,
                {
                  ...input,
                  credential: {
                    kind: "oauth_client",
                    clientId: input.clientId,
                  },
                },
                () => {
                  effects.push("clock");
                  return failure === "denied" ? expiry : now;
                },
              );
              if (failure === "inspect") throw error;
              return facts;
            };
            const decide: Step<
              Facts,
              { facts: Facts; decision: GrantDecision }
            > = async (facts) => {
              const decision = decideConsent(facts);
              if (decision.status !== "active") throw error;
              expect(decision.operations).toEqual(actions);
              return { facts, decision };
            };
            const write: Step<
              Awaited<ReturnType<typeof decide>>,
              Receipt
            > = async ({ facts, decision }) => {
              if (failure === "before") throw error;
              const result = await commitConsent(
                tx,
                owner,
                { ...command, previewKey: facts.previewKey },
                facts,
                decision,
                "https://api.example/mcp",
              );
              effects.push("grant and code");
              if (failure === "rollback") throw error;
              return result;
            };
            const left = compose(compose(inspect, decide), write);
            const right = compose(inspect, compose(decide, write));
            return {
              left,
              right,
              leftId: compose(identity<typeof command>, left),
              rightId: compose(right, identity<Receipt>),
            }[grouping](command);
          });
          effects.push("commit");
          if (failure === "after") throw error;
          return receipt;
        };
        const stored = async () => ({
          grants: [
            ...(await db.client`select id,operations from public.agent_grants where space_id=${owner.spaceId} and oauth_client_id=${clientId} and revoked_at is null`),
          ],
          codes: [
            ...(await db.client`select code_hash,scopes from private.oauth_codes where user_id=${userId} and client_id=${clientId} and consumed_at is null`),
          ],
        });
        if (failure === "none") {
          const receipt = await run();
          expect(receipt.grant).toMatchObject({
            scopeKind: "entire_library",
            projectIds: [],
            expiresAt: command.expiresAt,
            credential: { kind: "oauth_client", clientId },
            operations: actions,
            status: "active",
            credentialStatus: null,
          });
          expect(new URL(receipt.redirectUrl).searchParams.get("code")).toBe(
            receipt.code,
          );
          expect(await stored()).toEqual({
            grants: [{ id: receipt.grant.id, operations: actions }],
            codes: [{ code_hash: sha256Hex(receipt.code), scopes: actions }],
          });
        } else await expect(run()).rejects.toBe(error);
        const committed = failure === "none" || failure === "after";
        expect(effects).toEqual([
          "inspect",
          "clock",
          ...(committed || failure === "rollback" ? ["grant and code"] : []),
          ...(committed ? ["commit"] : []),
        ]);
        const previous = await stored();
        expect(previous.grants).toHaveLength(committed ? 1 : 0);
        expect(previous.codes).toHaveLength(committed ? 1 : 0);
        if (failure === "after") {
          await expect(
            authorizeOAuthClient(db, owner, command, "https://api.example/mcp"),
          ).rejects.toMatchObject({ code: "CONFLICT" });
          expect(await stored()).toEqual(previous);
        }
      }
    }
  } finally {
    await db.client`delete from private.oauth_clients where client_id = any(${clientIds}::text[])`;
    await db.client`delete from auth.users where id=${userId}`;
    await db.close();
  }
});
