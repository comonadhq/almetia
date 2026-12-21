import {
  BrainStateSchema,
  DEFAULT_LIBRARY_READING_STATUSES,
  LibrarySearchEntityKindSchema,
  projectMarkdownToReaderText,
  TriageStateSchema,
} from "@almetia/schemas";
import { z } from "zod";
import type { SqliteDriver, SqliteParam } from "./expo-driver";

const SearchParamsSchema = z.object({
  query: z.string(),
  spaceId: z.string().min(1),
  types: z.array(LibrarySearchEntityKindSchema).readonly().optional(),
  readingStatuses: z.array(TriageStateSchema).readonly().optional(),
  brainStatuses: z.array(BrainStateSchema).readonly().optional(),
  projectIds: z.array(z.string()).readonly().optional(),
  includeDiscarded: z.boolean().default(false),
  limit: z.number().int().nonnegative().default(20),
  offset: z.number().int().nonnegative().default(0),
});
export type LocalLibrarySearchParams = z.input<typeof SearchParamsSchema>;

const HitSchema = z.object({
  kind: LibrarySearchEntityKindSchema,
  id: z.string(),
  documentId: z.string().nullable(),
  title: z.string().nullable(),
  snippet: z.string(),
  score: z.number(),
});
export type LocalLibrarySearchHit = z.infer<typeof HitSchema>;

const DocumentSchema = z.object({
  space_id: z.string(),
  metadata: z.string(),
  markdown_content: z.string().nullable(),
});

export interface SearchIndexChanges {
  readonly documentIds?: readonly string[];
  readonly snapshotDocumentIds?: readonly string[];
  readonly highlightIds?: readonly string[];
  readonly noteIds?: readonly string[];
}

export function refreshSearchIndexInTx(
  driver: SqliteDriver,
  changes?: SearchIndexChanges,
): void {
  const documents = new Set(changes?.documentIds);
  const highlights = new Set(changes?.highlightIds);
  const notes = changes?.noteIds ?? [];
  if (changes === undefined) {
    driver.run("delete from library_search_fts");
    for (const row of driver.all(
      "select id from documents where deleted_at is null",
    )) {
      documents.add(z.string().parse(row.id));
    }
  } else if (documents.size > 0) {
    for (const row of driver.all(
      "select id from highlights where document_id in (select value from json_each(?))",
      [JSON.stringify([...documents])],
    )) {
      highlights.add(z.string().parse(row.id));
    }
  }
  for (const id of changes?.snapshotDocumentIds ?? []) documents.add(id);

  function replace(
    kind: LocalLibrarySearchHit["kind"],
    ids: readonly string[],
  ) {
    if (changes === undefined) return { clause: "", params: [] };
    const params = [JSON.stringify(ids)];
    const clause = "and id in (select value from json_each(?))";
    driver.run(`delete from library_search_fts where kind = ? ${clause}`, [
      kind,
      ...params,
    ]);
    return { clause, params };
  }

  if (documents.size > 0) {
    replace("document", [...documents]);
    for (const id of documents) {
      const [row] = driver.all(
        `select d.space_id, d.title || ' ' || coalesce(d.author,'') || ' ' || coalesce(d.canonical_url,'') as metadata,
           (select s.markdown_content from document_snapshots s
            where s.document_id = d.id and s.space_id = d.space_id and s.deleted_at is null
            order by s.captured_at desc, s.id desc limit 1) as markdown_content
         from documents d where d.id = ? and d.deleted_at is null`,
        [id],
      );
      if (row === undefined) continue;
      const doc = DocumentSchema.parse(row);
      const body =
        doc.markdown_content === null
          ? ""
          : projectMarkdownToReaderText(doc.markdown_content).plainText;
      driver.run(
        `insert into library_search_fts values ('document', ?, ?, ?, ? || ' ' || ?)`,
        [id, doc.space_id, id, doc.metadata, body],
      );
    }
  }
  if (changes === undefined || highlights.size > 0) {
    const { clause, params } = replace("highlight", [...highlights]);
    driver.run(
      `insert into library_search_fts
      select 'highlight', h.id, h.space_id, h.document_id,
        coalesce(attributed_to,'') || ' ' || coalesce(attributed_work,'') || ' ' ||
        coalesce(attributed_url,'') || ' ' || coalesce(attributed_locator,'') || ' ' ||
        h.text || ' ' || coalesce(h.note,'')
      from indexed_highlights h where h.deleted_at is null ${clause}
        and (h.document_id is null or exists (
          select 1 from documents d where d.id=h.document_id and d.space_id=h.space_id and d.deleted_at is null
        ))`,
      params,
    );
  }
  if (changes === undefined || notes.length > 0) {
    const { clause, params } = replace("note", notes);
    driver.run(
      `insert into library_search_fts
       select 'note', id, space_id, null, title || ' ' || body_markdown from notes
       where deleted_at is null ${clause}`,
      params,
    );
  }
}

