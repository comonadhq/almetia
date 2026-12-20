import { afterAll, beforeAll, expect, test } from "bun:test";
import { bootSpaceDb, type SpaceDb } from "@almetia/db";
import {
  AgentGrantIdSchema,
  AGENT_FULL_OPERATIONS,
  API_SCOPES,
  type ApiScope,
  type ProjectId,
  ProjectIdSchema,
} from "@almetia/schemas";
import { z } from "zod";
import {
  createPrincipalResolver,
  Es256JwksVerifier,
  type SpacePrincipal,
  sha256Hex,
} from "../auth/jwks";
import {
  type AgentPolicy,
  agentGrantAllows,
  createAgentGrant,
  enforceGrantBoundary,
  listAgentGrants,
  listAgentGrantEvents,
  previewAgentGrant,
  recordGrantCall,
  revokeAgentGrant,
  updateAgentGrant,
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
  expect(grant.credentialStatus).toBe("active");
  await db.client`update public.agent_grants set created_at = now() - interval '2 days',
    expires_at = now() - interval '1 day' where id = ${grant.id}`;
  expect(
    (await listAgentGrants(db, owner)).find((row) => row.id === grant.id),
  ).toMatchObject({
    status: "expired",
    credentialStatus: "active",
    operations: [],
  });
  expect(grant).toMatchObject({
    scopeKind: "selected_projects",
    projectIds: [projectId],
    projectNames: ["Research"],
    credentialExpiresAt: null,
    lastUsedAt: null,
  });
  const revoked = await revokeAgentGrant(db, owner, grant.id);
  expect(revoked.status).toBe("revoked");
  expect(await revokeAgentGrant(db, owner, grant.id)).toEqual(revoked);
});

test("a legacy Project PAT keeps its source-only binding without acquiring a matching read", async () => {
  const apiTokenId = crypto.randomUUID();
  const secret = `alm_pat_${crypto.randomUUID()}`;
  await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
    values (${apiTokenId}, ${owner.spaceId}, 'Source only', ${sha256Hex(secret)}, array['source:read'])`;
  const choice = {
    label: "Source only",
    projectIds: [projectId],
    operations: ["source:read"] satisfies ApiScope[],
    credential: { kind: "pat" as const, apiTokenId },
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  };
  await expect(
    createAgentGrant(db, owner, { ...choice, scopeKind: "selected_projects" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const grant = await createAgentGrant(db, owner, choice);
  expect(grant).toMatchObject({
    scopeKind: "selected_projects",
    operations: [],
  });
  const resolver = createPrincipalResolver(
    db,
    new Es256JwksVerifier({ jwksUrl: "https://unused.invalid" }),
  );
  expect(await resolver.resolvePrincipal(`Bearer ${secret}`)).toMatchObject({
    ok: true,
    principal: { grantId: grant.id, grantOperations: [], scopes: [] },
  });
});

test("Project media access agrees across preview, consent, listing and requests without exposing text", async () => {
  const apiTokenId = crypto.randomUUID();
  const secret = `alm_pat_${crypto.randomUUID()}`;
  const operations = ["projects:read", "source:read"] satisfies ApiScope[];
  await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
    values (${apiTokenId}, ${owner.spaceId}, 'Project media', ${sha256Hex(secret)}, ${operations})`;
  const input = {
    scopeKind: "selected_projects" as const,
    projectIds: [projectId],
    operations,
    credential: { kind: "pat" as const, apiTokenId },
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  };
  const preview = await previewAgentGrant(db, owner, input);
  expect(preview).toMatchObject({
    operations,
    projectCount: 1,
    documentCount: 0,
    documentChunksShared: false,
    snapshotsShared: false,
  });
  const grant = await createAgentGrant(db, owner, {
    ...input,
    label: "Project media",
    previewKey: preview.previewKey,
  });
  expect(grant.operations).toEqual(operations);
  expect(await listAgentGrants(db, owner)).toContainEqual(grant);
  const resolver = createPrincipalResolver(
    db,
    new Es256JwksVerifier({ jwksUrl: "https://unused.invalid" }),
  );
  expect(await resolver.resolvePrincipal(`Bearer ${secret}`)).toMatchObject({
    ok: true,
    principal: {
      grantId: grant.id,
      grantOperations: operations,
      scopes: operations,
    },
  });
});

