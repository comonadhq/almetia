import { z } from "zod";

export type NoteMarkdown = string;

export const KnowledgeEntityTypeSchema = z.enum([
  "document",
  "highlight",
  "note",
]);
export type KnowledgeEntityType = z.infer<typeof KnowledgeEntityTypeSchema>;

export const USER_KNOWLEDGE_RELATIONS = [
  "backlink",
  "supports",
  "contradicts",
] as const;

export const UserKnowledgeRelationSchema = z.enum(USER_KNOWLEDGE_RELATIONS);
export type UserKnowledgeRelation = z.infer<typeof UserKnowledgeRelationSchema>;

export const NoteSlugSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export type NoteSlug = z.infer<typeof NoteSlugSchema>;

export const NoteLinkInputSchema = z.strictObject({
  toType: KnowledgeEntityTypeSchema,
  toId: z.uuid(),
  relation: UserKnowledgeRelationSchema.default("backlink"),
});
export type NoteLinkInput = z.infer<typeof NoteLinkInputSchema>;

export interface TypedNoteReference {
  readonly label: string;
  readonly toType: KnowledgeEntityType;
  readonly toId: string;
  readonly relation: UserKnowledgeRelation;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly raw: string;
}

export interface ReconciledNoteLinks {
  readonly inserted: number;
  readonly reactivated: number;
  readonly deleted: number;
  readonly retained: number;
  readonly links: readonly {
    readonly id: string;
    readonly toType: KnowledgeEntityType;
    readonly toId: string;
    readonly relation: UserKnowledgeRelation;
  }[];
}

export interface SerializeNoteReferenceInput {
  readonly label: string;
  readonly toType: KnowledgeEntityType;
  readonly toId: string;
  readonly relation?: UserKnowledgeRelation | undefined;
}

export const NOTE_TITLE_MAX_LENGTH = 300;
export const NOTE_BODY_MAX_LENGTH = 200_000;

export const NoteCreateInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(NOTE_TITLE_MAX_LENGTH),
  slug: NoteSlugSchema.optional(),
  bodyMarkdown: z.string().max(NOTE_BODY_MAX_LENGTH).default(""),
  links: z.array(NoteLinkInputSchema).max(50).optional(),
  projectId: z.uuid().optional(),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
});
export type NoteCreateInput = z.infer<typeof NoteCreateInputSchema>;

export const NoteGetInputSchema = z.strictObject({
  id: z.uuid(),
});
export type NoteGetInput = z.infer<typeof NoteGetInputSchema>;

export const NoteUpdateInputSchema = z
  .strictObject({
    id: z.uuid(),
    title: z.string().trim().min(1).max(NOTE_TITLE_MAX_LENGTH).optional(),
    slug: NoteSlugSchema.optional(),
    bodyMarkdown: z.string().max(NOTE_BODY_MAX_LENGTH).optional(),
    links: z.array(NoteLinkInputSchema).max(50).optional(),
  })
  .refine(
    (input) =>
      input.title !== undefined ||
      input.slug !== undefined ||
      input.bodyMarkdown !== undefined ||
      input.links !== undefined,
    { message: "Provide at least one field to update" },
  );
export type NoteUpdateInput = z.infer<typeof NoteUpdateInputSchema>;

export const NoteDeleteInputSchema = z.strictObject({
  id: z.uuid(),
});
export type NoteDeleteInput = z.infer<typeof NoteDeleteInputSchema>;

export const NoteListInputSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .max(200)
    .refine((value) => !value.includes("\0"), {
      message: "Query must not contain NUL bytes",
    })
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type NoteListInput = z.infer<typeof NoteListInputSchema>;

