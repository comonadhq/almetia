import { parseMediaRef } from "@almetia/schemas";
import type { Nodes, PhrasingContent, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { z } from "zod";
import type {
  MobileColorScheme,
  MobileThemeTokens,
} from "@/theme/geist-tokens.generated";

export type MobileMarkdownClozeMode = "masked" | "revealed";
export type MobileAlmetiaEntityType = "document" | "highlight" | "note";
export type MobileAlmetiaRelation = "backlink" | "supports" | "contradicts";

export interface MobileAlmetiaLink {
  readonly entityType: MobileAlmetiaEntityType;
  readonly entityId: string;
  readonly relation: MobileAlmetiaRelation;
  readonly href: string;
}

export type LossyMarkdownKind =
  | "crlf"
  | "tilde_fence"
  | "image"
  | "html"
  | "math"
  | "footnote"
  | "reference_link"
  | "task_list";

export interface ClozeSegment {
  readonly kind: "text" | "cloze";
  readonly value: string;
  readonly hint?: string | undefined;
}

const ALMETIA_URI_RE =
  /^almetia:\/\/(document|highlight|note)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})(?:\?rel=(backlink|supports|contradicts))?$/;
const FRAGMENT_RE = /^#[A-Za-z0-9._-]+$/;

export function parseAlmetiaMarkdownUri(
  rawUrl: string,
): MobileAlmetiaLink | null {
  const trimmed = rawUrl.trim();
  const match = ALMETIA_URI_RE.exec(trimmed);
  if (match === null) {
    return null;
  }
  const entityType = match[1];
  const rawId = match[2];
  const rawRel = match[3];
  if (
    (entityType !== "document" &&
      entityType !== "highlight" &&
      entityType !== "note") ||
    rawId === undefined
  ) {
    return null;
  }
  const entityId = rawId.toLowerCase();
  const relation: MobileAlmetiaRelation =
    rawRel === "supports" || rawRel === "contradicts" ? rawRel : "backlink";
  const href =
    relation === "backlink"
      ? `almetia://${entityType}/${entityId}`
      : `almetia://${entityType}/${entityId}?rel=${relation}`;
  return { entityType, entityId, relation, href };
}

export function transformMarkdownUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return "";
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return "";
    }
  }
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.startsWith("\\\\")
  ) {
    return "";
  }
  if (FRAGMENT_RE.test(trimmed)) {
    return trimmed;
  }
  const almetiaLink = parseAlmetiaMarkdownUri(trimmed);
  if (almetiaLink !== null) {
    return almetiaLink.href;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.hostname.length > 0 ? parsed.toString() : "";
    }
    if (parsed.protocol === "mailto:") {
      return parsed.pathname.trim().length > 0 ? parsed.toString() : "";
    }
  } catch {
    return "";
  }
  return "";
}

export function isAllowedMarkdownUrl(rawUrl: string): boolean {
  return transformMarkdownUrl(rawUrl).length > 0;
}

export function parseMobileMediaUri(rawUrl: string): string | null {
  return parseMediaRef(rawUrl);
}

const LOSSY_MARKDOWN_PRIORITY: readonly LossyMarkdownKind[] = [
  "tilde_fence",
  "task_list",
  "image",
  "html",
  "math",
  "footnote",
  "reference_link",
];

function collectNonCodeSlices(
  source: string,
  codeRanges: readonly MarkdownCodeRange[],
): readonly string[] {
  if (codeRanges.length === 0) {
    return [source];
  }
  const slices: string[] = [];
  let cursor = 0;
  for (const range of codeRanges) {
    if (range.start > cursor) {
      slices.push(source.slice(cursor, range.start));
    }
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < source.length) {
    slices.push(source.slice(cursor));
  }
  return slices;
}