const tokenPattern = /([\p{L}\p{N}\p{M}%_]+)/gu;

function normalizeToken(token: string): string {
  return token.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase();
}

function safeSnippet(text: string, matches: ReadonlySet<string>): string {
  const parts = text.split(tokenPattern);
  return parts
    .map((part, index) => {
      if (index % 2 === 1 && matches.has(normalizeToken(part)))
        return `<mark>${part}</mark>`;
      return part
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
    })
    .join("");
}

export function buildSafeLocalSearchSnippet(
  text: string,
  query: string,
): string {
  const built = buildLocalFtsMatchQuery(query);
  const matches = new Set(built?.terms.map(normalizeToken) ?? []);
  for (const match of text.matchAll(tokenPattern)) {
    if (matches.has(normalizeToken(match[0]))) {
      const start = Math.max(0, match.index - 80);
      return safeSnippet(text.slice(start, start + 240), matches);
    }
  }
  return safeSnippet(text.slice(0, 240), matches);
}

function buildLocalFtsMatchQuery(query: string): {
  readonly terms: readonly string[];
  readonly match: string;
} | null {
  const terms =
    query.match(tokenPattern)?.filter((term) => /[\p{L}\p{N}]/u.test(term)) ??
    [];
  if (terms.length === 0) return null;
  return {
    terms,
    match: terms.map((term) => `"${term}"`).join(" AND "),
  };
}

export function matchLocalSearchTexts(
  driver: SqliteDriver,
  query: string,
  candidates: readonly string[],
): ReadonlySet<number> {
  if (candidates.length === 0) return new Set();
  const built = buildLocalFtsMatchQuery(query);
  if (built === null) return new Set();
  driver.exec(
    `create virtual table if not exists temp.library_search_probe_fts using fts5(
      search_text, tokenize = "unicode61 tokenchars '%_'"
    )`,
  );
  driver.exec("SAVEPOINT library_search_probe");
  try {
    driver.run("delete from temp.library_search_probe_fts");
    for (let index = 0; index < candidates.length; index += 1) {
      driver.run(
        "insert into temp.library_search_probe_fts(rowid, search_text) values (?, ?)",
        [index + 1, candidates[index] ?? ""],
      );
    }
    const matched = new Set<number>();
    for (const row of driver.all(
      "select rowid from temp.library_search_probe_fts where library_search_probe_fts match ?",
      [built.match],
    )) {
      matched.add(z.number().int().parse(row.rowid) - 1);
    }
    driver.run("delete from temp.library_search_probe_fts");
    driver.exec("RELEASE SAVEPOINT library_search_probe");
    return matched;
  } catch (error) {
    try {
      driver.exec("ROLLBACK TO SAVEPOINT library_search_probe");
      driver.exec("RELEASE SAVEPOINT library_search_probe");
    } catch {}
    throw error;
  }
}

