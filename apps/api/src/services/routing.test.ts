import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootSpaceDb,
  chunks,
  documents,
  highlights,
  learningEnrolments,
  projectItems,
  projects,
  recallCards,
  type SpaceDb,
  spaces,
  withSpaceTransaction,
} from "@almetia/db";
import { createInMemoryJobTransport } from "@almetia/jobs";
import {
  API_SCOPES,
  DismissSuggestionOutputSchema,
  type AgentOperation,
  type ProjectId,
  SuggestForItemOutputSchema,
  SuggestInboxItemsOutputSchema,
} from "@almetia/schemas";
import { eq } from "drizzle-orm";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "../app";
import { type FetchLike, sha256Hex, type SpacePrincipal } from "../auth/jwks";
import { createAgentGrant } from "./grants";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

const OWNER_ID = "e6b31111-1111-4111-8111-111111111111";
const LAPSED_OWNER_ID = "e6b31222-2222-4222-8222-222222222222";

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

function unitVector(hotIndex: number): number[] {
  return Array.from({ length: 1536 }, (_, i) => (i === hotIndex ? 1 : 0));
}

describe("B31 routing API service, non-endorsement, and agent isolation", () => {
  let spaceDb: SpaceDb;
  let spaceId = "";
  let lapsedSpaceId = "";
  let ownerJwt = "";
  let lapsedJwt = "";
  let jwksFetch: FetchLike;
  let ownerPrincipal: SpacePrincipal;

  let projGrantedAId = "";
  let projGrantedBId = "";
  let projStubOnlyId = "";
  let projUngrantedCId = "";
  let projArchivedId = "";

  let inboxDocId = "";
  let unassignedInboxDocId = "";
  let discardedDocId = "";
  let docInGrantedAId = "";
  let docInUngrantedCId = "";
  let standaloneHlId = "";
  let activeParentHlId = "";
  let discardedParentHlId = "";
  let lapsedDocId = "";
  let lapsedProjId = "";

  let agentPatFull = "";
  let agentPatNoHighlights = "";
  let agentPatHighlightsOnly = "";

  beforeAll(async () => {
    spaceDb = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await spaceDb.client`
      delete from auth.users where id in (${OWNER_ID}, ${LAPSED_OWNER_ID})
    `;
    await spaceDb.client`
      insert into auth.users (id, email)
      values
        (${OWNER_ID}, 'b31-routing-owner@almetia.test'),
        (${LAPSED_OWNER_ID}, 'b31-routing-lapsed@almetia.test')
    `;

    const [ownerSpace] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, OWNER_ID));
    const [lapsedSpace] = await spaceDb.db
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.ownerId, LAPSED_OWNER_ID));
    if (!ownerSpace || !lapsedSpace) {
      throw new Error("Expected Spaces for B31 routing API tests");
    }
    spaceId = ownerSpace.id;
    lapsedSpaceId = lapsedSpace.id;

    const key = await generateKeyPair("ES256");
    const jwk = {
      ...(await exportJWK(key.publicKey)),
      kid: "b31-routing-k1",
      alg: "ES256",
      use: "sig",
    };
    jwksFetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });

    ownerJwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b31-routing-k1" })
      .setSubject(OWNER_ID)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);
    lapsedJwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "b31-routing-k1" })
      .setSubject(LAPSED_OWNER_ID)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(key.privateKey);

    ownerPrincipal = {
      kind: "jwt",
      userId: OWNER_ID,
      spaceId,
      scopes: API_SCOPES,
      plan: "trial",
      trialEndsAt: new Date(Date.now() + 86_400_000),
    };

    await withSpaceTransaction(
      spaceDb,
      { userId: OWNER_ID, role: "authenticated" },
      async (tx) => {
        const [pA, pB, pStub, pC, pArch] = await tx
          .insert(projects)
          .values([
            {
              spaceId,
              name: "Distributed Consensus",
              descriptionMarkdown:
                "Raft leader election, Paxos quorums, and replicated state machines.",
              status: "active",
            },
            {
              spaceId,
              name: "Storage Engines",
              descriptionMarkdown:
                "LSM-tree compaction, write-ahead logs, and Raft consensus durability.",
              status: "active",
            },
            {
              spaceId,
              name: "Opaque Vault",
              descriptionMarkdown: "Unrelated placeholder description.",
              status: "active",
            },
            {
              spaceId,
              name: "Private Ungranted Consensus Lab",
              descriptionMarkdown:
                "Raft consensus quorums and replicated state machine proofs.",
              status: "active",
            },
            {
              spaceId,
              name: "Archived Consensus Archive",
              descriptionMarkdown:
                "Raft consensus quorums and replicated state machines.",
              status: "archived",
            },
          ])
          .returning({ id: projects.id });
        if (!pA || !pB || !pStub || !pC || !pArch) {
          throw new Error("Expected seeded projects");
        }
        projGrantedAId = pA.id;
        projGrantedBId = pB.id;
        projStubOnlyId = pStub.id;
        projUngrantedCId = pC.id;
        projArchivedId = pArch.id;

        const [dInbox, dUnassignedInbox, dDiscarded, dInA, dInB, dInC] =
          await tx
            .insert(documents)
            .values([
              {
                spaceId,
                kind: "web",
                title: "Raft Leader Election and Write-Ahead Log Durability",
                author: "Diego Ongaro",
                canonicalUrl: "https://example.com/raft-wal",
                readingStatus: "inbox",
                brainStatus: "none",
              },
              {
                spaceId,
                kind: "web",
                title: "Unassigned Inbox Raft Quorums Article",
                readingStatus: "inbox",
                brainStatus: "none",
              },
              {
                spaceId,
                kind: "web",
                title: "Discarded Raft Consensus Notes",
                readingStatus: "discarded",
                brainStatus: "none",
              },
              {
                spaceId,
                kind: "web",
                title: "Replicated State Machines and Raft Quorums",
                readingStatus: "archived",
                brainStatus: "evergreen",
              },
              {
                spaceId,
                kind: "web",
                title: "Write-Ahead Log Compaction in Storage Engines",
                readingStatus: "archived",
                brainStatus: "evergreen",
              },
              {
                spaceId,
                kind: "web",
                title: "Secret Ungranted Consensus Proof",
                readingStatus: "archived",
                brainStatus: "evergreen",
              },
            ])
            .returning({ id: documents.id });
        if (
          !dInbox ||
          !dUnassignedInbox ||
          !dDiscarded ||
          !dInA ||
          !dInB ||
          !dInC
        ) {
          throw new Error("Expected seeded documents");
        }
        inboxDocId = dInbox.id;
        unassignedInboxDocId = dUnassignedInbox.id;
        discardedDocId = dDiscarded.id;
        docInGrantedAId = dInA.id;
        docInUngrantedCId = dInC.id;

        const [hlStandalone, hlStubOnly, hlActiveParent, hlDiscardedParent] =
          await tx
            .insert(highlights)
            .values([
              {
                spaceId,
                documentId: null,
                text: "LSM-tree compaction trades write amplification against write-ahead log durability.",
                contentHash: "b31-api-standalone-hl",
                provenance: "unverified",
                attributedWork: "Database Internals",
              },
              {
                spaceId,
                documentId: null,
                text: "Replicated state machines with Raft consensus quorums rely on monotonic term numbers.",
                contentHash: "b31-api-stub-hl",
                provenance: "unverified",
                attributedWork: "Hidden Highlight Source",
              },
              {
                spaceId,
                documentId: docInGrantedAId,
                text: "LSM-tree compaction, write-ahead logs, and Raft consensus durability notes.",
                contentHash: "b31-api-active-parent-hl",
              },
              {
                spaceId,
                documentId: discardedDocId,
                text: "LSM-tree compaction, write-ahead logs, and Raft consensus durability notes.",
                contentHash: "b31-api-discarded-parent-hl",
              },
            ])
            .returning({ id: highlights.id });
        if (
          !hlStandalone ||
          !hlStubOnly ||
          !hlActiveParent ||
          !hlDiscardedParent
        ) {
          throw new Error("Expected seeded highlights");
        }
        standaloneHlId = hlStandalone.id;
        activeParentHlId = hlActiveParent.id;
        discardedParentHlId = hlDiscardedParent.id;

        await tx.insert(projectItems).values([
          { spaceId, projectId: projGrantedAId, documentId: docInGrantedAId },
          {
            spaceId,
            projectId: projGrantedAId,
            highlightId: activeParentHlId,
          },
          {
            spaceId,
            projectId: projGrantedAId,
            highlightId: discardedParentHlId,
          },
          { spaceId, projectId: projGrantedBId, documentId: dInB.id },
          { spaceId, projectId: projStubOnlyId, highlightId: hlStubOnly.id },
          {
            spaceId,
            projectId: projUngrantedCId,
            documentId: docInUngrantedCId,
          },
        ]);

        await tx.insert(chunks).values([
          {
            spaceId,
            documentId: docInGrantedAId,
            chunkIndex: 0,
            content:
              "Raft consensus quorums and replicated state machine leader election.",
            embedding: unitVector(11),
          },
          {
            spaceId,
            documentId: dInB.id,
            chunkIndex: 0,
            content:
              "Write-ahead log durability, LSM-tree compaction, and Raft consensus logs.",
            embedding: unitVector(11),
          },
          {
            spaceId,
            highlightId: hlStubOnly.id,
            chunkIndex: 0,
            content:
              "Replicated state machines with Raft consensus quorums rely on monotonic term numbers.",
            embedding: unitVector(11),
          },
          {
            spaceId,
            documentId: docInUngrantedCId,
            chunkIndex: 0,
            content:
              "Private ungranted Raft consensus quorums and replicated state machines.",
            embedding: unitVector(11),
          },
        ]);
      },
    );

    // Seed lapsed space before marking it lapsed
    await withSpaceTransaction(
      spaceDb,
      { userId: LAPSED_OWNER_ID, role: "authenticated" },
      async (tx) => {
        const [p] = await tx
          .insert(projects)
          .values({
            spaceId: lapsedSpaceId,
            name: "Lapsed Raft Project",
            descriptionMarkdown:
              "Raft consensus and leader election protocols.",
            status: "active",
          })
          .returning({ id: projects.id });
        const [d] = await tx
          .insert(documents)
          .values({
            spaceId: lapsedSpaceId,
            kind: "web",
            title: "Raft Leader Election Notes",
            readingStatus: "inbox",
            brainStatus: "none",
          })
          .returning({ id: documents.id });
        if (!p || !d) throw new Error("Expected lapsed fixtures");
        lapsedProjId = p.id;
        lapsedDocId = d.id;
      },
    );
    await spaceDb.client`
      update public.spaces
      set plan = 'lapsed', trial_ends_at = now() - interval '2 days'
      where id = ${lapsedSpaceId}
    `;

    // Agent PAT 1: Granted Projects A and B with projects:read, documents:read, brain:read, source:read
    agentPatFull = "alm_pat_b31_agent_full_token_1234567890";
    const [tokFull] = await spaceDb.client<{ id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (
        ${spaceId},
        'B31 Agent Full',
        ${sha256Hex(agentPatFull)},
        ${["projects:read", "documents:read", "brain:read", "source:read"]}
      )
      returning id
    `;
    // Agent PAT 2: Granted Projects A and StubOnly with projects:read, documents:read, brain:read (NO highlights:read!)
    agentPatNoHighlights = "alm_pat_b31_agent_no_hl_token_1234567890";
    const [tokNoHl] = await spaceDb.client<{ id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (
        ${spaceId},
        'B31 Agent No Highlights',
        ${sha256Hex(agentPatNoHighlights)},
        ${["projects:read", "documents:read", "brain:read"]}
      )
      returning id
    `;
    // Agent PAT 3: Granted Projects A and B with projects:read and highlights:read ONLY (NO documents:read!)
    agentPatHighlightsOnly = "alm_pat_b31_agent_hl_only_token_1234567890";
    const [tokHlOnly] = await spaceDb.client<{ id: string }[]>`
      insert into private.api_tokens (space_id, name, token_hash, scopes)
      values (
        ${spaceId},
        'B31 Agent Highlights Only',
        ${sha256Hex(agentPatHighlightsOnly)},
        ${["projects:read", "highlights:read"]}
      )
      returning id
    `;
    if (!tokFull || !tokNoHl || !tokHlOnly) {
      throw new Error("Expected agent PAT tokens");
    }

    await createAgentGrant(spaceDb, ownerPrincipal, {
      projectIds: [projGrantedAId as ProjectId, projGrantedBId as ProjectId],
      operations: [
        "projects:read",
        "documents:read",
        "brain:read",
        "source:read",
      ],
      credential: { kind: "pat", apiTokenId: tokFull.id },
      label: "B31 Full Granted",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await createAgentGrant(spaceDb, ownerPrincipal, {
      projectIds: [projGrantedAId as ProjectId, projStubOnlyId as ProjectId],
      operations: ["projects:read", "documents:read", "brain:read"],
      credential: { kind: "pat", apiTokenId: tokNoHl.id },
      label: "B31 No Highlights",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await createAgentGrant(spaceDb, ownerPrincipal, {
      projectIds: [projGrantedAId as ProjectId, projGrantedBId as ProjectId],
      operations: ["projects:read", "highlights:read"],
      credential: { kind: "pat", apiTokenId: tokHlOnly.id },
      label: "B31 Highlights Only",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
  });

  afterAll(async () => {
    await spaceDb.client`
      delete from auth.users where id in (${OWNER_ID}, ${LAPSED_OWNER_ID})
    `;
    await spaceDb.close();
  });

  test("enforces non-endorsement across suggest, dismiss, and explicit projects.addItems confirm [control:b31-routing-no-auto-endorsement]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b31", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    // 1. Suggest for cold-start Inbox Document (reading_status=inbox, brain_status=none)
    const suggestResp = await app.request(
      `/v1/projects/suggestions/item?documentId=${inboxDocId}&limit=5`,
      { headers: { authorization: `Bearer ${ownerJwt}` } },
    );
    expect(suggestResp.status).toBe(200);
    const suggested = SuggestForItemOutputSchema.parse(
      await suggestResp.json(),
    );
    expect(suggested.suggestions.length).toBeGreaterThanOrEqual(2);
    const suggestedIds = suggested.suggestions.map((s) => s.projectId);
    expect(suggestedIds).toContain(projGrantedAId);
    expect(suggestedIds).toContain(projGrantedBId);
    expect(suggestedIds).not.toContain(projArchivedId);
    for (const s of suggested.suggestions) {
      expect(s.citedSources.length).toBeGreaterThanOrEqual(1);
    }

    // 2. Batch suggestInboxItems with documentIds and with projectId
    const batchResp = await app.request(
      `/v1/projects/suggestions/inbox?documentIds=${inboxDocId}`,
      { headers: { authorization: `Bearer ${ownerJwt}` } },
    );
    expect(batchResp.status).toBe(200);
    const batchBody = SuggestInboxItemsOutputSchema.parse(
      await batchResp.json(),
    );
    expect(batchBody.items).toHaveLength(1);
    expect(batchBody.items[0]?.documentId).toBe(inboxDocId);

    const byProjectResp = await app.request(
      `/v1/projects/suggestions/inbox?projectId=${projGrantedBId}`,
      { headers: { authorization: `Bearer ${ownerJwt}` } },
    );
    expect(byProjectResp.status).toBe(200);
    const byProjectBody = SuggestInboxItemsOutputSchema.parse(
      await byProjectResp.json(),
    );
    expect(byProjectBody.items.some((i) => i.documentId === inboxDocId)).toBe(
      true,
    );

    const archivedProjectResp = await app.request(
      `/v1/projects/suggestions/inbox?projectId=${projArchivedId}`,
      { headers: { authorization: `Bearer ${ownerJwt}` } },
    );
    expect(archivedProjectResp.status).toBe(200);
    expect(
      SuggestInboxItemsOutputSchema.parse(await archivedProjectResp.json())
        .items,
    ).toEqual([]);

    // 3. Dismiss one suggestion idempotently
    const dismiss1 = await app.request("/v1/projects/suggestions/dismiss", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({
        projectId: projGrantedAId,
        documentId: inboxDocId,
      }),
    });
    expect(dismiss1.status).toBe(200);
    const dismissBody1 = DismissSuggestionOutputSchema.parse(
      await dismiss1.json(),
    );
    expect(dismissBody1.alreadyDismissed).toBe(false);

    const dismiss2 = await app.request("/v1/projects/suggestions/dismiss", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({
        projectId: projGrantedAId,
        documentId: inboxDocId,
      }),
    });
    expect(dismiss2.status).toBe(200);
    const dismissBody2 = DismissSuggestionOutputSchema.parse(
      await dismiss2.json(),
    );
    expect(dismissBody2.alreadyDismissed).toBe(true);

    // Dismissed project no longer appears
    const afterDismissResp = await app.request(
      `/v1/projects/suggestions/item?documentId=${inboxDocId}&limit=5`,
      { headers: { authorization: `Bearer ${ownerJwt}` } },
    );
    expect(afterDismissResp.status).toBe(200);
    const afterDismiss = SuggestForItemOutputSchema.parse(
      await afterDismissResp.json(),
    );
    expect(afterDismiss.suggestions.map((s) => s.projectId)).not.toContain(
      projGrantedAId,
    );
    expect(afterDismiss.suggestions.map((s) => s.projectId)).toContain(
      projGrantedBId,
    );

    // 4. Confirm the other suggestion explicitly via projects.addItems
    const confirmResp = await app.request("/v1/projects/items", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerJwt}`,
      },
      body: JSON.stringify({
        projectId: projGrantedBId,
        items: [{ kind: "document", documentId: inboxDocId }],
      }),
    });
    expect(confirmResp.status).toBe(200);

    // Verify ADR 0004 & ADR 0013 D4 non-endorsement: reading_status, brain_status, enrolments, cards untouched
    await withSpaceTransaction(
      spaceDb,
      { userId: OWNER_ID, role: "authenticated" },
      async (tx) => {
        const [docRow] = await tx
          .select({
            readingStatus: documents.readingStatus,
            brainStatus: documents.brainStatus,
          })
          .from(documents)
          .where(eq(documents.id, inboxDocId));
        expect(docRow).toEqual({
          readingStatus: "inbox",
          brainStatus: "none",
        });

        const enrolments = await tx
          .select({ id: learningEnrolments.id })
          .from(learningEnrolments)
          .where(eq(learningEnrolments.spaceId, spaceId));
        expect(enrolments).toHaveLength(0);

        const cards = await tx
          .select({ id: recallCards.id })
          .from(recallCards)
          .where(eq(recallCards.spaceId, spaceId));
        expect(cards).toHaveLength(0);

        const memberships = await tx
          .select({ projectId: projectItems.projectId })
          .from(projectItems)
          .where(eq(projectItems.documentId, inboxDocId));
        expect(memberships.map((m) => m.projectId)).toEqual([projGrantedBId]);
      },
    );

    // 5. Discarded document returns [] on suggest and 400 on dismiss
    const discardedSuggest = await app.request(
      `/v1/projects/suggestions/item?documentId=${discardedDocId}`,
      { headers: { authorization: `Bearer ${ownerJwt}` } },
    );
    expect(discardedSuggest.status).toBe(200);
    expect(
      SuggestForItemOutputSchema.parse(await discardedSuggest.json())
        .suggestions,
    ).toEqual([]);

    const discardedDismiss = await app.request(
      "/v1/projects/suggestions/dismiss",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerJwt}`,
        },
        body: JSON.stringify({
          projectId: projGrantedBId,
          documentId: discardedDocId,
        }),
      },
    );
    expect(discardedDismiss.status).toBe(400);

    // 6. Lapsed Space allows read suggestions (200) and blocks dismiss (402)
    const lapsedRead = await app.request(
      `/v1/projects/suggestions/item?documentId=${lapsedDocId}`,
      { headers: { authorization: `Bearer ${lapsedJwt}` } },
    );
    expect(lapsedRead.status).toBe(200);

    const lapsedDismiss = await app.request(
      "/v1/projects/suggestions/dismiss",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${lapsedJwt}`,
        },
        body: JSON.stringify({
          projectId: lapsedProjId,
          documentId: lapsedDocId,
        }),
      },
    );
    expect(lapsedDismiss.status).toBe(402);
  });

  test("enforces almetia_agent isolation, drops unhydrated stubs, hides unassigned Inbox docs, and blocks owner_only doors [control:b31-routing-agent-isolation] [criterion:B31-DOORS-1]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b31", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });

    // 1. Agent with granted A & B gets ONLY granted B for docInGrantedA (never ungranted C)
    const agentValidResp = await app.request(
      `/v1/projects/suggestions/item?documentId=${docInGrantedAId}&limit=5`,
      { headers: { authorization: `Bearer ${agentPatFull}` } },
    );
    expect(agentValidResp.status).toBe(200);
    const agentValid = SuggestForItemOutputSchema.parse(
      await agentValidResp.json(),
    );
    expect(agentValid.suggestions.map((s) => s.projectId)).toEqual([
      projGrantedBId,
    ]);
    expect(agentValid.suggestions.map((s) => s.projectId)).not.toContain(
      projUngrantedCId,
    );
    expect(
      agentValid.suggestions[0]?.citedSources.length,
    ).toBeGreaterThanOrEqual(1);

    // 2. Agent asking about unassigned Inbox Document or Standalone Highlight or ungranted Project Document gets 404 (no existence oracle)
    const agentUnassignedInbox = await app.request(
      `/v1/projects/suggestions/item?documentId=${unassignedInboxDocId}`,
      { headers: { authorization: `Bearer ${agentPatFull}` } },
    );
    expect(agentUnassignedInbox.status).toBe(404);

    const agentUnassignedHl = await app.request(
      `/v1/projects/suggestions/item?highlightId=${standaloneHlId}`,
      { headers: { authorization: `Bearer ${agentPatFull}` } },
    );
    expect(agentUnassignedHl.status).toBe(404);

    const agentUngrantedDoc = await app.request(
      `/v1/projects/suggestions/item?documentId=${docInUngrantedCId}`,
      { headers: { authorization: `Bearer ${agentPatFull}` } },
    );
    expect(agentUngrantedDoc.status).toBe(404);

    // 3. Agent without highlights:read drops unhydrated highlight stub from StubOnly project
    const agentNoHlResp = await app.request(
      `/v1/projects/suggestions/item?documentId=${docInGrantedAId}&limit=5`,
      { headers: { authorization: `Bearer ${agentPatNoHighlights}` } },
    );
    expect(agentNoHlResp.status).toBe(200);
    const agentNoHl = SuggestForItemOutputSchema.parse(
      await agentNoHlResp.json(),
    );
    expect(agentNoHl.suggestions.map((s) => s.projectId)).not.toContain(
      projStubOnlyId,
    );

    // 3b. Agent with projects:read + highlights:read (NO documents:read) routes active-parent Highlights and excludes discarded-parent Highlights
    const agentActiveHlResp = await app.request(
      `/v1/projects/suggestions/item?highlightId=${activeParentHlId}&limit=5`,
      { headers: { authorization: `Bearer ${agentPatHighlightsOnly}` } },
    );
    expect(agentActiveHlResp.status).toBe(200);
    expect(
      SuggestForItemOutputSchema.parse(
        await agentActiveHlResp.json(),
      ).suggestions.map((s) => s.projectId),
    ).toEqual([projGrantedBId]);

    const ownerDiscardedHlResp = await app.request(
      `/v1/projects/suggestions/item?highlightId=${discardedParentHlId}&limit=5`,
      { headers: { authorization: `Bearer ${ownerJwt}` } },
    );
    expect(ownerDiscardedHlResp.status).toBe(200);
    expect(
      SuggestForItemOutputSchema.parse(await ownerDiscardedHlResp.json())
        .suggestions,
    ).toEqual([]);

    const agentDiscardedHlResp = await app.request(
      `/v1/projects/suggestions/item?highlightId=${discardedParentHlId}&limit=5`,
      { headers: { authorization: `Bearer ${agentPatHighlightsOnly}` } },
    );
    expect(agentDiscardedHlResp.status).toBe(200);
    expect(
      SuggestForItemOutputSchema.parse(await agentDiscardedHlResp.json())
        .suggestions,
    ).toEqual([]);

    // 4. Owner-only doors reject almetia_agent (403) and stay omitted from agent MCP tools/list
    const agentInboxResp = await app.request("/v1/projects/suggestions/inbox", {
      headers: { authorization: `Bearer ${agentPatFull}` },
    });
    expect(agentInboxResp.status).toBe(403);

    const agentDismissResp = await app.request(
      "/v1/projects/suggestions/dismiss",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${agentPatFull}`,
        },
        body: JSON.stringify({
          projectId: projGrantedBId,
          documentId: docInGrantedAId,
        }),
      },
    );
    expect(agentDismissResp.status).toBe(403);

    const mcpListResp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${agentPatFull}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    expect(mcpListResp.status).toBe(200);
    const mcpTools = (
      (await mcpListResp.json()) as {
        result: { tools: { name: string }[] };
      }
    ).result.tools.map((t) => t.name);
    expect(mcpTools).toContain("projects_suggest_for_item");
    expect(mcpTools).not.toContain("projects_suggest_inbox_items");
    expect(mcpTools).not.toContain("projects_dismiss_suggestion");

    // 5. MCP tool call works cleanly for agent on granted document
    const mcpCallResp = await app.request("/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${agentPatFull}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "projects_suggest_for_item",
          arguments: { documentId: docInGrantedAId, limit: 3 },
        },
      }),
    });
    expect(mcpCallResp.status).toBe(200);
    const mcpCallBody = (await mcpCallResp.json()) as {
      result: { structuredContent: unknown; isError?: boolean };
    };
    expect(mcpCallBody.result.isError).toBeUndefined();
    const mcpParsed = SuggestForItemOutputSchema.parse(
      mcpCallBody.result.structuredContent,
    );
    expect(mcpParsed.suggestions.map((s) => s.projectId)).toEqual([
      projGrantedBId,
    ]);
  });

  test("Project suggestions apply source permission to the cited passage [control:routing-source-mask]", async () => {
    const app = createApiApp({
      spaceDb,
      jwks: { jwksUrl: "https://jwks.local/b31", fetchFn: jwksFetch },
      jobTransport: createInMemoryJobTransport(),
    });
    const anchor = {
      snapshotId: crypto.randomUUID(),
      exact: "Replicated State Machines and Raft Quorums",
      prefix: "Before the quotation",
      suffix: "After the quotation",
      startOffset: 20,
      endOffset: 61,
    };
    const passage = crypto.randomUUID();
    const parent = crypto.randomUUID();
    await spaceDb.db.insert(documents).values({
      spaceId,
      id: parent,
      kind: "web",
      title: "Project papers",
      readingStatus: "archived",
    });
    await spaceDb.db.insert(highlights).values({
      spaceId,
      id: passage,
      documentId: parent,
      text: anchor.exact,
      contentHash: passage,
      anchor,
    });
    await spaceDb.db
      .insert(projectItems)
      .values({ spaceId, projectId: projGrantedBId, highlightId: passage });
    await spaceDb.db.insert(chunks).values({
      spaceId,
      highlightId: passage,
      chunkIndex: 0,
      content: anchor.exact,
      embedding: unitVector(11),
    });
    const tokenId = crypto.randomUUID();
    const token = "alm_pat_" + tokenId;
    const scopes: AgentOperation[] = [
      "projects:read",
      "documents:read",
      "highlights:read",
      "brain:read",
    ];
    const operations: AgentOperation[] = [...scopes, "source:read"];
    await spaceDb.client`insert into private.api_tokens (id,space_id,name,token_hash,scopes)
      values (${tokenId},${spaceId},'Routing',${sha256Hex(token)},${operations})`;
    await createAgentGrant(spaceDb, ownerPrincipal, {
      scopeKind: "entire_library",
      operations,
      credential: { kind: "pat", apiTokenId: tokenId },
      label: "Routing",
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    });
    const citation = async () => {
      const response = await app.request(
        `/v1/projects/suggestions/item?documentId=${docInGrantedAId}&limit=10`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(response.status).toBe(200);
      const { suggestions } = SuggestForItemOutputSchema.parse(
        await response.json(),
      );
      return suggestions
        .flatMap((entry) => entry.citedSources)
        .find(
          (source) =>
            source.kind === "highlight" && source.highlightId === passage,
        );
    };
    expect(await citation()).toMatchObject({ documentId: parent, anchor });
    await spaceDb.client`update private.api_tokens set scopes=${scopes} where id=${tokenId}`;
    expect(await citation()).toMatchObject({
      documentId: parent,
      anchor: { ...anchor, prefix: "", suffix: "" },
    });
  });
});