test("a PAT preview includes capture receipts and refuses stale rights [control:credential-preview]", async () => {
  const tokenId = crypto.randomUUID();
  const credential = { kind: "pat", apiTokenId: tokenId } as const;
  const expiresAt = new Date(Date.now() + 86400000).toISOString();
  await db.client`
    insert into private.api_tokens (id, space_id, name, token_hash, scopes, expires_at)
    values (${tokenId}, ${owner.spaceId}, 'Library', ${sha256Hex(tokenId)}, array['documents:read','capture:write'], ${expiresAt})
  `;
  await db.client`
    insert into public.documents (space_id,kind,title,reading_status)
    values (${owner.spaceId},'web','Unfiled','archived'), (${owner.spaceId},'web','Discarded','discarded')
  `;
  const selection = {
    scopeKind: "entire_library" as const,
    credential,
    expiresAt,
    operations: [
      "documents:read",
      "source:read",
      "documents:read",
      "capture:write",
    ] satisfies ApiScope[],
  };
  const preview = await previewAgentGrant(db, owner, selection);
  expect(preview).toMatchObject({
    operations: ["capture:read", "capture:write", "documents:read"],
    preset: "custom",
    expiresAt,
    documentCount: 2,
    highlightCount: 0,
    projectCount: 0,
    documentChunksShared: false,
    snapshotsShared: false,
  });
  const create = {
    ...selection,
    label: "Personal",
    previewKey: preview.previewKey,
  };
  await db.client`update private.api_tokens set scopes = array['documents:read','source:read','capture:write','capture:read'] where id = ${tokenId}`;
  await expect(createAgentGrant(db, owner, create)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  const current = await previewAgentGrant(db, owner, selection);
  expect(current.operations).toEqual([
    "capture:read",
    "capture:write",
    "documents:read",
    "source:read",
  ]);
  const grant = await createAgentGrant(db, owner, {
    ...create,
    previewKey: current.previewKey,
  });
  expect(grant).toMatchObject({
    scopeKind: "entire_library",
    projectIds: [],
    projectNames: [],
    credentialExpiresAt: expiresAt,
    operations: current.operations,
  });
  expect(await listAgentGrants(db, owner)).toContainEqual(grant);
  const principal = {
    ...agentPrincipal(grant.operations),
    grantId: grant.id,
    tokenId,
  };
  const policy = {
    access: "granted",
    operation: "capture:write",
    projectTarget: "input_project_id",
  } as const;
  await enforceGrantBoundary(db, principal, policy, async () => ({}));
  await expect(
    enforceGrantBoundary(db, principal, policy, async () => ({
      projectId: null,
    })),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await revokeAgentGrant(db, owner, grant.id);
  await expect(
    enforceGrantBoundary(db, principal, policy, async () => ({})),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("selected and library previews count distinct live content without leaking a parent or a second Space", async () => {
  const otherUser = crypto.randomUUID();
  await db.client`insert into auth.users (id, email) values (${otherUser}, ${otherUser + "@almetia.test"})`;
  try {
    const [space] =
      await db.client`select id from public.spaces where owner_id = ${otherUser}`;
    const spaceId = z.uuid().parse(space?.id);
    const reader = { ...owner, userId: otherUser, spaceId };
    const projections =
      await db.client`insert into public.projects (space_id, name)
      select ${spaceId}, 'Project ' || n from generate_series(1,50) n returning id`;
    const projectIds = projections.map((row) => ProjectIdSchema.parse(row.id));
    const first = projectIds[0];
    if (first === undefined) throw new Error("Missing first Project");
    const shared = crypto.randomUUID();
    const privateParent = crypto.randomUUID();
    const discarded = crypto.randomUUID();
    const direct = crypto.randomUUID();
    const both = crypto.randomUUID();
    const note = crypto.randomUUID();
    await db.client`insert into public.documents (id,space_id,kind,title,reading_status) values
      (${shared},${spaceId},'web','Shared','inbox'),
      (${privateParent},${spaceId},'web','Private','archived'),
      (${discarded},${spaceId},'web','Discarded','discarded')`;
    await db.client`insert into public.highlights (id,space_id,document_id,text,content_hash,provenance) values
      (${direct},${spaceId},${privateParent},'Direct','direct',null),
      (${both},${spaceId},${shared},'Both','both',null),
      (gen_random_uuid(),${spaceId},${discarded},'Discarded','discarded',null),
      (gen_random_uuid(),${spaceId},null,'Unfiled','unfiled','verified')`;
    await db.client`insert into public.notes (id,space_id,title,slug,body_markdown)
      values (${note}, ${spaceId}, 'Note','note','Text')`;
    await db.client`insert into public.recall_cards (space_id,highlight_id,mode,front,back)
      values (${spaceId},${direct},'qa','Question','Answer')`;
    await db.client`insert into public.project_items (space_id,project_id,document_id,highlight_id,note_id) values
      (${spaceId},${first},${shared},null,null), (${spaceId},${first},${discarded},null,null),
      (${spaceId},${first},null,${both},null), (${spaceId},${first},null,${direct},null),
      (${spaceId},${first},null,null,${note})`;
    const operations = [...AGENT_FULL_OPERATIONS];
    const selection = {
      scopeKind: "selected_projects" as const,
      projectIds,
      operations,
    };
    const library = { scopeKind: "entire_library" as const, operations };
    expect(await previewAgentGrant(db, reader, library)).toMatchObject({
      projectCount: 50,
      documentCount: 2,
      highlightCount: 3,
      noteCount: 1,
      recallCardCount: 1,
      snapshotsShared: true,
      documentChunksShared: true,
      preset: "full",
    });
    expect(await previewAgentGrant(db, reader, selection)).toMatchObject({
      projectCount: 50,
      documentCount: 1,
      highlightCount: 2,
      noteCount: 1,
      recallCardCount: 1,
    });
    await expect(
      previewAgentGrant(db, reader, { ...selection, projectIds: [projectId] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      previewAgentGrant(db, { ...reader, spaceId: owner.spaceId }, library),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const apiTokenId = crypto.randomUUID();
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
      values (${apiTokenId}, ${spaceId}, 'Agent', ${sha256Hex(apiTokenId)}, ${API_SCOPES})`;
    const create = {
      ...selection,
      credential: { kind: "pat" as const, apiTokenId },
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    };
    const preview = await previewAgentGrant(db, reader, create);
    await db.client`update public.highlights set deleted_at = now() where id = ${direct}`;
    await expect(
      createAgentGrant(db, reader, {
        ...create,
        label: "Reader",
        previewKey: preview.previewKey,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const grant = await createAgentGrant(db, reader, {
      ...create,
      label: "Reader",
    });
    expect(grant.projectIds).toHaveLength(50);
    const agent = {
      ...agentPrincipal(grant.operations),
      userId: otherUser,
      spaceId,
      grantId: grant.id,
      tokenId: apiTokenId,
    };
    const policy = {
      access: "granted",
      operation: "capture:write",
      projectTarget: "input_project_id",
    } as const;
    await enforceGrantBoundary(db, agent, policy, async () => ({
      projectId: first,
    }));
    for (const input of [{}, { projectId }]) {
      await expect(
        enforceGrantBoundary(db, agent, policy, async () => input),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await db.client`update public.projects set deleted_at = now() where space_id = ${spaceId}`;
    expect(await listAgentGrants(db, reader)).toMatchObject([
      { scopeKind: "selected_projects", projectIds: [], projectNames: [] },
    ]);
    await expect(
      enforceGrantBoundary(db, agent, policy, async () => ({
        projectId: first,
      })),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await previewAgentGrant(db, reader, { ...selection, projectIds: [] }),
    ).toMatchObject({
      projectCount: 0,
      documentCount: 0,
      highlightCount: 0,
      noteCount: 0,
      recallCardCount: 0,
      snapshotsShared: false,
      documentChunksShared: false,
    });
  } finally {
    await db.client`delete from auth.users where id = ${otherUser}`;
  }
});

test("a Project preview changes when different Documents have the same total revision [control:preview-membership]", async () => {
  const apiTokenId = crypto.randomUUID();
  const selected = ProjectIdSchema.parse(crypto.randomUUID());
  await db.client`insert into private.api_tokens(id,space_id,name,token_hash,scopes)
    values (${apiTokenId},${owner.spaceId},'Library',${sha256Hex(apiTokenId)},${API_SCOPES})`;
  await db.client`insert into public.projects(id,space_id,name) values (${selected},${owner.spaceId},'Papers')`;
  const documents =
    await db.client`insert into public.documents(space_id,kind,title,sync_seq)
    select ${owner.spaceId},'web','Paper ' || n, n from generate_series(1,4) n returning id, sync_seq`;
  const share = async (a: number, b: number) => {
    const ids = documents
      .filter((doc) => [a, b].includes(Number(doc.sync_seq)))
      .map((doc) => z.uuid().parse(doc.id));
    await db.client`insert into public.project_items(space_id,project_id,document_id)
      select ${owner.spaceId},${selected},unnest(${ids}::uuid[])`;
  };
  const choice = {
    credential: { kind: "pat" as const, apiTokenId },
    scopeKind: "selected_projects" as const,
    projectIds: [selected],
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    operations: ["documents:read"] satisfies ApiScope[],
  };
  await share(1, 4);
  const first = await previewAgentGrant(db, owner, choice);
  expect(first.documentCount).toBe(2);
  expect(await previewAgentGrant(db, owner, choice)).toEqual(first);
  await db.client`update public.project_items set deleted_at=now() where project_id=${selected}`;
  await share(2, 3);
  const next = await previewAgentGrant(db, owner, choice);
  expect(next.documentCount).toBe(2);
  expect(next.previewKey).not.toBe(first.previewKey);
  await expect(
    createAgentGrant(db, owner, {
      ...choice,
      label: "Reader",
      previewKey: first.previewKey,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

test("[control:consent-replay] PAT replacement rolls back after invalidation and concurrent approvals rotate the credential once", async () => {
  const apiTokenId = crypto.randomUUID();
  const secret = `alm_pat_${crypto.randomUUID()}`;
  const resolver = createPrincipalResolver(
    db,
    new Es256JwksVerifier({ jwksUrl: "https://unused.invalid" }),
  );
  const resolve = (value: string) =>
    resolver.resolvePrincipal(`Bearer ${value}`);
  await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
    values (${apiTokenId}, ${owner.spaceId}, 'Assistant', ${sha256Hex(secret)}, ${API_SCOPES})`;
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const grant = await createAgentGrant(db, owner, {
    credential: { kind: "pat", apiTokenId },
    expiresAt,
    label: "Assistant",
    scopeKind: "entire_library",
    operations: ["documents:read", "source:read", "capture:write"],
  });
  const selection = {
    scopeKind: "selected_projects" as const,
    projectIds: [projectId],
    operations: ["documents:read"] satisfies ApiScope[],
    expiresAt,
  };
  const preview = () =>
    previewAgentGrant(db, owner, { ...selection, replaceId: grant.id });
  const edit = {
    ...selection,
    id: grant.id,
    label: "Reader",
    previewKey: (await preview()).previewKey,
  };
  const renamed = await updateAgentGrant(db, owner, {
    id: grant.id,
    label: "Renamed",
  });
  expect(renamed).toEqual({ ...grant, label: "Renamed" });
  await expect(updateAgentGrant(db, owner, edit)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  const current = { ...edit, previewKey: (await preview()).previewKey };
  await expect(
    updateAgentGrant(db, owner, { ...current, label: "" }),
  ).rejects.toMatchObject({
    cause: { code: "23514", constraint_name: "agent_grants_label_check" },
  });
  expect(await resolve(secret)).toMatchObject({
    ok: true,
    principal: { grantId: grant.id, grantOperations: grant.operations },
  });
  await recordGrantCall(
    db,
    { userId, grantId: grant.id },
    "documents.get",
    "allowed",
  );
  const results = await Promise.allSettled([
    updateAgentGrant(db, owner, current),
    updateAgentGrant(db, owner, current),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(
    results.find((result) => result.status === "rejected")?.reason,
  ).toMatchObject({ code: "CONFLICT" });
  const replacement = z
    .object({ id: AgentGrantIdSchema, rawToken: z.string() })
    .parse(results.find((result) => result.status === "fulfilled")?.value);
  expect(await resolve(secret)).toMatchObject({
    ok: false,
    failure: { status: 401 },
  });
  const updated = await resolve(replacement.rawToken);
  expect(updated).toMatchObject({
    ok: true,
    principal: { grantId: replacement.id, grantOperations: ["documents:read"] },
  });
  if (!updated.ok) throw new Error("Expected the replacement to work");
  await recordGrantCall(db, updated.principal, "documents.list", "allowed");
  const rows = (await listAgentGrants(db, owner)).filter(
    (row) =>
      row.credential.kind === "pat" && row.credential.apiTokenId === apiTokenId,
  );
  expect(rows).toMatchObject([
    {
      id: replacement.id,
      scopeKind: "selected_projects",
      projectNames: ["Research"],
      lastUsedAt: expect.any(String),
      status: "active",
    },
  ]);
  const [prior] =
    await db.client`select revoked_at is not null as revoked from public.agent_grants where id = ${grant.id}`;
  expect(prior?.revoked).toBe(true);
  const history = await listAgentGrantEvents(db, owner, {
    id: replacement.id,
    limit: 10,
  });
  expect(history.map(({ grantId, door }) => [grantId, door])).toEqual([
    [replacement.id, "documents.list"],
    [grant.id, "documents.get"],
  ]);
  await revokeAgentGrant(db, owner, replacement.id);
  expect(await resolve(replacement.rawToken)).toMatchObject({
    ok: false,
    failure: { kind: "grant_inactive" },
  });
  await expect(updateAgentGrant(db, owner, current)).rejects.toMatchObject({
    code: "CONFLICT",
  });
});

test("archive implies Document read until the PAT loses archive and read access [control:live-archive]", async () => {
  const apiTokenId = crypto.randomUUID();
  const secret = `alm_pat_${crypto.randomUUID()}`;
  await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes)
    values (${apiTokenId}, ${owner.spaceId}, 'Assistant', ${sha256Hex(secret)}, ${API_SCOPES})`;
  const grant = await createAgentGrant(db, owner, {
    credential: { kind: "pat", apiTokenId },
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    label: "Assistant",
    scopeKind: "entire_library",
    operations: ["documents:archive", "source:read", "projects:read"],
  });
  const resolver = createPrincipalResolver(
    db,
    new Es256JwksVerifier({ jwksUrl: "https://unused.invalid" }),
  );
  const resolve = () => resolver.resolvePrincipal(`Bearer ${secret}`);
  expect(await resolve()).toMatchObject({
    ok: true,
    principal: {
      grantOperations: [
        "documents:archive",
        "documents:read",
        "projects:read",
        "source:read",
      ],
    },
  });
  await db.client`update private.api_tokens set scopes = array['documents:archive','source:read','projects:read'] where id = ${apiTokenId}`;
  expect(await resolve()).toMatchObject({
    ok: true,
    principal: { grantOperations: grant.operations },
  });
  expect(
    (await listAgentGrants(db, owner)).find((row) => row.id === grant.id)
      ?.operations,
  ).toEqual(grant.operations);
  await db.client`update private.api_tokens set scopes = array['source:read','projects:read'] where id = ${apiTokenId}`;
  expect(await resolve()).toMatchObject({
    ok: true,
    principal: { grantOperations: ["projects:read"] },
  });
  expect(
    (await listAgentGrants(db, owner)).find((row) => row.id === grant.id)
      ?.operations,
  ).toEqual(["projects:read"]);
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
