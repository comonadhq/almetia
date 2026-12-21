import {
  type HighlightAnchor,
  HighlightAnchorSchema,
  type LibrarySearchHit,
  type LibrarySearchInput,
  LibrarySearchInputSchema,
  type LibrarySearchOutput,
  LibrarySearchOutputSchema,
  projectMarkdownToReaderText,
  type Result,
  type SyncPushOp,
  SyncPushOpSchema,
  TriageStateSchema,
} from "@almetia/schemas";
import type { LocalSpaceStore, SyncFetch } from "@almetia/sqlite-sync";
import { readVerifiedNotesView } from "./mobile-notes";
import {
  readVerifiedMobileHighlightsView,
  readVerifiedMobileProjectSearch,
} from "./mobile-parity";
import {
  type ActiveMobileSpaceSession,
  matchesDocumentTriage,
  resolveAuthorizedMobileSpaceId,
} from "./mobile-space-view";
import { rememberReaderHighlightAnchor } from "./reader-anchors";
import {
  getActiveMobileSessionUserId,
  getMobileSyncEpoch,
} from "./sync-lifecycle";

export interface MobileSearchRequest extends Partial<
  Pick<
    LibrarySearchInput,
    "types" | "readingStatuses" | "brainStatuses" | "projectIds" | "limit"
  >
> {
  readonly session: ActiveMobileSpaceSession | null;
  readonly offline: boolean;
  readonly query: string;
  readonly includeDiscarded?: boolean;
}

export type MobileSearchError =
  | "unauthorized"
  | "payment_required"
  | "forbidden"
  | "aborted"
  | "malformed_response"
  | "http_error"
  | "invalid_input"
  | "unavailable"
  | "stale";

interface SearchDependencies {
  readonly getStore: () => LocalSpaceStore;
  readonly apiBaseUrl: string;
  readonly fetchFn?: SyncFetch;
}

function searchInput(request: MobileSearchRequest) {
  return LibrarySearchInputSchema.safeParse({
    query: request.query,
    types: request.types,
    readingStatuses:
      request.readingStatuses ??
      (request.includeDiscarded ? TriageStateSchema.options : undefined),
    brainStatuses: request.brainStatuses,
    projectIds: request.projectIds,
    limit: request.limit,
  });
}

function isAbort(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "AbortError"
  );
}

function citationMatches(hit: LibrarySearchHit) {
  switch (hit.kind) {
    case "document":
      return hit.citation.documentId === hit.id;
    case "highlight":
      return hit.citation.highlightId === hit.id;
    case "note":
      return hit.citation.noteId === hit.id;
    default: {
      const unreachable: never = hit;
      return unreachable;
    }
  }
}

async function fetchPage(
  deps: SearchDependencies,
  input: LibrarySearchInput,
  token: string,
  signal: AbortSignal,
): Promise<Result<LibrarySearchOutput, MobileSearchError | "transport">> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined)
      params.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  const url = `${deps.apiBaseUrl}/v1/library/search?${params.toString()}`;
  let response: Response;
  try {
    response = await (deps.fetchFn ?? fetch)(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
  } catch (error) {
    return {
      ok: false,
      error: signal.aborted || isAbort(error) ? "aborted" : "transport",
    };
  }
  if (response.ok === false) {
    switch (response.status) {
      case 401:
        return { ok: false, error: "unauthorized" };
      case 402:
        return { ok: false, error: "payment_required" };
      case 403:
        return { ok: false, error: "forbidden" };
      default:
        return { ok: false, error: "http_error" };
    }
  }
  let rawText: string;
  try {
    rawText = await response.text();
  } catch (error) {
    return {
      ok: false,
      error: signal.aborted || isAbort(error) ? "aborted" : "transport",
    };
  }
  if (signal.aborted) {
    return { ok: false, error: "aborted" };
  }
  let body: unknown;
  try {
    body = JSON.parse(rawText);
  } catch {
    return { ok: false, error: "malformed_response" };
  }
  const parsed = LibrarySearchOutputSchema.safeParse(body);
  if (
    parsed.success === false ||
    parsed.data.query !== input.query ||
    parsed.data.hits.every(citationMatches) === false
  )
    return { ok: false, error: "malformed_response" };
  return { ok: true, value: parsed.data };
}

type CachedHit = ReturnType<LocalSpaceStore["searchLocalLibrary"]>[number];
type Candidate = LibrarySearchHit | CachedHit | PendingHit;
interface Segment {
  readonly start: number;
  readonly text: string;
  readonly marked: boolean;
}