export const NoteBacklinksInputSchema = z.strictObject({
  targetType: KnowledgeEntityTypeSchema,
  targetId: z.uuid(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type NoteBacklinksInput = z.infer<typeof NoteBacklinksInputSchema>;

export const NoteBacklinkDtoSchema = z.strictObject({
  linkId: z.uuid(),
  fromNoteId: z.uuid(),
  fromNoteTitle: z.string(),
  fromNoteSlug: z.string(),
  relation: z.enum(["backlink", "supports", "contradicts", "related_ai"]),
  excerpt: z.string(),
  updatedAt: z.iso.datetime(),
});
export type NoteBacklinkDto = z.infer<typeof NoteBacklinkDtoSchema>;

export const NoteOutgoingLinkDtoSchema = z.strictObject({
  id: z.uuid(),
  toType: KnowledgeEntityTypeSchema,
  toId: z.uuid(),
  toTitle: z.string(),
  relation: z.enum(["backlink", "supports", "contradicts", "related_ai"]),
  createdAt: z.iso.datetime(),
});
export type NoteOutgoingLinkDto = z.infer<typeof NoteOutgoingLinkDtoSchema>;

const UuidSchema = z.uuid();

const ALMETIA_URI_RE =
  /^almetia:\/\/(document|highlight|note)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:\?rel=(backlink|supports|contradicts))?$/;

function isEscapedAt(source: string, index: number): boolean {
  let slashCount = 0;
  let cursor = index - 1;
  while (cursor >= 0 && source.charCodeAt(cursor) === 92) {
    slashCount += 1;
    cursor -= 1;
  }
  return slashCount % 2 === 1;
}

function escapeNoteLinkLabel(label: string): string {
  return label
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function unescapeNoteLinkLabel(rawLabel: string): string {
  let out = "";
  for (let i = 0; i < rawLabel.length; i += 1) {
    const ch = rawLabel[i];
    const next = rawLabel[i + 1];
    if (ch === "\\" && (next === "\\" || next === "[" || next === "]")) {
      out += next;
      i += 1;
      continue;
    }
    if (ch !== undefined) {
      out += ch;
    }
  }
  return out;
}

function matchFenceStart(
  line: string,
): { readonly char: "`" | "~"; readonly length: number } | null {
  const stripped = line.replace(/^(?: {0,3}> ?)* {0,3}/, "");
  const first = stripped[0];
  if (first !== "`" && first !== "~") {
    return null;
  }
  let count = 0;
  while (count < stripped.length && stripped[count] === first) {
    count += 1;
  }
  if (count < 3) {
    return null;
  }
  const rest = stripped.slice(count);
  if (first === "`" && rest.includes("`")) {
    return null;
  }
  return { char: first, length: count };
}

function isFenceEnd(
  line: string,
  fence: { readonly char: "`" | "~"; readonly length: number },
): boolean {
  const stripped = line.replace(/^(?: {0,3}> ?)* {0,3}/, "");
  let count = 0;
  while (count < stripped.length && stripped[count] === fence.char) {
    count += 1;
  }
  if (count < fence.length) {
    return false;
  }
  return /^[ \t]*$/.test(stripped.slice(count));
}

function findFencedCodeRanges(
  markdown: NoteMarkdown,
): readonly { readonly start: number; readonly end: number }[] {
  const ranges: { readonly start: number; readonly end: number }[] = [];
  let activeFence: {
    readonly char: "`" | "~";
    readonly length: number;
    readonly start: number;
  } | null = null;

  let lineStart = 0;
  while (lineStart <= markdown.length) {
    const newlineIdx = markdown.indexOf("\n", lineStart);
    const lineEnd = newlineIdx === -1 ? markdown.length : newlineIdx;
    const rawLine = markdown.slice(lineStart, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const nextStart = newlineIdx === -1 ? markdown.length + 1 : newlineIdx + 1;

    if (activeFence === null) {
      const opened = matchFenceStart(line);
      if (opened !== null) {
        activeFence = { ...opened, start: lineStart };
      }
    } else if (isFenceEnd(line, activeFence)) {
      ranges.push({
        start: activeFence.start,
        end: newlineIdx === -1 ? markdown.length : newlineIdx + 1,
      });
      activeFence = null;
    }

    if (newlineIdx === -1) {
      break;
    }
    lineStart = nextStart;
  }

  if (activeFence !== null) {
    ranges.push({ start: activeFence.start, end: markdown.length });
  }

  return ranges;
}

function findClosingBacktickRun(
  source: string,
  searchFrom: number,
  runLength: number,
  limit: number,
): number {
  let cursor = searchFrom;
  while (cursor < limit) {
    if (source[cursor] === "`") {
      let count = 0;
      while (cursor + count < limit && source[cursor + count] === "`") {
        count += 1;
      }
      if (count === runLength) {
        return cursor + count;
      }
      cursor += count;
      continue;
    }
    cursor += 1;
  }
  return -1;
}

function parseLinkAt(
  source: string,
  openBracket: number,
  limit: number,
): TypedNoteReference | null {
  if (isEscapedAt(source, openBracket)) {
    return null;
  }
  if (
    openBracket > 0 &&
    source[openBracket - 1] === "!" &&
    !isEscapedAt(source, openBracket - 1)
  ) {
    return null;
  }

  let cursor = openBracket + 1;
  let closeBracket = -1;
  while (cursor < limit) {
    const ch = source[cursor];
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      return null;
    }
    if (ch === "[") {
      return null;
    }
    if (ch === "]") {
      closeBracket = cursor;
      break;
    }
    cursor += 1;
  }

  if (closeBracket === -1 || source[closeBracket + 1] !== "(") {
    return null;
  }

  const uriStart = closeBracket + 2;
  const closeParen = source.indexOf(")", uriStart);
  if (closeParen === -1 || closeParen >= limit) {
    return null;
  }

  const rawUri = source.slice(uriStart, closeParen);
  const match = ALMETIA_URI_RE.exec(rawUri);
  if (match === null) {
    return null;
  }

  const parsedType = KnowledgeEntityTypeSchema.safeParse(match[1]);
  const parsedId = UuidSchema.safeParse(match[2]);
  const parsedRel = UserKnowledgeRelationSchema.safeParse(
    match[3] ?? "backlink",
  );
  if (!parsedType.success || !parsedId.success || !parsedRel.success) {
    return null;
  }

  const rawLabel = source.slice(openBracket + 1, closeBracket);
  return {
    label: unescapeNoteLinkLabel(rawLabel),
    toType: parsedType.data,
    toId: parsedId.data.toLowerCase(),
    relation: parsedRel.data,
    startOffset: openBracket,
    endOffset: closeParen + 1,
    raw: source.slice(openBracket, closeParen + 1),
  };
}

/** Parses canonical `[Label](almetia://<type>/<uuid>)` links outside fenced and inline code. */
export function parseNoteReferences(
  markdown: NoteMarkdown,
): readonly TypedNoteReference[] {
  const fencedRanges = findFencedCodeRanges(markdown);
  const references: TypedNoteReference[] = [];

  let fenceIndex = 0;
  let cursor = 0;

  while (cursor < markdown.length) {
    const activeFence = fencedRanges[fenceIndex];
    if (activeFence !== undefined && cursor >= activeFence.start) {
      cursor = activeFence.end;
      fenceIndex += 1;
      continue;
    }

    const segmentLimit =
      activeFence !== undefined ? activeFence.start : markdown.length;

    const ch = markdown[cursor];
    if (ch === "`" && !isEscapedAt(markdown, cursor)) {
      let runLength = 0;
      while (
        cursor + runLength < segmentLimit &&
        markdown[cursor + runLength] === "`"
      ) {
        runLength += 1;
      }
      const closingEnd = findClosingBacktickRun(
        markdown,
        cursor + runLength,
        runLength,
        segmentLimit,
      );
      if (closingEnd !== -1) {
        cursor = closingEnd;
        continue;
      }
      cursor += runLength;
      continue;
    }

    if (ch === "[") {
      const parsed = parseLinkAt(markdown, cursor, segmentLimit);
      if (parsed !== null) {
        references.push(parsed);
        cursor = parsed.endOffset;
        continue;
      }
    }

    cursor += 1;
  }

  return references;
}

/** Formats one typed reference as a canonical Markdown link `[Label](almetia://<type>/<uuid>)`. */
export function serializeNoteReference(
  input: SerializeNoteReferenceInput,
): string {
  const safeLabel = escapeNoteLinkLabel(input.label);
  const normalizedId = input.toId.toLowerCase();
  const relation = input.relation ?? "backlink";
  const query = relation === "backlink" ? "" : `?rel=${relation}`;
  return `[${safeLabel}](almetia://${input.toType}/${normalizedId}${query})`;
}

/** Merges Markdown references with explicit link records and collapses duplicate edges. */
export function collectUniqueNoteLinks(
  markdown: NoteMarkdown,
  explicitLinks?: readonly NoteLinkInput[],
): readonly NoteLinkInput[] {
  const seen = new Set<string>();
  const unique: NoteLinkInput[] = [];

  const add = (link: {
    readonly toType: KnowledgeEntityType;
    readonly toId: string;
    readonly relation: UserKnowledgeRelation;
  }) => {
    const normalizedId = link.toId.toLowerCase();
    const key = `${link.toType}:${normalizedId}:${link.relation}`;
    if (seen.has(key)) return;
    seen.add(key);
    unique.push({
      toType: link.toType,
      toId: normalizedId,
      relation: link.relation,
    });
  };

  for (const ref of parseNoteReferences(markdown)) {
    add({ toType: ref.toType, toId: ref.toId, relation: ref.relation });
  }

  for (const link of explicitLinks ?? []) {
    add({
      toType: link.toType,
      toId: link.toId,
      relation: link.relation,
    });
  }

  return unique;
}

export const NOTE_SLUG_MAX_LENGTH = 108;

/** Converts a Note title into a URL-safe lowercase slug matching `NoteSlugSchema`. */
export function slugifyNoteTitle(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, NOTE_SLUG_MAX_LENGTH)
    .replace(/-+$/g, "");
  return ascii.length > 0 ? ascii : "note";
}

/** Allocates the first unused slug matching `NoteSlugSchema` by appending a numeric suffix when needed. */
export function allocateAvailableNoteSlug(
  baseSlug: string,
  occupiedSlugs: ReadonlySet<string>,
): string {
  if (!occupiedSlugs.has(baseSlug)) {
    return baseSlug;
  }
  const limit = occupiedSlugs.size + 2;
  for (let suffix = 2; suffix <= limit + 2; suffix += 1) {
    const suffixText = `-${String(suffix)}`;
    const maxPrefixLen = Math.max(1, NOTE_SLUG_MAX_LENGTH - suffixText.length);
    const trimmedPrefix = baseSlug.slice(0, maxPrefixLen).replace(/-+$/g, "");
    const prefix = trimmedPrefix.length > 0 ? trimmedPrefix : "note";
    const candidate = `${prefix}${suffixText}`;
    if (!occupiedSlugs.has(candidate)) {
      return candidate;
    }
  }
  return `${baseSlug.slice(0, NOTE_SLUG_MAX_LENGTH - 9).replace(/-+$/g, "") || "note"}-${Date.now().toString(36).slice(-7)}`;
}

/** Extracts a short readable snippet around a citation to `targetId` in a Note body. */
export function extractBacklinkExcerpt(
  markdown: NoteMarkdown,
  targetType: KnowledgeEntityType,
  targetId: string,
  maxLength: number = 180,
): string {
  const normalizedId = targetId.toLowerCase();
  const refs = parseNoteReferences(markdown);
  const hit = refs.find(
    (ref) => ref.toType === targetType && ref.toId === normalizedId,
  );
  const raw =
    hit !== undefined
      ? markdown.slice(
          Math.max(0, hit.startOffset - 60),
          Math.min(markdown.length, hit.endOffset + 80),
        )
      : markdown.slice(0, maxLength);
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) {
    return compact;
  }
  return `${compact.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}