export function searchLocalLibrary(
  driver: SqliteDriver,
  input: LocalLibrarySearchParams,
): readonly LocalLibrarySearchHit[] {
  const filters = SearchParamsSchema.parse(input);
  const built = buildLocalFtsMatchQuery(filters.query);
  if (built === null) return [];
  const { terms, match } = built;
  const documentId =
    "case when f.kind='highlight' then h.document_id else f.document_id end";
  const predicates = ["library_search_fts match ?", "f.space_id = ?"];
  const params: SqliteParam[] = [match, filters.spaceId];
  if (filters.types !== undefined) {
    predicates.push("f.kind in (select value from json_each(?))");
    params.push(JSON.stringify(filters.types));
  }
  const statuses =
    filters.readingStatuses ??
    (filters.includeDiscarded ? undefined : DEFAULT_LIBRARY_READING_STATUSES);
  if (statuses !== undefined) {
    predicates.push(
      `(${documentId} is null or d.reading_status in (select value from json_each(?)))`,
    );
    params.push(JSON.stringify(statuses));
  }
  if (filters.brainStatuses !== undefined) {
    predicates.push(
      "coalesce(d.brain_status, 'evergreen') in (select value from json_each(?))",
    );
    params.push(JSON.stringify(filters.brainStatuses));
  }
  if (filters.projectIds !== undefined) {
    predicates.push(`exists (select 1 from retained_project_items i
      join projects p on p.id=i.project_id and p.space_id=i.space_id and p.deleted_at is null
      where i.space_id=f.space_id and i.deleted_at is null and i.project_id in (select value from json_each(?))
        and (i.document_id=${documentId} or (f.kind='highlight' and i.highlight_id=f.id)
          or (f.kind='note' and i.note_id=f.id)))`);
    params.push(JSON.stringify(filters.projectIds));
  }
  predicates.push(
    `(${documentId} is null or d.id is not null)`,
    "(f.kind <> 'highlight' or (h.id is not null and not exists (select 1 from queued_highlight_deletes q where q.space_id=f.space_id and q.id=f.id)))",
    "(f.kind <> 'note' or n.id is not null)",
  );
  const matches = new Set(terms.map(normalizeToken));
  return driver
    .all(
      `select f.rowid as searchRow, f.kind, f.id, ${documentId} as documentId, coalesce(d.title,n.title,h.attributed_work) as title,
       substr(f.search_text, max(1, instr(lower(f.search_text), lower(?)) - 80), 240) as snippet, -f.rank as score
     from library_search_fts f
     left join retained_highlights h on f.kind='highlight' and h.id=f.id and h.space_id=f.space_id and h.deleted_at is null
     left join retained_documents d on d.id=${documentId} and d.space_id=f.space_id and d.deleted_at is null
     left join retained_notes n on f.kind='note' and n.id=f.id and n.space_id=f.space_id and n.deleted_at is null
     where ${predicates.join(" and ")}
     order by f.rank, f.kind, f.id limit ? offset ?`,
      [terms[0] ?? "", ...params, filters.limit, filters.offset],
    )
    .map((row) => {
      const hit = HitSchema.parse(row);
      const snippet = safeSnippet(hit.snippet, matches);
      if (snippet.includes("<mark>")) return { ...hit, snippet };
      const [source] = driver.all(
        "select search_text from library_search_fts where rowid = ? and space_id = ? and kind = ? and id = ?",
        [z.number().parse(row.searchRow), filters.spaceId, hit.kind, hit.id],
      );
      if (source === undefined) return { ...hit, snippet };
      const text = z.string().parse(source.search_text);
      for (const match of text.matchAll(tokenPattern)) {
        if (matches.has(normalizeToken(match[0]))) {
          const start = Math.max(0, match.index - 80);
          return {
            ...hit,
            snippet: safeSnippet(text.slice(start, start + 240), matches),
          };
        }
      }
      return { ...hit, snippet };
    });
}