export function parseSearchSnippet(snippet: string): readonly Segment[] {
  const segments: Segment[] = [];
  let start = 0;
  function append(text: string, marked: boolean) {
    if (text.length === 0) return;
    segments.push({
      start,
      marked,
      text: text
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&"),
    });
  }
  for (const mark of snippet.matchAll(/<mark>(.*?)<\/mark>/gs)) {
    append(snippet.slice(start, mark.index), false);
    start = mark.index + 6;
    append(mark[1] ?? "", true);
    start = mark.index + mark[0].length;
  }
  append(snippet.slice(start), false);
  return segments;
}

function documentIdOf(hit: Candidate) {
  if ("documentId" in hit) return hit.documentId;
  if (hit.kind === "note") return null;
  return hit.citation.documentId;
}

function cachedAnchor(store: LocalSpaceStore, documentId: string, id: string) {
  const json = store
    .listHighlights(documentId)
    .find((row) => row.id === id)?.anchor_json;
  if (json === undefined || json === null) return null;
  try {
    return HighlightAnchorSchema.safeParse(JSON.parse(json)).data ?? null;
  } catch {
    return null;
  }
}

function destination(
  hit: Candidate,
  store: LocalSpaceStore,
  spaceId: string,
  epoch: number,
) {
  const { id } = hit;
  if (hit.kind === "document")
    return { pathname: "/document/[id]", params: { id } } as const;
  if (hit.kind === "note")
    return { pathname: "/notes/[id]", params: { id } } as const;
  const documentId = documentIdOf(hit);
  const safe = {
    pathname: "/highlights",
    params: { highlightId: id },
  } as const;
  if (documentId === null || ("snippetMasked" in hit && hit.snippetMasked))
    return safe;
  const anchor =
    "citation" in hit
      ? hit.citation.anchor
      : "anchor" in hit && hit.isLocalDraft
        ? hit.anchor
        : cachedAnchor(store, documentId, id);
  if (
    anchor === null ||
    anchor.endOffset - anchor.startOffset !== anchor.exact.length
  )
    return safe;
  rememberReaderHighlightAnchor({
    spaceId,
    documentId,
    highlightId: id,
    anchor,
    epoch,
  });
  return {
    pathname: "/document/[id]",
    params: {
      id: documentId,
      highlightId: id,
      snapshotId: anchor.snapshotId,
      startOffset: String(anchor.startOffset),
      endOffset: String(anchor.endOffset),
    },
  } as const;
}

function presentHit(
  hit: Candidate,
  store: LocalSpaceStore,
  spaceId: string,
  epoch: number,
) {
  const masked = "snippetMasked" in hit && hit.snippetMasked;
  const pending = "isLocalDraft" in hit;
  const segments = masked
    ? [{ start: 0, text: "Preview unavailable.", marked: false }]
    : pending
      ? [{ start: 0, text: hit.snippet, marked: false }]
      : parseSearchSnippet(hit.snippet);
  return {
    id: hit.id,
    kind: hit.kind,
    title: hit.title,
    segments,
    route: destination(hit, store, spaceId, epoch),
    pendingSync: pending,
    isLocalDraft: pending && hit.isLocalDraft,
    note: pending ? hit.note : null,
  };
}

interface PendingHit {
  readonly kind: LibrarySearchHit["kind"];
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly note: string | null;
  readonly isLocalDraft: boolean;
  readonly documentId: string | null;
  readonly anchor: HighlightAnchor | null;
}

const SEARCH_TOKEN_PATTERN = /([\p{L}\p{N}\p{M}%_]+)/gu;

function normalizeSearchToken(token: string): string {
  return token.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase();
}

function extractSearchTokens(text: string): readonly string[] {
  const raw =
    text
      .match(SEARCH_TOKEN_PATTERN)
      ?.filter((term) => /[\p{L}\p{N}]/u.test(term)) ?? [];
  return raw.map(normalizeSearchToken);
}

function extractPendingBodySnippet(
  bodyText: string | null,
  queryTokens: readonly string[],
  fallback: string,
): string {
  if (bodyText === null || bodyText.trim().length === 0) {
    return fallback;
  }
  const normalizedTarget = new Set(queryTokens);
  for (const match of bodyText.matchAll(SEARCH_TOKEN_PATTERN)) {
    if (normalizedTarget.has(normalizeSearchToken(match[0]))) {
      const start = Math.max(0, match.index - 80);
      return bodyText.slice(start, start + 240);
    }
  }
  return fallback;
}

