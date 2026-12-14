import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { bootSpaceDb, type SpaceDb, withSpaceTransaction } from "@almetia/db";
import { type AgentGrantId, API_SCOPES } from "@almetia/schemas";
import { resolveVisibleCitations } from "./citations";

const DB_URL =
  process.env.ALMETIA_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:54922/postgres";

describe("resolveVisibleCitations", () => {
  const userId = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const sharedDocId = randomUUID();
  const privateDocId = randomUUID();
  const inheritedHighlightId = randomUUID();
  const directHighlightId = randomUUID();
  const standaloneHighlightId = randomUUID();
  const noteA = randomUUID();
  const snapshotId = randomUUID();
  const tokenId = randomUUID();
  const grantId = randomUUID() as AgentGrantId;
  let db: SpaceDb;
  let spaceId = "";

  beforeAll(async () => {
    db = bootSpaceDb({ connectionString: DB_URL, max: 3 });
    await db.client`insert into auth.users (id, email) values (${userId}, ${`citations-${userId}@almetia.test`})`;
    const [space] = await db.client<
      { id: string }[]
    >`select id from public.spaces where owner_id = ${userId}`;
    if (space === undefined) throw new Error("Missing Space");
    spaceId = space.id;

    await db.client`insert into public.projects (id, space_id, name) values
      (${projectA}, ${spaceId}, 'Project A'),
      (${projectB}, ${spaceId}, 'Project B')`;
    await db.client`insert into public.documents (id, space_id, kind, title, author, canonical_url) values
      (${sharedDocId}, ${spaceId}, 'web', 'Shared Essay', 'Ada Lovelace', 'https://example.com/shared'),
      (${privateDocId}, ${spaceId}, 'web', 'Private Essay', 'Secret Author', 'https://example.com/private')`;
    await db.client`insert into public.document_snapshots (id, space_id, document_id, markdown_content, extracted_with, content_hash) values
      (${snapshotId}, ${spaceId}, ${sharedDocId}, 'Shared essay body', 'defuddle', 'cit-snap-1')`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, location_start, location_end, chapter, anchor, content_hash) values
      (${inheritedHighlightId}, ${spaceId}, ${sharedDocId}, 'Shared passage', 'loc 10', 'loc 12', 'Ch 1', ${JSON.stringify(
        {
          snapshotId,
          exact: "Shared passage",
          prefix: "",
          suffix: "",
          startOffset: 0,
          endOffset: 14,
        },
      )}::jsonb, 'cit-hl-1'),
      (${directHighlightId}, ${spaceId}, ${privateDocId}, 'Directly shared passage from private doc', 'loc 20', null, null, '{}'::jsonb, 'cit-hl-2')`;
    await db.client`insert into public.highlights (id, space_id, document_id, text, provenance, attributed_to, attributed_work, attributed_url, attributed_locator, content_hash) values
      (${standaloneHighlightId}, ${spaceId}, null, 'Standalone proverb', 'verified', 'Grace Hopper', 'Lectures', 'https://example.com/hopper', 'p. 42', 'cit-hl-3')`;
    await db.client`insert into public.chunks (space_id, document_id, highlight_id, chunk_index, content) values
      (${spaceId}, ${sharedDocId}, ${inheritedHighlightId}, 0, 'Shared passage'),
      (${spaceId}, ${privateDocId}, ${directHighlightId}, 0, 'Directly shared passage from private doc')`;
    await db.client`insert into public.notes (id, space_id, title, slug, body_markdown) values
      (${noteA}, ${spaceId}, 'Shared Note', 'shared-note', 'Body')`;
    await db.client`insert into public.project_items (space_id, project_id, document_id, highlight_id, note_id) values
      (${spaceId}, ${projectA}, ${sharedDocId}, null, null),
      (${spaceId}, ${projectB}, ${sharedDocId}, null, null),
      (${spaceId}, ${projectB}, ${privateDocId}, null, null),
      (${spaceId}, ${projectA}, null, ${directHighlightId}, null),
      (${spaceId}, ${projectA}, null, ${standaloneHighlightId}, null),
      (${spaceId}, ${projectB}, null, ${standaloneHighlightId}, null),
      (${spaceId}, ${projectA}, null, null, ${noteA}),
      (${spaceId}, ${projectB}, null, null, ${noteA})`;
    await db.client`insert into private.api_tokens (id, space_id, name, token_hash, scopes) values
      (${tokenId}, ${spaceId}, 'Citation PAT', ${createHash("sha256").update(tokenId).digest("hex")}, ${API_SCOPES})`;
    await db.client`insert into public.agent_grants (id, space_id, api_token_id, label, operations, expires_at) values
      (${grantId}, ${spaceId}, ${tokenId}, 'Project A Grant', array['projects:read','documents:read','highlights:read','brain:read'], now() + interval '1 day')`;
    await db.client`insert into public.agent_grant_projects (space_id, grant_id, project_id) values
      (${spaceId}, ${grantId}, ${projectA})`;
  });

  afterAll(async () => {
    await db.client`delete from auth.users where id = ${userId}`;
    await db.close();
  });

  test("returns all Space projectIds for owner and strips ungranted projectIds and unshared parent metadata for almetia_agent", async () => {
    const ownerResolved = await withSpaceTransaction(
      db,
      { userId, role: "authenticated" },
      (tx) =>
        resolveVisibleCitations(tx, spaceId, {
          documentIds: [sharedDocId],
          highlightIds: [
            inheritedHighlightId,
            directHighlightId,
            standaloneHighlightId,
          ],
          noteIds: [noteA],
        }),
    );

    expect(ownerResolved.documents.get(sharedDocId)?.projectIds).toEqual(
      [projectA, projectB].sort(),
    );
    expect(
      ownerResolved.highlights.get(inheritedHighlightId)?.projectIds,
    ).toEqual([projectA, projectB].sort());
    expect(ownerResolved.highlights.get(directHighlightId)).toMatchObject({
      documentId: privateDocId,
      documentTitle: "Private Essay",
      projectIds: [projectA, projectB].sort(),
    });
    expect(ownerResolved.highlights.get(standaloneHighlightId)).toMatchObject({
      documentId: null,
      provenance: "verified",
      attributedTo: "Grace Hopper",
      attributedWork: "Lectures",
      attributedLocator: "p. 42",
      projectIds: [projectA, projectB].sort(),
    });
    expect(ownerResolved.notes.get(noteA)?.projectIds).toEqual(
      [projectA, projectB].sort(),
    );

    const agentResolved = await withSpaceTransaction(
      db,
      { userId, role: "almetia_agent", grantId },
      (tx) =>
        resolveVisibleCitations(tx, spaceId, {
          documentIds: [sharedDocId],
          highlightIds: [
            inheritedHighlightId,
            directHighlightId,
            standaloneHighlightId,
          ],
          noteIds: [noteA],
        }),
    );

    expect(agentResolved.documents.get(sharedDocId)).toEqual({
      kind: "document",
      documentId: sharedDocId,
      title: "Shared Essay",
      author: "Ada Lovelace",
      canonicalUrl: "https://example.com/shared",
      projectIds: [projectA],
    });
    expect(agentResolved.highlights.get(inheritedHighlightId)).toMatchObject({
      kind: "highlight",
      highlightId: inheritedHighlightId,
      documentId: sharedDocId,
      documentTitle: "Shared Essay",
      locationStart: "loc 10",
      locationEnd: "loc 12",
      chapter: "Ch 1",
      anchor: { snapshotId, exact: "Shared passage" },
      projectIds: [projectA],
    });
    expect(agentResolved.highlights.get(directHighlightId)).toMatchObject({
      kind: "highlight",
      highlightId: directHighlightId,
      documentId: null,
      documentTitle: null,
      documentAuthor: null,
      canonicalUrl: null,
      locationStart: "loc 20",
      projectIds: [projectA],
    });
    expect(agentResolved.highlights.get(standaloneHighlightId)).toMatchObject({
      kind: "highlight",
      highlightId: standaloneHighlightId,
      provenance: "verified",
      attributedWork: "Lectures",
      projectIds: [projectA],
    });
    expect(agentResolved.notes.get(noteA)).toEqual({
      kind: "note",
      noteId: noteA,
      title: "Shared Note",
      slug: "shared-note",
      projectIds: [projectA],
    });

    await db.client`update public.agent_grants set operations = array['highlights:read'] where id = ${grantId}`;
    const noProjectsOrDocs = await withSpaceTransaction(
      db,
      { userId, role: "almetia_agent", grantId },
      (tx) =>
        resolveVisibleCitations(tx, spaceId, {
          highlightIds: [inheritedHighlightId],
        }),
    );
    expect(noProjectsOrDocs.highlights.get(inheritedHighlightId)).toMatchObject(
      {
        documentId: null,
        documentTitle: null,
        projectIds: [],
      },
    );
  });

  test("filters project_items lookups to the requested records instead of loading all visible memberships", async () => {
    let loadedMembershipRows = -1;
    const resolved = await withSpaceTransaction(
      db,
      { userId, role: "authenticated" },
      async (tx) => {
        const observedTx = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === "select") {
              return (...args: unknown[]) => {
                const fields = args[0];
                const builder = Reflect.apply(target.select, target, args);
                const isMembershipSelect =
                  typeof fields === "object" &&
                  fields !== null &&
                  "projectId" in fields &&
                  "noteId" in fields;
                if (!isMembershipSelect) {
                  return builder;
                }
                const origFrom = builder.from.bind(builder);
                builder.from = (...fromArgs: unknown[]) => {
                  const query = origFrom(...fromArgs);
                  const origWhere = query.where.bind(query);
                  query.where = (...whereArgs: unknown[]) => {
                    const filtered = origWhere(...whereArgs);
                    return Promise.resolve(filtered).then((rows: unknown) => {
                      if (Array.isArray(rows)) {
                        loadedMembershipRows = rows.length;
                      }
                      return rows;
                    });
                  };
                  return query;
                };
                return builder;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        return resolveVisibleCitations(observedTx, spaceId, {
          noteIds: [noteA],
        });
      },
    );

    expect(resolved.notes.get(noteA)?.projectIds).toEqual(
      [projectA, projectB].sort(),
    );
    expect(loadedMembershipRows).toBe(2);
  });

  test("resolves visible inherited Project IDs from authorized chunks for brain:read plus projects:read without hydrating restricted Highlight metadata", async () => {
    await db.client`update public.agent_grants set operations = array['brain:read', 'projects:read'] where id = ${grantId}`;
    const scopes = new Set<"brain:read" | "projects:read">([
      "brain:read",
      "projects:read",
    ]);

    const agentResolved = await withSpaceTransaction(
      db,
      { userId, role: "almetia_agent", grantId },
      (tx) =>
        resolveVisibleCitations(
          tx,
          spaceId,
          { highlightIds: [inheritedHighlightId, directHighlightId] },
          { allowedScopes: scopes },
        ),
    );
    expect(agentResolved.highlights.get(inheritedHighlightId)).toEqual({
      kind: "highlight",
      highlightId: inheritedHighlightId,
      documentId: null,
      documentTitle: null,
      documentAuthor: null,
      canonicalUrl: null,
      locationStart: null,
      locationEnd: null,
      chapter: null,
      anchor: null,
      provenance: null,
      attributedTo: null,
      attributedWork: null,
      attributedUrl: null,
      attributedLocator: null,
      projectIds: [projectA],
    });
    expect(agentResolved.highlights.get(directHighlightId)?.projectIds).toEqual(
      [projectA],
    );

    const ownerPatResolved = await withSpaceTransaction(
      db,
      { userId, role: "authenticated" },
      (tx) =>
        resolveVisibleCitations(
          tx,
          spaceId,
          { highlightIds: [inheritedHighlightId] },
          { allowedScopes: scopes },
        ),
    );
    expect(ownerPatResolved.highlights.get(inheritedHighlightId)).toMatchObject(
      {
        documentId: null,
        documentTitle: null,
        locationStart: null,
        chapter: null,
        anchor: null,
        projectIds: [projectA, projectB].sort(),
      },
    );

    const withDocsNoHighlights = await withSpaceTransaction(
      db,
      { userId, role: "authenticated" },
      (tx) =>
        resolveVisibleCitations(
          tx,
          spaceId,
          { highlightIds: [inheritedHighlightId] },
          {
            allowedScopes: new Set([
              "brain:read",
              "projects:read",
              "documents:read",
            ]),
          },
        ),
    );
    expect(
      withDocsNoHighlights.highlights.get(inheritedHighlightId),
    ).toMatchObject({
      documentId: null,
      documentTitle: null,
      locationStart: null,
      chapter: null,
      projectIds: [projectA, projectB].sort(),
    });
  });
});