export function detectLossyMarkdown(
  markdown: string,
): LossyMarkdownKind | null {
  if (markdown.includes("\r")) {
    return "crlf";
  }
  const root = parseMobileMarkdownAst(markdown);
  const found = new Set<LossyMarkdownKind>();

  const visit = (node: Nodes): void => {
    if (node.type === "code") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (
        start !== undefined &&
        end !== undefined &&
        /^~{3,}/.test(markdown.slice(start, end))
      ) {
        found.add("tilde_fence");
      }
      return;
    }
    if (node.type === "inlineCode") {
      return;
    }
    if (node.type === "listItem" && typeof node.checked === "boolean") {
      found.add("task_list");
    } else if (node.type === "image" || node.type === "imageReference") {
      found.add("image");
    } else if (node.type === "html") {
      found.add("html");
    } else if (
      node.type === "footnoteReference" ||
      node.type === "footnoteDefinition"
    ) {
      found.add("footnote");
    } else if (node.type === "linkReference" || node.type === "definition") {
      found.add("reference_link");
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };
  visit(root);

  const codeRanges = collectMarkdownCodeRanges(root);
  for (const slice of collectNonCodeSlices(markdown, codeRanges)) {
    for (const line of slice.split("\n")) {
      if (
        /\$\$/.test(line) ||
        /(?:^|[^\\$])\$(?!\d+(?:[.,]\d+)?(?:\b|\s|$))[^$\s][^$]*\$(?!\d)/.test(
          line,
        )
      ) {
        found.add("math");
      }
      if (/\[\^[^\]]+\]/.test(line)) {
        found.add("footnote");
      }
      if (/!\[[^\]]*\]\[[^\]]*\]/.test(line)) {
        found.add("image");
      }
      if (/\[[^\]]+\]\[[^\]]*\]/.test(line)) {
        found.add("reference_link");
      }
    }
  }

  for (const kind of LOSSY_MARKDOWN_PRIORITY) {
    if (found.has(kind)) {
      return kind;
    }
  }
  return null;
}

export function formatLossyMarkdownNotice(kind: LossyMarkdownKind): string {
  switch (kind) {
    case "crlf":
      return "Opened in Raw mode to preserve CRLF line endings.";
    case "tilde_fence":
      return "Opened in Raw mode to preserve tilde code fences.";
    case "image":
      return "Opened in Raw mode to preserve embedded images.";
    case "html":
      return "Opened in Raw mode to preserve inline HTML.";
    case "math":
      return "Opened in Raw mode to preserve math notation.";
    case "footnote":
      return "Opened in Raw mode to preserve footnotes.";
    case "reference_link":
      return "Opened in Raw mode to preserve reference-style links.";
    case "task_list":
      return "Opened in Raw mode to preserve task list checkboxes.";
    default: {
      const unhandled: never = kind;
      return unhandled;
    }
  }
}

export function formatLossySwitchWarning(kind: LossyMarkdownKind): string {
  return `${formatLossyMarkdownNotice(kind)} Switching to Rich mode may normalize that syntax.`;
}

export function splitClozeSegments(text: string): readonly ClozeSegment[] {
  const segments: ClozeSegment[] = [];
  const openRe = /\{\{c\d+::/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(text)) !== null) {
    const start = match.index;
    const bodyStart = start + match[0].length;
    const closeIdx = text.indexOf("}}", bodyStart);
    if (closeIdx === -1) {
      break;
    }
    if (start > cursor) {
      segments.push({ kind: "text", value: text.slice(cursor, start) });
    }
    const inner = text.slice(bodyStart, closeIdx);
    const hintSep = inner.indexOf("::");
    if (hintSep !== -1) {
      segments.push({
        kind: "cloze",
        value: inner.slice(0, hintSep),
        hint: inner.slice(hintSep + 2),
      });
    } else {
      segments.push({ kind: "cloze", value: inner });
    }
    cursor = closeIdx + 2;
    openRe.lastIndex = cursor;
  }
  if (cursor < text.length) {
    segments.push({ kind: "text", value: text.slice(cursor) });
  }
  return segments;
}

export interface ClozePlaceholder {
  readonly token: string;
  readonly answerMarkdown: string;
  readonly hint?: string | undefined;
}

export interface PreparedClozeMarkdown {
  readonly markdown: string;
  readonly tokens: ReadonlyMap<string, ClozePlaceholder>;
}

export type ClozePlaceholderPart =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "cloze"; readonly placeholder: ClozePlaceholder };

const ASCII_PUNCTUATION_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

interface MarkdownCodeRange {
  readonly kind: "code" | "inlineCode";
  readonly start: number;
  readonly end: number;
}

function collectMarkdownCodeRanges(root: Root): readonly MarkdownCodeRange[] {
  const ranges: MarkdownCodeRange[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined && end > start) {
        ranges.push({ kind: node.type, start, end });
      }
      return;
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };
  visit(root);
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

function findEnclosingCodeRange(
  ranges: readonly MarkdownCodeRange[],
  offset: number,
): MarkdownCodeRange | null {
  for (const range of ranges) {
    if (offset < range.start) {
      return null;
    }
    if (offset < range.end) {
      return range;
    }
  }
  return null;
}