function overlayFor(
  store: LocalSpaceStore,
  spaceId: string,
  sessionUserId: string,
  input: LibrarySearchInput,
  currentSyncEpoch?: number,
) {
  return store.readSnapshot(() => {
    const scope = {
      sessionUserId,
      getStore: () => store,
      ...(currentSyncEpoch !== undefined ? { currentSyncEpoch } : {}),
    };
    const authorizedSpaceId = resolveAuthorizedMobileSpaceId(scope);
    if (authorizedSpaceId !== spaceId) return null;
    const projectIds = input.projectIds && new Set(input.projectIds);
    const projects = readVerifiedMobileProjectSearch({
      ...scope,
      query: input.query,
      projectIds,
    });
    if (projects === null) return null;
    const { memberships } = projects;
    const docsById = new Map(store.listDocuments().map((doc) => [doc.id, doc]));
    const outboxItems = store.listOutbox({ spaceId, status: "queued" });
    const ops: SyncPushOp[] = [];
    for (const item of outboxItems) {
      try {
        const parsed = SyncPushOpSchema.safeParse(
          JSON.parse(item.payload_json),
        );
        if (parsed.success) ops.push(parsed.data);
      } catch {}
    }
    const deleted = new Set<string>();
    const deletedHighlights = new Set<string>();
    const deletedNotes = new Set<string>();
    const triage = new Map<string, { reading?: string; brain?: string }>();
    const anchors = new Map<string, HighlightAnchor>();
    const addedByHighlight = new Map<string, Set<string>>();
    const membershipChanges = new Set<string>();
    const deletedProjects = new Set<string>(
      store.listDeletedProjectIds(spaceId),
    );
    for (const item of store.listOutbox({ spaceId, status: "queued" })) {
      if (
        item.kind === "highlight.delete" &&
        item.pending_highlight_id !== null
      ) {
        deletedHighlights.add(item.pending_highlight_id);
      }
    }
    for (const op of ops) {
      if (op.kind === "removal.confirm" && op.spaceId === spaceId) {
        const { action } = op;
        if (action.kind === "delete_document") deleted.add(action.documentId);
        if (action.kind === "delete_note") deletedNotes.add(action.noteId);
        if (action.kind === "delete_highlight")
          deletedHighlights.add(action.highlightId);
      }
      if (op.kind === "document.delete") deleted.add(op.documentId);
      if (op.kind === "highlight.delete") deletedHighlights.add(op.id);
      if (op.kind === "document.triage") {
        if (!matchesDocumentTriage(docsById.get(op.documentId), op)) continue;
        const current = triage.get(op.documentId) ?? {};
        if (op.readingStatus !== undefined) current.reading = op.readingStatus;
        if (op.brainStatus !== undefined) current.brain = op.brainStatus;
        triage.set(op.documentId, current);
      }
      if (op.kind === "highlight.create" && op.anchor)
        anchors.set(op.clientOpId, op.anchor);
      if (op.kind === "project.delete") deletedProjects.add(op.id);
      if (op.kind === "highlight.standalone.create" && op.projectId) {
        const set = addedByHighlight.get(op.clientOpId) ?? new Set<string>();
        set.add(op.projectId);
        addedByHighlight.set(op.clientOpId, set);
      }
      if (op.kind === "project.items.remove") {
        for (const item of op.items) {
          if (item.kind === "highlight") {
            addedByHighlight.get(item.highlightId)?.delete(op.projectId);
          }
        }
      }
      if (
        (op.kind === "project.items.add" ||
          op.kind === "project.items.remove") &&
        projectIds?.has(op.projectId)
      ) {
        for (const item of op.items) {
          const id =
            item.kind === "document"
              ? item.documentId
              : item.kind === "note"
                ? item.noteId
                : item.highlightId;
          membershipChanges.add(id);
        }
      }
    }
    const hasDeletedRequestedProject =
      projectIds !== undefined &&
      [...projectIds].some((id) => deletedProjects.has(id));
    const added = new Set<string>();
    if (projectIds !== undefined) {
      for (const [highlightId, hlProjectIds] of addedByHighlight) {
        for (const pid of hlProjectIds) {
          if (projectIds.has(pid) && !deletedProjects.has(pid)) {
            added.add(highlightId);
            break;
          }
        }
      }
    }
    const pendingCandidates: {
      readonly hit: PendingHit;
      readonly searchText: string;
    }[] = [];
    const replaced = new Set<string>();
    const queryTokens = extractSearchTokens(input.query);
    function add(hit: PendingHit, fields: (string | null)[]) {
      const searchText = fields
        .filter((value): value is string => value !== null && value.length > 0)
        .join(" ");
      if (searchText.length > 0) {
        pendingCandidates.push({ hit, searchText });
      }
    }
    if (
      ops.some((op) => op.kind.startsWith("highlight.")) ||
      membershipChanges.size > 0 ||
      triage.size > 0
    ) {
      const highlightsView = readVerifiedMobileHighlightsView(scope);
      if (!highlightsView.authorized) return null;
      for (const h of highlightsView.items) {
        if (
          h.pendingSync === false &&
          membershipChanges.has(h.id) === false &&
          (h.documentId === null ||
            (membershipChanges.has(h.documentId) === false &&
              triage.has(h.documentId) === false))
        )
          continue;
        if (h.pendingSync) replaced.add(h.id);
        add(
          {
            kind: "highlight",
            id: h.id,
            documentId: h.documentId,
            title: h.sourceTitle,
            snippet: [h.text, h.note].filter(Boolean).join(" · "),
            note: h.note,
            isLocalDraft: h.isLocalDraft,
            anchor: anchors.get(h.id) ?? null,
          },
          [
            h.text,
            h.note,
            h.attributedTo,
            h.attributedWork,
            h.attributedUrl,
            h.attributedLocator,
            h.sourceTitle,
          ],
        );
      }
    }
    if (
      ops.some((op) => op.kind === "note.upsert") ||
      membershipChanges.size > 0
    ) {
      const notesView = readVerifiedNotesView(scope);
      if (!notesView.authorized) return null;
      for (const n of notesView.notes) {
        if (n.pendingSync === false && membershipChanges.has(n.id) === false)
          continue;
        if (n.pendingSync) replaced.add(n.id);
        add(
          {
            kind: "note",
            id: n.id,
            documentId: null,
            title: n.title,
            snippet: n.bodyMarkdown.slice(0, 240),
            note: null,
            isLocalDraft: n.noteId === null,
            anchor: null,
          },
          [n.title, n.bodyMarkdown],
        );
      }
    }
    for (const id of new Set([...triage.keys(), ...membershipChanges])) {
      const doc = docsById.get(id) ?? null;
      if (doc !== null) {
        const snapshot = store.getLatestSnapshot(id);
        const bodyText =
          snapshot === null
            ? null
            : projectMarkdownToReaderText(snapshot.markdown_content).plainText;
        const metadataFields = [doc.title, doc.author, doc.canonical_url];
        const metadataText = metadataFields
          .filter(
            (value): value is string => value !== null && value.length > 0,
          )
          .join(" ");
        const metadataMatched =
          metadataText.length > 0 &&
          store.matchLocalSearchTexts(input.query, [metadataText]).has(0);
        add(
          {
            kind: "document",
            id,
            documentId: id,
            title: doc.title,
            snippet: metadataMatched
              ? (doc.author ?? "")
              : extractPendingBodySnippet(
                  bodyText,
                  queryTokens,
                  doc.author ?? "",
                ),
            note: null,
            isLocalDraft: false,
            anchor: null,
          },
          [...metadataFields, bodyText],
        );
      }
    }
    const matchedPendingIndices = store.matchLocalSearchTexts(
      input.query,
      pendingCandidates.map((entry) => entry.searchText),
    );
    const pending: PendingHit[] = [];
    for (let index = 0; index < pendingCandidates.length; index += 1) {
      if (!matchedPendingIndices.has(index)) continue;
      const entry = pendingCandidates[index];
      if (entry !== undefined) {
        pending.push(entry.hit);
      }
    }

    function belongs(hit: Candidate, doc: string | null) {
      if (projectIds === undefined) return true;
      if (added.has(hit.id)) return true;
      if (
        "citation" in hit &&
        membershipChanges.has(hit.id) === false &&
        (doc === null || membershipChanges.has(doc) === false)
      ) {
        return (
          hasDeletedRequestedProject === false ||
          hit.citation.projectIds.some(
            (id) => projectIds.has(id) && deletedProjects.has(id) === false,
          )
        );
      }
      return memberships.some(
        (group) =>
          (doc !== null && group.documentIds.has(doc)) ||
          group.highlightIds.has(hit.id) ||
          group.noteIds.has(hit.id),
      );
    }

    function visible(hit: Candidate) {
      if (hit.kind === "note" && deletedNotes.has(hit.id)) return false;
      if (input.types && input.types.includes(hit.kind) === false) return false;
      if (hit.kind === "highlight") {
        if (deletedHighlights.has(hit.id)) return false;
        const presence = store.getHighlightDocumentPresence(
          hit.id,
          "__check__",
          spaceId,
        );
        if (presence === "deleted") return false;
      }
      const id = documentIdOf(hit);
      if (id !== null && deleted.has(id)) return false;
      if (belongs(hit, id) === false) return false;
      const change = id === null ? undefined : triage.get(id);
      if (change === undefined && "citation" in hit) return true;
      const doc = id === null ? null : (docsById.get(id) ?? null);
      if (
        id !== null &&
        doc === null &&
        ("isLocalDraft" in hit || "score" in hit)
      )
        return false;
      const reading = change?.reading ?? doc?.reading_status;
      const brain = change?.brain ?? doc?.brain_status ?? "evergreen";
      if (
        reading !== undefined &&
        input.readingStatuses.some((status) => status === reading) === false
      )
        return false;
      return input.brainStatuses?.some((status) => status === brain) ?? true;
    }
    const needsStatusBroaden =
      triage.size > 0 &&
      (input.readingStatuses.length < TriageStateSchema.options.length ||
        input.brainStatuses !== undefined);
    const needsProjectBroaden =
      membershipChanges.size > 0 && input.projectIds !== undefined;
    const localHighlightsById =
      needsStatusBroaden &&
      needsProjectBroaden &&
      (input.types === undefined || input.types.includes("highlight"))
        ? new Map(
            store.listHighlights().map((row) => [row.id, row.document_id]),
          )
        : null;
    let needsDualBroaden = false;
    if (needsStatusBroaden && needsProjectBroaden) {
      for (const id of membershipChanges) {
        if (triage.has(id)) {
          needsDualBroaden = true;
          break;
        }
        if (localHighlightsById !== null) {
          const parentDocId = localHighlightsById.get(id);
          if (parentDocId !== undefined) {
            if (parentDocId !== null && triage.has(parentDocId)) {
              needsDualBroaden = true;
              break;
            }
          } else if (!docsById.has(id) && store.getNoteById(id) === null) {
            needsDualBroaden = true;
            break;
          }
        }
      }
    }
    const broadenedPasses: {
      readonly broadenStatus: boolean;
      readonly broadenProjects: boolean;
      readonly admit: (hit: Candidate) => boolean;
    }[] = [];
    if (needsStatusBroaden) {
      broadenedPasses.push({
        broadenStatus: true,
        broadenProjects: false,
        admit(hit) {
          const docId = documentIdOf(hit);
          return docId !== null && triage.has(docId);
        },
      });
    }
    if (needsProjectBroaden) {
      broadenedPasses.push({
        broadenStatus: false,
        broadenProjects: true,
        admit(hit) {
          const docId = documentIdOf(hit);
          return (
            membershipChanges.has(hit.id) ||
            (docId !== null && membershipChanges.has(docId))
          );
        },
      });
    }
    if (needsDualBroaden) {
      broadenedPasses.push({
        broadenStatus: true,
        broadenProjects: true,
        admit(hit) {
          const docId = documentIdOf(hit);
          return (
            docId !== null &&
            triage.has(docId) &&
            (membershipChanges.has(hit.id) || membershipChanges.has(docId))
          );
        },
      });
    }

    return {
      projects: projects.projects.map((project) => ({
        ...project,
        route: {
          pathname: "/projects/[id]",
          params: { id: project.id },
        } as const,
      })),
      hasPendingWrites: outboxItems.length > 0,
      broaden: triage.size > 0 || membershipChanges.size > 0,
      broadenedPasses,
      admitBroadened(entry: BroadenedCandidate): boolean {
        const docId = documentIdOf(entry.hit);
        if (entry.broadenStatus) {
          const hasPendingStatus = docId !== null && triage.has(docId);
          if (!hasPendingStatus) {
            const doc = docId === null ? null : (docsById.get(docId) ?? null);
            if (doc === null) return false;
            if (
              input.readingStatuses.some(
                (status) => status === doc.reading_status,
              ) === false
            ) {
              return false;
            }
            if (
              input.brainStatuses !== undefined &&
              input.brainStatuses.some(
                (status) => status === doc.brain_status,
              ) === false
            ) {
              return false;
            }
          }
        }
        if (entry.broadenProjects && projectIds !== undefined) {
          const hasPendingMembership =
            membershipChanges.has(entry.hit.id) ||
            (docId !== null && membershipChanges.has(docId));
          if (!hasPendingMembership) {
            const inRemoteProject =
              "citation" in entry.hit &&
              entry.hit.citation.projectIds.some(
                (id) => projectIds.has(id) && deletedProjects.has(id) === false,
              );
            const inLocalProject = memberships.some(
              (group) =>
                (docId !== null && group.documentIds.has(docId)) ||
                group.highlightIds.has(entry.hit.id) ||
                group.noteIds.has(entry.hit.id),
            );
            if (!inRemoteProject && !inLocalProject) {
              return false;
            }
          }
        }
        return true;
      },
      merge(candidates: readonly Candidate[]) {
        const unique = new Map<string, Candidate>();
        const protectedIds = new Set(
          candidates
            .filter(
              (hit) =>
                "citation" in hit &&
                (hit.snippetMasked ||
                  (hit.kind === "highlight" &&
                    hit.citation.documentId === null &&
                    hit.citation.provenance === null)),
            )
            .map((hit) => hit.id),
        );
        for (const hit of pending)
          if (
            replaced.has(hit.id) &&
            protectedIds.has(hit.id) === false &&
            visible(hit)
          )
            unique.set(hit.id, hit);
        for (const hit of candidates) {
          if (
            (replaced.has(hit.id) && protectedIds.has(hit.id) === false) ||
            unique.has(hit.id) ||
            visible(hit) === false
          )
            continue;
          unique.set(hit.id, hit);
        }
        for (const hit of pending)
          if (
            unique.has(hit.id) === false &&
            protectedIds.has(hit.id) === false &&
            visible(hit)
          )
            unique.set(hit.id, hit);
        return [...unique.values()];
      },
    };
  });
}

