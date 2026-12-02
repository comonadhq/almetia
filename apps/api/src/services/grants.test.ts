import { afterAll, beforeAll, expect, test } from "bun:test";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import { API_SCOPES, type ProjectId } from "@almetia/schemas";
import { type SpacePrincipal, sha256Hex } from "../auth/jwks";
import {
  createAgentGrant,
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
