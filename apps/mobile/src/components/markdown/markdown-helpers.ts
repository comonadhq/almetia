import { parseMediaRef } from "@almetia/schemas";
import type { PhrasingContent, Root, RootContent } from "mdast";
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

function stripInlineCode(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") {
        ticks += 1;
      }
      const closeIdx = line.indexOf("`".repeat(ticks), i + ticks);
      if (closeIdx !== -1) {
        i = closeIdx + ticks;
        continue;
      }
    }
    out += line[i];
    i += 1;
  }
  return out;
}

export function detectLossyMarkdown(
  markdown: string,
): LossyMarkdownKind | null {
  if (markdown.includes("\r")) {
    return "crlf";
  }
  const lines = markdown.split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (const rawLine of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0];
      if (fenceChar === null) {
        if (ch === "~") {
          return "tilde_fence";
        }
        fenceChar = "`";
        fenceLen = marker.length;
        continue;
      }
      if (
        ch === fenceChar &&
        marker.length >= fenceLen &&
        (fenceMatch[2] ?? "").trim().length === 0
      ) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar !== null) {
      continue;
    }
    const line = stripInlineCode(rawLine);
    const unquoted = line.replace(/^\s*(?:>\s*)+/, "");
    if (/^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/.test(unquoted)) {
      return "task_list";
    }
    if (
      /!\[[^\]]*\]\([^)]+\)/.test(line) ||
      /!\[[^\]]*\]\[[^\]]*\]/.test(line)
    ) {
      return "image";
    }
    if (
      /<!--/.test(line) ||
      /<[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?\/?>/.test(line)
    ) {
      return "html";
    }
    if (
      /\$\$/.test(line) ||
      /(?:^|[^\\$])\$(?!\d+(?:[.,]\d+)?(?:\b|\s|$))[^$\s][^$]*\$(?!\d)/.test(
        line,
      )
    ) {
      return "math";
    }
    if (/\[\^[^\]]+\]/.test(line)) {
      return "footnote";
    }
    if (
      /^\s*\[[^\]]+\]:\s+\S+/.test(unquoted) ||
      /\[[^\]]+\]\[[^\]]*\]/.test(line)
    ) {
      return "reference_link";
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

function findClosingBackticks(
  source: string,
  from: number,
  ticks: number,
): number {
  let pos = from;
  while (pos < source.length) {
    if (source[pos] === "\n") {
      let next = pos + 1;
      while (
        next < source.length &&
        (source[next] === " " || source[next] === "\t")
      ) {
        next += 1;
      }
      if (next >= source.length || source[next] === "\n") {
        return -1;
      }
      pos += 1;
      continue;
    }
    if (source[pos] === "`") {
      let run = 0;
      while (pos + run < source.length && source[pos + run] === "`") {
        run += 1;
      }
      if (run === ticks) {
        return pos;
      }
      pos += run;
      continue;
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
  const tokens = new Map<string, ClozePlaceholder>();
  let out = "";
  let i = 0;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let previousLineBlank = true;
  let inIndentedCode = false;
  let nextIdx = 0;

  while (i < source.length) {
    const atLineStart = i === 0 || source[i - 1] === "\n";
    if (atLineStart) {
      const lineEnd = source.indexOf("\n", i);
      const rawLine =
        lineEnd === -1 ? source.slice(i) : source.slice(i, lineEnd);
      const nextPos = lineEnd === -1 ? source.length : lineEnd + 1;

      if (fenceChar !== null) {
        const closeMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
        if (
          closeMatch !== null &&
          closeMatch[1]?.[0] === fenceChar &&
          closeMatch[1].length >= fenceLen &&
          (closeMatch[2] ?? "").trim().length === 0
        ) {
          fenceChar = null;
          fenceLen = 0;
          previousLineBlank = false;
        }
        out += source.slice(i, nextPos);
        i = nextPos;
        continue;
      }

      if (/^[ \t]*$/.test(rawLine)) {
        previousLineBlank = true;
        out += source.slice(i, nextPos);
        i = nextPos;
        continue;
      }

      if (
        (previousLineBlank || inIndentedCode) &&
        /^(?: {4}|\t)/.test(rawLine)
      ) {
        inIndentedCode = true;
        previousLineBlank = false;
        out += source.slice(i, nextPos);
        i = nextPos;
        continue;
      }

      inIndentedCode = false;
      previousLineBlank = false;

      const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
      if (fenceMatch !== null) {
        const marker = fenceMatch[1] ?? "";
        const ch = marker[0];
        const info = fenceMatch[2] ?? "";
        if (
          (ch === "~" || (ch === "`" && !info.includes("`"))) &&
          marker.length >= 3
        ) {
          fenceChar = ch;
          fenceLen = marker.length;
          out += source.slice(i, nextPos);
          i = nextPos;
          continue;
        }
      }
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

    if (source[i] === "`") {
      let ticks = 0;
      while (i + ticks < source.length && source[i + ticks] === "`") {
        ticks += 1;
      }
      const closeIdx = findClosingBackticks(source, i + ticks, ticks);
      if (closeIdx !== -1) {
        out += source.slice(i, closeIdx + ticks);
        i = closeIdx + ticks;
        continue;
      }
      out += source.slice(i, i + ticks);
      i += ticks;
      continue;
    }

    if (source[i] === "{" && source[i + 1] === "{") {
      const openMatch = /^\{\{c\d+::/.exec(source.slice(i));
      if (openMatch !== null) {
        const bodyStart = i + openMatch[0].length;
        const closeIdx = source.indexOf("}}", bodyStart);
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