interface Continuation {
  readonly pageChainId: number;
  readonly count: number;
}

export interface MobileSearchPage {
  readonly source: "library.search" | "fts5";
  readonly pageChainId: number;
  readonly hits: readonly ReturnType<typeof presentHit>[];
  readonly projects: NonNullable<ReturnType<typeof overlayFor>>["projects"];
  readonly hasPendingWrites: boolean;
  readonly next: Continuation | null;
}

interface BroadenedCandidate {
  readonly hit: Candidate;
  readonly broadenStatus: boolean;
  readonly broadenProjects: boolean;
}

interface Chain {
  readonly offline: boolean;
  readonly key: string;
  readonly page: MobileSearchPage;
  readonly candidates: readonly Candidate[];
  readonly broadenedCandidates: readonly BroadenedCandidate[];
  readonly cursor: string | null;
  readonly seen: ReadonlySet<string>;
  readonly supplementalLoaded: boolean;
}

type SearchResult = Result<MobileSearchPage, MobileSearchError>;

export function createMobileSearchController(deps: SearchDependencies) {
  let sequence = 0;
  let pageChainId = 0;
  let active: AbortController | undefined;
  let chain: Chain | undefined;

  function cancel() {
    sequence++;
    active?.abort();
    chain = undefined;
  }

  async function search(
    request: MobileSearchRequest,
    next?: Continuation,
  ): Promise<SearchResult> {
    if (next !== undefined && next !== chain?.page.next)
      return { ok: false, error: "stale" };
    const previous = next === undefined ? undefined : chain;
    cancel();
    const controller = new AbortController();
    active = controller;
    const seq = sequence;
    const { session, offline } = request;
    if (session === null || session.access_token.length === 0)
      return { ok: false, error: "unauthorized" };
    const parsed = searchInput(request);
    if (parsed.success === false) return { ok: false, error: "invalid_input" };
    const input = parsed.data;
    try {
      const store = deps.getStore();
      const epoch = getMobileSyncEpoch();
      function authorizedSpace() {
        const userId = getActiveMobileSessionUserId();
        if (userId !== undefined && userId !== session?.user.id) return null;
        return resolveAuthorizedMobileSpaceId({
          sessionUserId: session?.user.id ?? null,
          getStore: () => store,
          currentSyncEpoch: epoch,
        });
      }
      const resume = previous?.offline === offline ? previous : undefined;
      let id = resume?.page.pageChainId ?? ++pageChainId;
      let count = (resume?.page.hits.length ?? 0) + input.limit;
      let source = resume?.page.source ?? (offline ? "fts5" : "library.search");
      let candidates = source === "fts5" ? [] : [...(resume?.candidates ?? [])];
      let broadenedCandidates =
        source === "fts5" ? [] : [...(resume?.broadenedCandidates ?? [])];
      const seen = new Set(resume?.seen);
      let cursor = resume?.cursor ?? null;
      let supplementalLoaded = resume?.supplementalLoaded ?? false;
      let more = resume === undefined || cursor !== null || source === "fts5";
      const mergeWithBroadened = (
        currentOverlay: NonNullable<ReturnType<typeof overlayFor>>,
      ) =>
        broadenedCandidates.length === 0
          ? currentOverlay.merge(candidates)
          : currentOverlay.merge([
              ...candidates,
              ...broadenedCandidates
                .filter((entry) => currentOverlay.admitBroadened(entry))
                .map((entry) => entry.hit),
            ]);
      const initial = store.readSnapshot(() => {
        const resolvedSpaceId = authorizedSpace();
        if (resolvedSpaceId === null) {
          return { kind: "error", error: "unauthorized" } as const;
        }
        const resolvedKey = JSON.stringify([
          resolvedSpaceId,
          session.user.id,
          session.access_token,
          epoch,
          input,
        ]);
        if (previous !== undefined && previous.key !== resolvedKey) {
          return { kind: "error", error: "stale" } as const;
        }
        const initialOverlay = overlayFor(
          store,
          resolvedSpaceId,
          session.user.id,
          input,
          epoch,
        );
        if (initialOverlay === null) {
          return { kind: "error", error: "unauthorized" } as const;
        }
        if (source === "fts5") {
          let ftsHits = mergeWithBroadened(initialOverlay);
          while (more && (ftsHits.length < count || candidates.length === 0)) {
            const batchLimit = Math.max(input.limit, count - ftsHits.length);
            const local = initialOverlay.broaden
              ? {
                  query: input.query,
                  types: input.types,
                  includeDiscarded: true,
                }
              : input;
            const rows = store.searchLocalLibrary({
              ...local,
              spaceId: resolvedSpaceId,
              limit: batchLimit + 1,
              offset: candidates.length,
            });
            candidates.push(...rows.slice(0, batchLimit));
            more = rows.length > batchLimit;
            ftsHits = mergeWithBroadened(initialOverlay);
          }
          return {
            kind: "fts5",
            key: resolvedKey,
            page: {
              source,
              projects: initialOverlay.projects,
              hasPendingWrites: initialOverlay.hasPendingWrites,
              pageChainId: id,
              hits: ftsHits
                .slice(0, count)
                .map((hit) => presentHit(hit, store, resolvedSpaceId, epoch)),
              next:
                more || ftsHits.length > count
                  ? { pageChainId: id, count }
                  : null,
            },
          } as const;
        }
        return {
          kind: "online",
          spaceId: resolvedSpaceId,
          key: resolvedKey,
          overlay: initialOverlay,
        } as const;
      });
      if (initial.kind === "error") {
        return { ok: false, error: initial.error };
      }
      if (initial.kind === "fts5") {
        chain = {
          key: initial.key,
          page: initial.page,
          candidates,
          broadenedCandidates,
          cursor,
          seen,
          offline,
          supplementalLoaded,
        };
        return { ok: true, value: initial.page };
      }
      const { spaceId, key } = initial;
      const stale = () => seq !== sequence || spaceId !== authorizedSpace();
      let overlay = initial.overlay;
      let hits = mergeWithBroadened(overlay);
      while (
        source === "library.search" &&
        more &&
        (hits.length < count || candidates.length === 0)
      ) {
        const result = await fetchPage(
          deps,
          { ...input, cursor: cursor ?? undefined },
          session.access_token,
          controller.signal,
        );
        if (stale()) return { ok: false, error: "stale" };
        if (result.ok === false && result.error !== "transport")
          return { ok: false, error: result.error };
        const refreshedOverlay = overlayFor(
          store,
          spaceId,
          session.user.id,
          input,
          epoch,
        );
        if (refreshedOverlay === null) return { ok: false, error: "stale" };
        overlay = refreshedOverlay;
        if (result.ok === false) {
          source = "fts5";
          id = ++pageChainId;
          count = input.limit;
          cursor = null;
          supplementalLoaded = false;
          more = true;
          seen.clear();
          candidates = [];
          broadenedCandidates = [];
          hits = [];
          break;
        }
        cursor = result.value.nextCursor;
        if (cursor !== null) {
          if (seen.has(cursor))
            return { ok: false, error: "malformed_response" };
          seen.add(cursor);
        }
        more = cursor !== null;
        candidates.push(...result.value.hits);
        if (!supplementalLoaded && overlay.broadenedPasses.length > 0) {
          let broadenedComplete = true;
          for (const pass of overlay.broadenedPasses) {
            const broadenedSeen = new Set<string>();
            let broadenedCursor: string | null = null;
            while (true) {
              const broadened = await fetchPage(
                deps,
                {
                  ...input,
                  limit: 50,
                  cursor: broadenedCursor ?? undefined,
                  readingStatuses: pass.broadenStatus
                    ? [...TriageStateSchema.options]
                    : input.readingStatuses,
                  brainStatuses: pass.broadenStatus
                    ? undefined
                    : input.brainStatuses,
                  projectIds: pass.broadenProjects
                    ? undefined
                    : input.projectIds,
                },
                session.access_token,
                controller.signal,
              );
              if (stale()) return { ok: false, error: "stale" };
              if (broadened.ok === false) {
                if (broadened.error !== "transport") {
                  return { ok: false, error: broadened.error };
                }
                broadenedComplete = false;
                break;
              }
              for (const hit of broadened.value.hits) {
                if (pass.admit(hit)) {
                  broadenedCandidates.push({
                    hit,
                    broadenStatus: pass.broadenStatus,
                    broadenProjects: pass.broadenProjects,
                  });
                }
              }
              const nextBroadened = broadened.value.nextCursor;
              if (nextBroadened === null) {
                break;
              }
              if (broadenedSeen.has(nextBroadened)) {
                return { ok: false, error: "malformed_response" };
              }
              broadenedSeen.add(nextBroadened);
              broadenedCursor = nextBroadened;
            }
            if (!broadenedComplete) {
              break;
            }
          }
          const postBroadenOverlay = overlayFor(
            store,
            spaceId,
            session.user.id,
            input,
            epoch,
          );
          if (postBroadenOverlay === null) return { ok: false, error: "stale" };
          overlay = postBroadenOverlay;
          if (!broadenedComplete) {
            source = "fts5";
            id = ++pageChainId;
            count = input.limit;
            cursor = null;
            supplementalLoaded = false;
            more = true;
            seen.clear();
            candidates = [];
            broadenedCandidates = [];
            hits = [];
            break;
          }
          supplementalLoaded = true;
        }
        hits = mergeWithBroadened(overlay);
      }
      if (source === "fts5") {
        const ftsPage = store.readSnapshot(() => {
          if (stale()) return null;
          const ftsOverlay = overlayFor(
            store,
            spaceId,
            session.user.id,
            input,
            epoch,
          );
          if (ftsOverlay === null) return null;
          overlay = ftsOverlay;
          hits = mergeWithBroadened(overlay);
          while (more && (hits.length < count || candidates.length === 0)) {
            const batchLimit = Math.max(input.limit, count - hits.length);
            const local = overlay.broaden
              ? {
                  query: input.query,
                  types: input.types,
                  includeDiscarded: true,
                }
              : input;
            const rows = store.searchLocalLibrary({
              ...local,
              spaceId,
              limit: batchLimit + 1,
              offset: candidates.length,
            });
            candidates.push(...rows.slice(0, batchLimit));
            more = rows.length > batchLimit;
            hits = mergeWithBroadened(overlay);
          }
          return {
            source,
            projects: overlay.projects,
            hasPendingWrites: overlay.hasPendingWrites,
            pageChainId: id,
            hits: hits
              .slice(0, count)
              .map((hit) => presentHit(hit, store, spaceId, epoch)),
            next:
              more || hits.length > count ? { pageChainId: id, count } : null,
          };
        });
        if (ftsPage === null) return { ok: false, error: "stale" };
        chain = {
          key,
          page: ftsPage,
          candidates,
          broadenedCandidates,
          cursor,
          seen,
          offline,
          supplementalLoaded,
        };
        return { ok: true, value: ftsPage };
      }
      const finalOverlay = overlay;
      const page = store.readSnapshot(() => {
        if (stale()) return null;
        return {
          source,
          projects: finalOverlay.projects,
          hasPendingWrites: finalOverlay.hasPendingWrites,
          pageChainId: id,
          hits: hits
            .slice(0, count)
            .map((hit) => presentHit(hit, store, spaceId, epoch)),
          next: more || hits.length > count ? { pageChainId: id, count } : null,
        };
      });
      if (page === null) return { ok: false, error: "stale" };
      chain = {
        key,
        page,
        candidates,
        broadenedCandidates,
        cursor,
        seen,
        offline,
        supplementalLoaded,
      };
      return { ok: true, value: page };
    } catch {
      return { ok: false, error: seq === sequence ? "unavailable" : "stale" };
    }
  }
  return { search, cancel };
}