function findClozeCloseOffset(
  source: string,
  bodyStart: number,
  codeRanges: readonly MarkdownCodeRange[],
): number {
  let pos = bodyStart;
  while (pos < source.length) {
    const codeRange = findEnclosingCodeRange(codeRanges, pos);
    if (codeRange !== null) {
      if (codeRange.kind === "code") {
        return -1;
      }
      pos = codeRange.end;
      continue;
    }
    if (source[pos] === "}" && source[pos + 1] === "}") {
      return pos;
    }
    pos += 1;
  }
  return -1;
}

export function extractClozePlaceholders(
  source: string,
): PreparedClozeMarkdown {
  if (!source.includes("{{c")) {
    return { markdown: source, tokens: new Map() };
  }
  let prefix = "ALMETIACLOZETOKEN";
  while (source.includes(prefix)) {
    prefix += "X";
  }
  const codeRanges = collectMarkdownCodeRanges(parseMobileMarkdownAst(source));
  const tokens = new Map<string, ClozePlaceholder>();
  let out = "";
  let i = 0;
  let nextIdx = 0;

  while (i < source.length) {
    const codeRange = findEnclosingCodeRange(codeRanges, i);
    if (codeRange !== null) {
      out += source.slice(i, codeRange.end);
      i = codeRange.end;
      continue;
    }

    if (
      source[i] === "\\" &&
      i + 1 < source.length &&
      ASCII_PUNCTUATION_RE.test(source[i + 1] ?? "")
    ) {
      out += source.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (source[i] === "{" && source[i + 1] === "{") {
      const openMatch = /^\{\{c\d+::/.exec(source.slice(i));
      if (openMatch !== null) {
        const bodyStart = i + openMatch[0].length;
        const closeIdx = findClozeCloseOffset(source, bodyStart, codeRanges);
        if (closeIdx !== -1) {
          const inner = source.slice(bodyStart, closeIdx);
          const hintSep = inner.indexOf("::");
          const token = `${prefix}${nextIdx}END`;
          nextIdx += 1;
          const placeholder: ClozePlaceholder =
            hintSep !== -1
              ? {
                  token,
                  answerMarkdown: inner.slice(0, hintSep),
                  hint: inner.slice(hintSep + 2),
                }
              : {
                  token,
                  answerMarkdown: inner,
                };
          tokens.set(token, placeholder);
          out += token;
          i = closeIdx + 2;
          continue;
        }
      }
    }

    out += source[i];
    i += 1;
  }

  return { markdown: out, tokens };
}

export function splitClozePlaceholderText(
  text: string,
  tokens: ReadonlyMap<string, ClozePlaceholder>,
): readonly ClozePlaceholderPart[] {
  if (tokens.size === 0 || text.length === 0) {
    return text.length === 0 ? [] : [{ kind: "text", value: text }];
  }
  const pattern = new RegExp(Array.from(tokens.keys()).join("|"), "g");
  const parts: ClozePlaceholderPart[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index;
    const key = match[0];
    const placeholder = tokens.get(key);
    if (placeholder === undefined) {
      continue;
    }
    if (start > cursor) {
      parts.push({ kind: "text", value: text.slice(cursor, start) });
    }
    parts.push({ kind: "cloze", placeholder });
    cursor = start + key.length;
  }
  if (cursor < text.length) {
    parts.push({ kind: "text", value: text.slice(cursor) });
  }
  return parts;
}

export function formatClozePlaceholdersAsText(
  text: string,
  tokens: ReadonlyMap<string, ClozePlaceholder> | undefined,
  clozeMode: MobileMarkdownClozeMode | undefined,
): string {
  if (clozeMode === undefined || tokens === undefined || tokens.size === 0) {
    return text;
  }
  return splitClozePlaceholderText(text, tokens)
    .map((part) => {
      if (part.kind === "text") {
        return part.value;
      }
      if (clozeMode === "masked") {
        const hint = part.placeholder.hint?.trim();
        return hint !== undefined && hint.length > 0 ? `[${hint}]` : "[...]";
      }
      return part.placeholder.answerMarkdown;
    })
    .join("");
}

export function parseMobileMarkdownAst(source: string): Root {
  return fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

export function collectMarkdownDefinitions(
  root: Root,
): ReadonlyMap<string, string> {
  const definitions = new Map<string, string>();
  const visit = (nodes: readonly RootContent[]): void => {
    for (const node of nodes) {
      if (node.type === "definition") {
        const key = node.identifier.toLowerCase();
        if (!definitions.has(key)) {
          definitions.set(key, node.url);
        }
      } else if (node.type === "blockquote") {
        visit(node.children);
      } else if (node.type === "list") {
        for (const item of node.children) {
          visit(item.children);
        }
      } else if (node.type === "footnoteDefinition") {
        visit(node.children);
      }
    }
  };
  visit(root.children);
  return definitions;
}

export function parseInlineMarkdownPhrasing(
  source: string,
): readonly PhrasingContent[] {
  const root = parseMobileMarkdownAst(source);
  const inline: PhrasingContent[] = [];
  for (const child of root.children) {
    if (child.type === "paragraph") {
      if (inline.length > 0) {
        inline.push({ type: "text", value: " " });
      }
      inline.push(...child.children);
    } else if ("value" in child && typeof child.value === "string") {
      inline.push({ type: "text", value: child.value });
    }
  }
  return inline.length > 0 ? inline : [{ type: "text", value: source }];
}

export const EditorActiveMarksSchema = z.strictObject({
  bold: z.boolean(),
  italic: z.boolean(),
  strike: z.boolean(),
  code: z.boolean(),
  heading2: z.boolean(),
  heading3: z.boolean(),
  bulletList: z.boolean(),
  orderedList: z.boolean(),
  blockquote: z.boolean(),
  codeBlock: z.boolean(),
  link: z.boolean(),
  inCodeOrLink: z.boolean(),
});
export type EditorActiveMarks = z.infer<typeof EditorActiveMarksSchema>;

export const EMPTY_EDITOR_ACTIVE_MARKS: EditorActiveMarks = {
  bold: false,
  italic: false,
  strike: false,
  code: false,
  heading2: false,
  heading3: false,
  bulletList: false,
  orderedList: false,
  blockquote: false,
  codeBlock: false,
  link: false,
  inCodeOrLink: false,
};

export const WebViewToNativeMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready") }),
  z.strictObject({
    type: z.literal("change"),
    markdown: z.string(),
    seq: z.number().int().nonnegative(),
  }),
  z.strictObject({
    type: z.literal("selection"),
    marks: EditorActiveMarksSchema,
  }),
  z.strictObject({
    type: z.literal("height"),
    height: z.number().finite().positive().max(20_000),
  }),
  z.strictObject({
    type: z.literal("linkTap"),
    href: z.string(),
  }),
]);
export type WebViewToNativeMessage = z.infer<
  typeof WebViewToNativeMessageSchema
>;

export type EditorCommandName =
  | "bold"
  | "italic"
  | "strike"
  | "code"
  | "heading2"
  | "heading3"
  | "bulletList"
  | "orderedList"
  | "blockquote"
  | "codeBlock"
  | "insertTable"
  | "setLink"
  | "unsetLink"
  | "insertCitation"
  | "undo"
  | "redo"
  | "focus";

export type NativeToWebViewCommand =
  | {
      readonly type: "sync";
      readonly markdown: string;
      readonly documentKey: string;
    }
  | {
      readonly type: "theme";
      readonly scheme: MobileColorScheme;
      readonly colors: MobileThemeTokens["colors"];
      readonly radii: MobileThemeTokens["radii"];
    }
  | {
      readonly type: "command";
      readonly name: EditorCommandName;
      readonly payload?:
        { readonly href?: string; readonly label?: string } | undefined;
    }
  | {
      readonly type: "setEditable";
      readonly editable: boolean;
    };

export function parseWebViewMessage(
  rawData: string,
): WebViewToNativeMessage | null {
  try {
    const decoded: unknown = JSON.parse(rawData);
    const parsed = WebViewToNativeMessageSchema.safeParse(decoded);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function shouldAllowWebViewNavigation(url: string): boolean {
  const normalized = url.trim().toLowerCase();
  return normalized === "about:blank" || normalized.startsWith("about:srcdoc");
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function buildWebViewCommandScript(
  command: NativeToWebViewCommand,
): string {
  return `window.__ALMETIA_TIPTAP_RECEIVE__ && window.__ALMETIA_TIPTAP_RECEIVE__(${escapeInlineJson(command)}); true;`;
}

export function buildMobileTiptapWebViewHtml(params: {
  readonly initialMarkdown: string;
  readonly documentKey: string;
  readonly placeholder: string;
  readonly scheme: MobileColorScheme;
  readonly tokens: MobileThemeTokens;
  readonly bundleJs: string;
  readonly editable: boolean;
  readonly minHeight: number;
  readonly maxLength?: number | undefined;
}): string {
  const safeBundle = params.bundleJs.replace(/<\/script/gi, "<\\/script");
  const bootstrapConfig = escapeInlineJson({
    initialMarkdown: params.initialMarkdown,
    documentKey: params.documentKey,
    placeholder: params.placeholder,
    scheme: params.scheme,
    colors: params.tokens.colors,
    radii: params.tokens.radii,
    editable: params.editable,
    minHeight: params.minHeight,
    maxLength: params.maxLength ?? null,
  });

  return `<!DOCTYPE html>
<html lang="en" data-theme="${params.scheme}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';" />
<style>
  :root {
    --bg: ${params.tokens.colors.surface};
    --bg-raised: ${params.tokens.colors.surfaceRaised};
    --border: ${params.tokens.colors.border};
    --text: ${params.tokens.colors.text};
    --text-muted: ${params.tokens.colors.textMuted};
    --text-faint: ${params.tokens.colors.textFaint};
    --accent: ${params.tokens.colors.accent};
    --radius-sm: ${params.tokens.radii.small}px;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
    font-size: 15px;
    line-height: 1.55;
    -webkit-text-size-adjust: 100%;
  }
  #editor-root {
    min-height: ${Math.max(88, Math.round(params.minHeight))}px;
    padding: 10px 12px;
  }
  .ProseMirror {
    outline: none;
    min-height: ${Math.max(68, Math.round(params.minHeight) - 20)}px;
    word-wrap: break-word;
  }
  .ProseMirror p { margin: 0 0 8px 0; }
  .ProseMirror p:last-child { margin-bottom: 0; }
  .ProseMirror h1, .ProseMirror h2, .ProseMirror h3 {
    margin: 10px 0 6px 0;
    font-weight: 700;
    line-height: 1.25;
  }
  .ProseMirror h1 { font-size: 20px; }
  .ProseMirror h2 { font-size: 18px; }
  .ProseMirror h3 { font-size: 16px; }
  .ProseMirror ul, .ProseMirror ol { margin: 4px 0 8px 0; padding-left: 22px; }
  .ProseMirror blockquote {
    margin: 6px 0;
    padding-left: 12px;
    border-left: 3px solid var(--border);
    color: var(--text-muted);
  }
  .ProseMirror code {
    font-family: ui-monospace, Menlo, monospace;
    font-size: 13px;
    background: var(--bg-raised);
    padding: 1px 4px;
    border-radius: 4px;
  }
  .ProseMirror pre {
    background: var(--bg-raised);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 8px 10px;
    overflow-x: auto;
    margin: 6px 0;
  }
  .ProseMirror pre code { background: transparent; padding: 0; }
  .ProseMirror a { color: var(--accent); text-decoration: underline; }
  .ProseMirror table {
    border-collapse: collapse;
    width: 100%;
    margin: 8px 0;
    font-size: 13px;
  }
  .ProseMirror th, .ProseMirror td {
    border: 1px solid var(--border);
    padding: 5px 8px;
    text-align: left;
  }
  .ProseMirror th { background: var(--bg-raised); font-weight: 600; }
  .almetia-empty::before {
    content: attr(data-placeholder);
    color: var(--text-faint);
    pointer-events: none;
    position: absolute;
  }
</style>
</head>
<body>
<div id="editor-root"></div>
<script>window.__ALMETIA_TIPTAP_CONFIG__ = ${bootstrapConfig};</script>
<script>${safeBundle}</script>
</body>
</html>`;
}

export interface WebViewSyncState {
  readonly syncedDocKey: string | null;
  readonly syncedValue: string | null;
  readonly pendingEmitted: readonly string[];
}

export interface WebViewSyncDecision {
  readonly shouldSync: boolean;
  readonly nextState: WebViewSyncState;
}

export function resolveWebViewSyncDecision(
  state: WebViewSyncState,
  params: { readonly documentKey: string; readonly value: string },
): WebViewSyncDecision {
  if (state.syncedDocKey === params.documentKey) {
    const matchIdx = state.pendingEmitted.indexOf(params.value);
    if (matchIdx !== -1) {
      return {
        shouldSync: false,
        nextState: {
          syncedDocKey: params.documentKey,
          syncedValue: params.value,
          pendingEmitted: state.pendingEmitted.slice(matchIdx + 1),
        },
      };
    }
    if (state.syncedValue === params.value) {
      return {
        shouldSync: false,
        nextState: state,
      };
    }
  }
  return {
    shouldSync: true,
    nextState: {
      syncedDocKey: params.documentKey,
      syncedValue: params.value,
      pendingEmitted: [],
    },
  };
}
