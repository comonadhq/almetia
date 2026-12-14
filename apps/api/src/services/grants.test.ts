import { afterAll, beforeAll, expect, test } from "bun:test";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import {
  AgentGrantIdSchema,
  API_SCOPES,
  type ApiScope,
  type ProjectId,
} from "@almetia/schemas";
import { type SpacePrincipal, sha256Hex } from "../auth/jwks";
import {
  type AgentPolicy,
  agentGrantAllows,
  createAgentGrant,
  enforceGrantBoundary,
  previewAgentGrant,
  revokeAgentGrant,
} from "./grants";

const userId = "a8ff468c-318f-4815-8cca-96213e96f2db";
let db: SpaceDb;
let owner: SpacePrincipal;
let projectId: ProjectId;
let apiTokenId: string;

beforeAll(async () => {
  db = bootSpaceDb({
    connectionString:
      process.env.ALMETIA_TEST_DATABASE_URL ??
      "postgresql://postgres:postgres@127.0.0.1:54922/postgres",
  });
  await db.client`insert into auth.users (id, email) values (${userId}, 'grants-service@almetia.test')`;
  const [space] = await db.client<
    { id: string }[]
  >`select id from public.spaces where owner_id = ${userId}`;
  if (space === undefined) throw new Error("Missing Space");
  owner = {
    kind: "jwt",
    userId,
    spaceId: space.id,
    scopes: API_SCOPES,
    plan: "trial",
    trialEndsAt: new Date(Date.now() + 86400000),
  };
  const [project] = await db.client<{ id: ProjectId }[]>`
    insert into public.projects (space_id, name) values (${space.id}, 'Research') returning id
  `;
  const [token] = await db.client<{ id: string }[]>`
    insert into private.api_tokens (space_id, name, token_hash, scopes)
    values (${space.id}, 'Research PAT', ${sha256Hex(userId)}, ${API_SCOPES}) returning id
  `;
  if (project === undefined || token === undefined)
    throw new Error("Missing fixtures");
  projectId = project.id;
  apiTokenId = token.id;
  await db.client`
    with document as (
      insert into public.documents (space_id, kind, title) values (${space.id}, 'web', 'Shared') returning id
    ), attached as (
      insert into public.project_items (space_id, project_id, document_id) select ${space.id}, ${projectId}, id from document
    )
    insert into public.highlights (space_id, document_id, text, content_hash)
    select ${space.id}, id, 'Shared passage', 'grants-service-highlight' from document
  `;
});

afterAll(async () => {
  await db.client`delete from auth.users where id = ${userId}`;
  await db.close();
});

test("previews the selected Project and revokes its PAT grant idempotently", async () => {
  const selection = {
    projectIds: [projectId],
    operations: ["projects:read", "documents:read"] as const,
  };
  const input = { ...selection, operations: [...selection.operations] };
  expect(await previewAgentGrant(db, owner, input)).toMatchObject({
    projectCount: 1,
    documentCount: 1,
    highlightCount: 0,
    noteCount: 0,
    recallCardCount: 0,
    snapshotsShared: false,
    documentChunksShared: false,
  });
  expect(
    await previewAgentGrant(db, owner, {
      projectIds: [projectId],
      operations: ["brain:read"],
    }),
  ).toMatchObject({
    projectCount: 0,
    documentCount: 0,
    highlightCount: 1,
    noteCount: 0,
    recallCardCount: 0,
    snapshotsShared: false,
    documentChunksShared: false,
  });
  const grant = await createAgentGrant(db, owner, {
    ...input,
    credential: { kind: "pat", apiTokenId },
    label: "Research",
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  });
  expect(grant.status).toBe("active");
  const revoked = await revokeAgentGrant(db, owner, grant.id);
  expect(revoked.status).toBe("revoked");
  expect(await revokeAgentGrant(db, owner, grant.id)).toEqual(revoked);
});

const librarySearchPolicy: AgentPolicy = {
  access: "granted",
  operation: { anyOf: ["documents:read", "highlights:read", "brain:read"] },
  projectTarget: "rls",
};

function agentPrincipal(
  operations: readonly ApiScope[],
  scopes: readonly ApiScope[] = API_SCOPES,
): SpacePrincipal {
  return {
    ...owner,
    kind: "pat",
    grantId: AgentGrantIdSchema.parse("0d6f2b8e-4c1a-4f3e-9b7d-2a5c8e1f4b6d"),
    grantOperations: operations,
    scopes,
  };
}

test.each([
  ["a granted brain:read", ["brain:read", "source:read"], API_SCOPES, true],
  ["a granted highlights:read", ["highlights:read"], API_SCOPES, true],
  ["source:read alone", ["source:read"], API_SCOPES, false],
  ["unrelated operations", ["projects:read", "recall:read"], API_SCOPES, false],
  [
    "a granted scope the token lacks",
    ["documents:read"],
    ["highlights:read"],
    false,
  ],
] as const)(
  "an anyOf Agent Policy admits an Agent Grant with %s: %p",
  async (_name, operations, scopes, allowed) => {
    const principal = agentPrincipal(operations, scopes);
    expect(agentGrantAllows(principal, librarySearchPolicy)).toBe(allowed);
    const outcome = await enforceGrantBoundary(
      db,
      principal,
      librarySearchPolicy,
      () => Promise.reject(new Error("rls policies never read input")),
    ).then(
      () => "admitted",
      (error: unknown) => Reflect.get(Object(error), "code"),
    );
    expect(outcome).toBe(allowed ? "admitted" : "FORBIDDEN");
  },
);

test("a single-operation Agent Policy keeps its exact scope check", () => {
  const policy: AgentPolicy = {
    access: "granted",
    operation: "documents:read",
    projectTarget: "rls",
  };
  expect(agentGrantAllows(agentPrincipal(["documents:read"]), policy)).toBe(
    true,
  );
  expect(agentGrantAllows(agentPrincipal(["brain:read"]), policy)).toBe(false);
});

test.each([
  [["documents:read", "source:read"], true],
  [["brain:read", "source:read"], true],
  [["highlights:read", "source:read"], false],
  [["documents:read", "brain:read"], false],
] as const)(
  "Share Preview shares Document chunks for %p: %p",
  async (operations, shared) => {
    const preview = await previewAgentGrant(db, owner, {
      projectIds: [projectId],
      operations: [...operations],
    });
    expect(preview.documentChunksShared).toBe(shared);
  },
);
