"use client";

import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useContext,
  useState,
} from "react";
import Markdown, { type Components } from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { cn } from "../lib/utils";
import {
  HoverCard,
  HoverCardArrow,
  HoverCardContent,
  HoverCardTrigger,
} from "./hover-card";
import { MathFormula } from "./math-formula";
import { MermaidDiagram } from "./mermaid-diagram";
import { Badge } from "./surface";

const ALMETIA_URI_RE =
  /^almetia:\/\/(document|highlight|note)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})(?:\?rel=(backlink|supports|contradicts))?$/;
const ALMETIA_MEDIA_URI_RE =
  /^almetia-media:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const SAFE_FRAGMENT_RE = /^#[A-Za-z0-9._-]+$/;
const CURRENCY_INLINE_MATH_RE = /^\d[\d,.]*\s+[A-Za-z]{2,}/;

function countBackslashesBefore(text: string, index: number): number {
  let count = 0;
  let i = index - 1;
  while (i >= 0 && text[i] === "\\") {
    count += 1;
    i -= 1;
  }
  return count;
}

function escapeCurrencyDollarsInSegment(segment: string): string {
  if (!segment.includes("$")) return segment;
  let out = "";
  let i = 0;
  while (i < segment.length) {
    if (segment[i] !== "$") {
      out += segment[i];
      i += 1;
      continue;
    }
    if (countBackslashesBefore(segment, i) % 2 === 1) {
      out += "$";
      i += 1;
      continue;
    }
    if (segment[i + 1] === "$") {
      const closeDouble = segment.indexOf("$$", i + 2);
      if (closeDouble !== -1) {
        out += segment.slice(i, closeDouble + 2);
        i = closeDouble + 2;
        continue;
      }
      out += "$$";
      i += 2;
      continue;
    }
    const lineEnd = segment.indexOf("\n", i + 1);
    const searchLimit = lineEnd === -1 ? segment.length : lineEnd;
    let nextDollar = -1;
    for (let j = i + 1; j < searchLimit; j += 1) {
      if (segment[j] === "$" && countBackslashesBefore(segment, j) % 2 === 0) {
        nextDollar = j;
        break;
      }
    }
    if (nextDollar === -1) {
      out += "$";
      i += 1;
      continue;
    }
    const candidate = segment.slice(i + 1, nextDollar);
    const looksLikeCurrency =
      CURRENCY_INLINE_MATH_RE.test(candidate) ||
      /^\d[\d,.]*(?:\s|$)/.test(candidate);
    if (
      looksLikeCurrency &&
      !/[\\^_{}=+\-*/()[\]<>]/.test(
        candidate.slice(
          0,
          candidate.indexOf(" ") === -1
            ? candidate.length
            : candidate.indexOf(" "),
        ),
      ) &&
      CURRENCY_INLINE_MATH_RE.test(candidate)
    ) {
      out += "\\$";
      i += 1;
      continue;
    }
    if (/^\s|\s$/.test(candidate) && candidate.trim().length > 0) {
      out += "\\$";
      i += 1;
      continue;
    }
    out += segment.slice(i, nextDollar + 1);
    i = nextDollar + 1;
  }
  return out;
}

function escapeCurrencyDollarsOutsideCode(markdown: string): string {
  if (!markdown.includes("$")) return markdown;
  const lines = markdown.split("\n");
  const outLines: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar === null) {
      const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (openMatch?.[1] !== undefined) {
        const ch = openMatch[1][0];
        if (
          ch === "~" ||
          (ch === "`" && !trimmed.slice(openMatch[0].length).includes("`"))
        ) {
          fenceChar = ch;
          fenceLen = openMatch[1].length;
          outLines.push(line);
          continue;
        }
      }
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
      outLines.push(line);
      continue;
    }

    if (!line.includes("$")) {
      outLines.push(line);
      continue;
    }
    let processed = "";
    let cursor = 0;
    let i = 0;
    while (i < line.length) {
      if (line[i] === "`" && countBackslashesBefore(line, i) % 2 === 0) {
        let ticks = 0;
        while (i + ticks < line.length && line[i + ticks] === "`") {
          ticks += 1;
        }
        const closeTick = line.indexOf("`".repeat(ticks), i + ticks);
        if (closeTick !== -1) {
          processed += escapeCurrencyDollarsInSegment(line.slice(cursor, i));
          processed += line.slice(i, closeTick + ticks);
          i = closeTick + ticks;
          cursor = i;
          continue;
        }
        i += ticks;
        continue;
      }
      i += 1;
    }
    processed += escapeCurrencyDollarsInSegment(line.slice(cursor));
    outLines.push(processed);
  }
  return outLines.join("\n");
}

interface MdastNodeLike {
  type: string;
  value?: string;
  lang?: string | null | undefined;
  children?: MdastNodeLike[];
  data?: Record<string, unknown>;
}

function isMdastNodeLike(value: unknown): value is MdastNodeLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  );
}

function filterCurrencyInlineMathTree(node: MdastNodeLike): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i];
    if (!isMdastNodeLike(child)) continue;
    if (
      child.type === "inlineMath" &&
      typeof child.value === "string" &&
      (CURRENCY_INLINE_MATH_RE.test(child.value) || /^\s|\s$/.test(child.value))
    ) {
      node.children[i] = {
        type: "text",
        value: `$${child.value}$`,
      };
      continue;
    }
    filterCurrencyInlineMathTree(child);
  }
}

function remarkFilterCurrencyMath() {
  return (tree: unknown) => {
    if (isMdastNodeLike(tree)) {
      filterCurrencyInlineMathTree(tree);
    }
  };
}

function transformSafeInlineSupSubTree(node: MdastNodeLike): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  const nextChildren: MdastNodeLike[] = [];
  let i = 0;
  while (i < node.children.length) {
    const child = node.children[i];
    if (
      isMdastNodeLike(child) &&
      child.type === "html" &&
      typeof child.value === "string"
    ) {
      const openTag = /^<(sup|sub)>$/i
        .exec(child.value.trim())?.[1]
        ?.toLowerCase();
      if (openTag === "sup" || openTag === "sub") {
        const closeTag = `</${openTag}>`;
        let closeIdx = -1;
        for (let j = i + 1; j < node.children.length; j += 1) {
          const candidate = node.children[j];
          if (
            isMdastNodeLike(candidate) &&
            candidate.type === "html" &&
            typeof candidate.value === "string" &&
            candidate.value.trim().toLowerCase() === closeTag
          ) {
            closeIdx = j;
            break;
          }
        }
        if (closeIdx > i + 1) {
          const innerNodes = node.children.slice(i + 1, closeIdx);
          for (const inner of innerNodes) {
            transformSafeInlineSupSubTree(inner);
          }
          nextChildren.push({
            type: openTag,
            data: { hName: openTag },
            children: innerNodes,
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }
    if (isMdastNodeLike(child)) {
      transformSafeInlineSupSubTree(child);
      nextChildren.push(child);
    }
    i += 1;
  }
  node.children = nextChildren;
}

function remarkSafeInlineSupSub() {
  return (tree: unknown) => {
    if (isMdastNodeLike(tree)) {
      transformSafeInlineSupSubTree(tree);
    }
  };
}

const CLOZE_OPEN_RE = /\{\{c\d+::/g;
const CLOZE_PILL_CLASS =
  "rounded-material-small bg-highlight px-1.5 py-0.5 font-sans text-base font-semibold text-highlight-foreground";
const CLOZE_CODE_PILL_CLASS =
  "rounded-material-small bg-highlight px-1 py-0.5 font-mono font-semibold text-highlight-foreground";

export type MarkdownClozeMode = "masked" | "revealed";

function buildClozeSpanNode(
  mode: MarkdownClozeMode,
  innerNodes: MdastNodeLike[],
  inCode = false,
): MdastNodeLike {
  const pillClass = inCode ? CLOZE_CODE_PILL_CLASS : CLOZE_PILL_CLASS;
  if (mode === "masked") {
    return {
      type: "cloze",
      data: {
        hName: "span",
        hProperties: {
          "data-slot": "cloze-blank",
          className: pillClass,
        },
      },
      children: [{ type: "text", value: "[...]" }],
    };
  }
  return {
    type: "cloze",
    data: {
      hName: "span",
      hProperties: {
        "data-slot": "cloze-reveal",
        className: pillClass,
      },
    },
    children: innerNodes,
  };
}

function splitClozeValueNodes(
  value: string,
  mode: MarkdownClozeMode,
  inCode: boolean,
): MdastNodeLike[] {
  const out: MdastNodeLike[] = [];
  let pos = 0;
  while (pos < value.length) {
    CLOZE_OPEN_RE.lastIndex = pos;
    const match = CLOZE_OPEN_RE.exec(value);
    if (match === null) {
      out.push({ type: "text", value: value.slice(pos) });
      break;
    }
    const contentStart = match.index + match[0].length;
    const closeIdx = value.indexOf("}}", contentStart);
    if (closeIdx === -1) {
      out.push({ type: "text", value: value.slice(pos) });
      break;
    }
    if (match.index > pos) {
      out.push({ type: "text", value: value.slice(pos, match.index) });
    }
    const answerText = value.slice(contentStart, closeIdx);
    out.push(
      buildClozeSpanNode(
        mode,
        answerText.length > 0 ? [{ type: "text", value: answerText }] : [],
        inCode,
      ),
    );
    pos = closeIdx + 2;
  }
  return out;
}

function findClozeClosingIndex(source: string, contentStart: number): number {
  let braceDepth = 0;
  for (let k = contentStart; k < source.length; k += 1) {
    const ch = source[k];
    if (ch === "\\" && k + 1 < source.length) {
      k += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth -= 1;
      } else if (source[k + 1] === "}") {
        return k;
      }
    }
  }
  return -1;
}

const MARKDOWN_BLOCK_LINE_RE =
  /^(?:\s{0,3}(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|```|~~~|\$\$)|(?:\s{0,3}(?:=+|-+|\*(?:\s*\*){2,}|_(?:\s*_){2,})\s*$)|\s*\||(?: {4}|\t))/;
const BLANK_LINE_SPLIT_RE = /(\r?\n(?:[ \t]*\r?\n)+)/;
const BLANK_LINE_ONLY_RE = /^\r?\n(?:[ \t]*\r?\n)+$/;

function findClosingInlineCodeSpan(
  source: string,
  startIdx: number,
  tickCount: number,
): number {
  let k = startIdx + tickCount;
  while (k < source.length) {
    if (source[k] === "\n") {
      let next = k + 1;
      while (
        next < source.length &&
        (source[next] === " " || source[next] === "\t")
      ) {
        next += 1;
      }
      if (source[next] === "\r") {
        next += 1;
      }
      if (source[next] === "\n") {
        return -1;
      }
    }
    if (source[k] === "`") {
      let run = 0;
      while (k + run < source.length && source[k + run] === "`") {
        run += 1;
      }
      if (run === tickCount) {
        return k + run;
      }
      k += run;
      continue;
    }
    k += 1;
  }
  return -1;
}

function preprocessBlockCrossingCloze(
  source: string,
  mode: MarkdownClozeMode,
): string {
  if (!source.includes("{{c") || !source.includes("\n")) {
    return source;
  }
  let out = "";
  let i = 0;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inDisplayMath = false;

  while (i < source.length) {
    const atLineStart = i === 0 || source[i - 1] === "\n";
    if (atLineStart) {
      const lineEndIdx = source.indexOf("\n", i);
      const lineEnd = lineEndIdx === -1 ? source.length : lineEndIdx;
      const line = source.slice(i, lineEnd);
      if (fenceChar === null && !inDisplayMath) {
        const openFence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (
          openFence?.[1] !== undefined &&
          !(
            openFence[1][0] === "`" &&
            line.slice(openFence[0].length).includes("`")
          )
        ) {
          fenceChar = openFence[1][0] === "~" ? "~" : "`";
          fenceLen = openFence[1].length;
          out += source.slice(
            i,
            lineEndIdx === -1 ? source.length : lineEnd + 1,
          );
          i = lineEndIdx === -1 ? source.length : lineEnd + 1;
          continue;
        }
        if (/^\s{0,3}\$\$\s*$/.test(line)) {
          inDisplayMath = true;
          out += source.slice(
            i,
            lineEndIdx === -1 ? source.length : lineEnd + 1,
          );
          i = lineEndIdx === -1 ? source.length : lineEnd + 1;
          continue;
        }
      } else if (fenceChar !== null) {
        const closeMatch = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
        if (
          closeMatch?.[1] !== undefined &&
          closeMatch[1][0] === fenceChar &&
          closeMatch[1].length >= fenceLen
        ) {
          fenceChar = null;
          fenceLen = 0;
        }
        out += source.slice(i, lineEndIdx === -1 ? source.length : lineEnd + 1);
        i = lineEndIdx === -1 ? source.length : lineEnd + 1;
        continue;
      } else if (inDisplayMath) {
        if (/^\s{0,3}\$\$\s*$/.test(line)) {
          inDisplayMath = false;
        }
        out += source.slice(i, lineEndIdx === -1 ? source.length : lineEnd + 1);
        i = lineEndIdx === -1 ? source.length : lineEnd + 1;
        continue;
      }
    }

    if (
      fenceChar === null &&
      !inDisplayMath &&
      source[i] === "`" &&
      countBackslashesBefore(source, i) % 2 === 0
    ) {
      let tickCount = 0;
      while (i + tickCount < source.length && source[i + tickCount] === "`") {
        tickCount += 1;
      }
      const spanEnd = findClosingInlineCodeSpan(source, i, tickCount);
      const nextIdx = spanEnd !== -1 ? spanEnd : i + tickCount;
      out += source.slice(i, nextIdx);
      i = nextIdx;
      continue;
    }

    if (
      fenceChar === null &&
      !inDisplayMath &&
      source[i] === "{" &&
      source[i + 1] === "{"
    ) {
      CLOZE_OPEN_RE.lastIndex = i;
      const match = CLOZE_OPEN_RE.exec(source);
      if (match !== null && match.index === i) {
        const contentStart = i + match[0].length;
        const closeIdx = findClozeClosingIndex(source, contentStart);
        if (closeIdx !== -1) {
          const body = source.slice(contentStart, closeIdx);
          if (body.includes("\n")) {
            if (mode === "masked") {
              out += `${match[0]}}}`;
            } else {
              const parts = body.split(BLANK_LINE_SPLIT_RE);
              for (const part of parts) {
                if (part.length === 0 || BLANK_LINE_ONLY_RE.test(part)) {
                  out += part;
                } else if (
                  part
                    .split(/\r?\n/)
                    .some((seg) => MARKDOWN_BLOCK_LINE_RE.test(seg))
                ) {
                  out += part;
                } else {
                  out += `${match[0]}${part}}}`;
                }
              }
            }
            i = closeIdx + 2;
            continue;
          }
        }
      }
    }

    out += source[i];
    i += 1;
  }
  return out;
}

function replaceClozeInLatex(
  latex: string,
  mode: MarkdownClozeMode,
): { readonly value: string; readonly changed: boolean } {
  if (!latex.includes("{{c")) {
    return { value: latex, changed: false };
  }
  let out = "";
  let pos = 0;
  let changed = false;
  while (pos < latex.length) {
    CLOZE_OPEN_RE.lastIndex = pos;
    const match = CLOZE_OPEN_RE.exec(latex);
    if (match === null) {
      out += latex.slice(pos);
      break;
    }
    const contentStart = match.index + match[0].length;
    const closeIdx = findClozeClosingIndex(latex, contentStart);
    if (closeIdx === -1) {
      out += latex.slice(pos);
      break;
    }
    changed = true;
    out += latex.slice(pos, match.index);
    out +=
      mode === "masked" ? "\\text{[...]}" : latex.slice(contentStart, closeIdx);
    pos = closeIdx + 2;
  }
  return { value: out, changed };
}

function replaceHastChildrenText(
  children: readonly unknown[],
  nextText: string,
): unknown[] {
  return children.map((entry) => {
    if (typeof entry !== "object" || entry === null) return entry;
    if ("type" in entry && entry.type === "text") {
      return { ...entry, value: nextText };
    }
    if ("children" in entry && Array.isArray(entry.children)) {
      return {
        ...entry,
        children: replaceHastChildrenText(entry.children, nextText),
      };
    }
    return entry;
  });
}

function transformClozeLeafNode(
  child: MdastNodeLike,
  mode: MarkdownClozeMode,
): MdastNodeLike {
  if (typeof child.value !== "string" || !child.value.includes("{{c")) {
    return child;
  }
  if (child.type === "inlineMath" || child.type === "math") {
    const replaced = replaceClozeInLatex(child.value, mode);
    if (!replaced.changed) {
      return child;
    }
    const nextData: Record<string, unknown> =
      child.data !== undefined ? { ...child.data } : {};
    if (Array.isArray(nextData.hChildren)) {
      nextData.hChildren = replaceHastChildrenText(
        nextData.hChildren,
        replaced.value,
      );
    } else {
      nextData.hChildren = [{ type: "text", value: replaced.value }];
    }
    return {
      ...child,
      value: replaced.value,
      data: nextData,
    };
  }
  if (child.type === "inlineCode") {
    const split = splitClozeValueNodes(child.value, mode, true);
    if (split.some((part) => part.type === "cloze")) {
      return {
        type: "clozeInlineCode",
        data: { hName: "code" },
        children: split,
      };
    }
    return child;
  }
  if (child.type === "code") {
    const lang = typeof child.lang === "string" ? child.lang.toLowerCase() : "";
    if (lang === "mermaid") {
      return child;
    }
    if (lang === "math" || lang === "latex") {
      const replaced = replaceClozeInLatex(child.value, mode);
      return replaced.changed ? { ...child, value: replaced.value } : child;
    }
    const split = splitClozeValueNodes(child.value, mode, true);
    if (split.some((part) => part.type === "cloze")) {
      return {
        type: "clozeCodeBlock",
        data: { hName: "pre" },
        children: [
          {
            type: "clozeCode",
            data: {
              hName: "code",
              ...(lang.length > 0
                ? { hProperties: { className: [`language-${lang}`] } }
                : {}),
            },
            children: split,
          },
        ],
      };
    }
  }
  return child;
}

function transformClozeTree(
  node: MdastNodeLike,
  mode: MarkdownClozeMode,
): void {
  if (
    !Array.isArray(node.children) ||
    node.type === "code" ||
    node.type === "inlineCode"
  ) {
    return;
  }
  const nextChildren: MdastNodeLike[] = [];
  let openCloze: { rawOpen: string; nodes: MdastNodeLike[] } | null = null;

  for (const child of node.children) {
    if (!isMdastNodeLike(child)) continue;
    if (child.type === "text" && typeof child.value === "string") {
      const value = child.value;
      let pos = 0;
      while (pos < value.length) {
        if (openCloze === null) {
          CLOZE_OPEN_RE.lastIndex = pos;
          const match = CLOZE_OPEN_RE.exec(value);
          if (match === null) {
            nextChildren.push({ type: "text", value: value.slice(pos) });
            break;
          }
          if (match.index > pos) {
            nextChildren.push({
              type: "text",
              value: value.slice(pos, match.index),
            });
          }
          openCloze = { rawOpen: match[0], nodes: [] };
          pos = match.index + match[0].length;
        } else {
          const closeIdx = value.indexOf("}}", pos);
          if (closeIdx === -1) {
            openCloze.nodes.push({ type: "text", value: value.slice(pos) });
            break;
          }
          if (closeIdx > pos) {
            openCloze.nodes.push({
              type: "text",
              value: value.slice(pos, closeIdx),
            });
          }
          nextChildren.push(buildClozeSpanNode(mode, openCloze.nodes));
          openCloze = null;
          pos = closeIdx + 2;
        }
      }
      continue;
    }

    const transformedChild =
      child.type === "inlineCode" ||
      child.type === "code" ||
      child.type === "inlineMath" ||
      child.type === "math"
        ? transformClozeLeafNode(child, mode)
        : child;
    transformClozeTree(transformedChild, mode);
    if (openCloze !== null) {
      openCloze.nodes.push(transformedChild);
    } else {
      nextChildren.push(transformedChild);
    }
  }

  if (openCloze !== null) {
    nextChildren.push({ type: "text", value: openCloze.rawOpen });
    nextChildren.push(...openCloze.nodes);
  }
  node.children = nextChildren;
}

function remarkCloze(mode: MarkdownClozeMode) {
  return (tree: unknown) => {
    if (isMdastNodeLike(tree)) {
      transformClozeTree(tree, mode);
    }
  };
}

export type MarkdownAlmetiaEntityType = "document" | "highlight" | "note";
export type MarkdownAlmetiaRelation = "backlink" | "supports" | "contradicts";

export interface MarkdownAlmetiaLink {
  readonly toType: MarkdownAlmetiaEntityType;
  readonly toId: string;
  readonly relation: MarkdownAlmetiaRelation;
  readonly href: string;
}

export interface MarkdownAlmetiaLinkPreview {
  readonly href: string;
  readonly openInNewTab?: boolean;
  readonly typeLabel: string;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly relationLabel?: string | undefined;
}

export interface MarkdownContentProps {
  readonly content: string;
  readonly className?: string | undefined;
  readonly variant?: "default" | "compact" | undefined;
  readonly clozeMode?: MarkdownClozeMode | undefined;
  readonly allowRemoteImages?: boolean | undefined;
  readonly resolveMediaUrl?: (mediaId: string) => string | null | undefined;
  readonly resolveAlmetiaLink?: (
    link: MarkdownAlmetiaLink,
    preview: MarkdownAlmetiaLinkPreview,
  ) => MarkdownAlmetiaLinkPreview | null | undefined;
  readonly onAlmetiaLinkClick?: (
    link: MarkdownAlmetiaLink,
    event: MouseEvent<HTMLAnchorElement>,
  ) => void;
}

const InsideMarkdownLinkContext = createContext(false);

function MarkdownImageFallback({
  src,
  alt,
  allowRemoteImages,
  resolveMediaUrl,
}: {
  readonly src: unknown;
  readonly alt: unknown;
  readonly allowRemoteImages: boolean;
  readonly resolveMediaUrl?: MarkdownContentProps["resolveMediaUrl"];
}): ReactElement {
  const insideLink = useContext(InsideMarkdownLinkContext);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const rawSrc = typeof src === "string" ? src.trim() : "";
  const mediaMatch = ALMETIA_MEDIA_URI_RE.exec(rawSrc);
  const label =
    typeof alt === "string" && alt.trim().length > 0 ? alt.trim() : "Image";
  if (mediaMatch !== null && mediaMatch[1] !== undefined) {
    const resolved = resolveMediaUrl?.(mediaMatch[1].toLowerCase()) ?? null;
    if (resolved !== null && isHttpUrl(resolved) && failedSrc !== resolved) {
      return (
        <img
          src={resolved}
          alt={label}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailedSrc(resolved)}
          className="my-2 max-w-full rounded-material-base border border-border bg-white p-1"
        />
      );
    }
    return (
      <span
        data-slot="markdown-media-placeholder"
        className="inline-flex items-center rounded-material-small bg-gray-alpha-100 px-2 py-0.5 text-xs text-muted-foreground"
      >
        {label}
      </span>
    );
  }
  const safeSrc = typeof src === "string" ? transformMarkdownUrl(src) : "";
  if (allowRemoteImages && isHttpUrl(safeSrc)) {
    return (
      <img
        src={safeSrc}
        alt={label}
        loading="lazy"
        referrerPolicy="no-referrer"
        className="my-2 max-w-full rounded-material-base border border-border"
      />
    );
  }
  if (!insideLink && isHttpUrl(safeSrc)) {
    return (
      <span
        data-slot="markdown-blocked-image"
        className="inline-flex items-center gap-1.5 rounded-material-small bg-gray-alpha-100 px-2 py-0.5 text-xs text-muted-foreground"
      >
        <a
          href={safeSrc}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
        >
          {label}
        </a>
      </span>
    );
  }
  return (
    <span
      data-slot="markdown-blocked-image"
      className="inline-flex items-center rounded-material-small bg-gray-alpha-100 px-2 py-0.5 text-xs text-muted-foreground"
    >
      {label}
    </span>
  );
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function defaultAlmetiaHref(
  toType: MarkdownAlmetiaEntityType,
  toId: string,
): string {
  switch (toType) {
    case "document":
      return `/documents/${toId}`;
    case "highlight":
      return `/highlights/${toId}`;
    case "note":
      return `/notes/${toId}`;
    default: {
      const unhandled: never = toType;
      return unhandled;
    }
  }
}

function defaultAlmetiaTypeLabel(toType: MarkdownAlmetiaEntityType): string {
  switch (toType) {
    case "document":
      return "Document";
    case "highlight":
      return "Highlight";
    case "note":
      return "Note";
    default: {
      const unhandled: never = toType;
      return unhandled;
    }
  }
}

function defaultAlmetiaRelationLabel(
  relation: MarkdownAlmetiaRelation,
): string {
  switch (relation) {
    case "supports":
      return "Supports";
    case "contradicts":
      return "Contradicts";
    case "backlink":
      return "Backlink";
    default: {
      const unhandled: never = relation;
      return unhandled;
    }
  }
}

function extractPlainLinkLabel(node: ReactNode): string {
  let result = "";
  for (const child of Children.toArray(node)) {
    if (typeof child === "string" || typeof child === "number") {
      result += String(child);
    } else if (isValidElement<{ readonly children?: ReactNode }>(child)) {
      result += extractPlainLinkLabel(child.props.children);
    }
  }
  return result.trim();
}

function buildDefaultAlmetiaPreview(
  link: MarkdownAlmetiaLink,
  children: ReactNode,
): MarkdownAlmetiaLinkPreview {
  const typeLabel = defaultAlmetiaTypeLabel(link.toType);
  const label = extractPlainLinkLabel(children);
  return {
    href: defaultAlmetiaHref(link.toType, link.toId),
    typeLabel,
    title: label.length > 0 ? label : typeLabel,
    subtitle: `Open ${typeLabel.toLowerCase()} in Almetia`,
    relationLabel: defaultAlmetiaRelationLabel(link.relation),
  };
}

function parseEntityType(
  raw: string | undefined,
): MarkdownAlmetiaEntityType | null {
  if (raw === "document" || raw === "highlight" || raw === "note") {
    return raw;
  }
  return null;
}

function parseRelation(raw: string | undefined): MarkdownAlmetiaRelation {
  if (raw === "supports" || raw === "contradicts" || raw === "backlink") {
    return raw;
  }
  return "backlink";
}

/** Parses a canonical `almetia://<type>/<uuid>` URI into structured target fields. */
export function parseAlmetiaMarkdownUri(
  rawUrl: string,
): MarkdownAlmetiaLink | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed)) {
    return null;
  }
  const match = ALMETIA_URI_RE.exec(trimmed);
  if (match === null) {
    return null;
  }
  const toType = parseEntityType(match[1]);
  const rawId = match[2];
  if (toType === null || rawId === undefined) {
    return null;
  }
  const toId = rawId.toLowerCase();
  const relation = parseRelation(match[3]);
  const href =
    relation === "backlink"
      ? `almetia://${toType}/${toId}`
      : `almetia://${toType}/${toId}?rel=${relation}`;
  return { toType, toId, relation, href };
}

function sanitizeMarkdownDestination(url: string): string {
  return url
    .replace(/\s/g, "%20")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/"/g, "%22");
}

/** Allows valid `almetia:`, `http:`, `https:`, `mailto:`, and `#fragment` URLs and drops unsafe URIs. */
export function transformMarkdownUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    hasControlChars(trimmed) ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.startsWith("\\\\")
  ) {
    return "";
  }
  if (SAFE_FRAGMENT_RE.test(trimmed)) {
    return trimmed;
  }
  const almetia = parseAlmetiaMarkdownUri(trimmed);
  if (almetia !== null) {
    return almetia.href;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      if (parsed.hostname.length === 0) {
        return "";
      }
      if (/[\s()<>"]/.test(trimmed)) {
        return sanitizeMarkdownDestination(parsed.href);
      }
      return trimmed;
    }
    if (parsed.protocol === "mailto:") {
      const target = trimmed.slice("mailto:".length).trim();
      return target.length > 0 ? sanitizeMarkdownDestination(trimmed) : "";
    }
    return "";
  } catch {
    return "";
  }
}

/** Returns true when a URL satisfies the Markdown safety allowlist. */
export function isAllowedMarkdownUrl(rawUrl: string): boolean {
  return transformMarkdownUrl(rawUrl).length > 0;
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function extractCodeChildInfo(children: ReactNode): {
  readonly language: string;
  readonly code: string;
} | null {
  const items = Children.toArray(children);
  if (items.length !== 1) return null;
  const only = items[0];
  if (
    !isValidElement<{
      readonly className?: string;
      readonly children?: ReactNode;
    }>(only)
  ) {
    return null;
  }
  const cls =
    typeof only.props.className === "string" ? only.props.className : "";
  const langMatch = /\blanguage-([a-z0-9_-]+)\b/i.exec(cls);
  if (langMatch?.[1] === undefined) {
    return null;
  }
  const raw = extractPlainLinkLabel(only.props.children);
  return {
    language: langMatch[1].toLowerCase(),
    code:
      typeof only.props.children === "string"
        ? only.props.children.replace(/\n$/, "")
        : raw,
  };
}

function createMarkdownComponents(options: {
  readonly allowRemoteImages: boolean;
  readonly resolveMediaUrl?: MarkdownContentProps["resolveMediaUrl"];
  readonly resolveAlmetiaLink?: MarkdownContentProps["resolveAlmetiaLink"];
  readonly onAlmetiaLinkClick?: MarkdownContentProps["onAlmetiaLinkClick"];
}): Components {
  return {
    h1: ({ children }) => (
      <h2 className="mt-4 mb-2 text-lg font-semibold tracking-tight text-foreground first:mt-0">
        {children}
      </h2>
    ),
    h2: ({ children }) => (
      <h3 className="mt-3.5 mb-1.5 text-base font-semibold tracking-tight text-foreground first:mt-0">
        {children}
      </h3>
    ),
    h3: ({ children }) => (
      <h4 className="mt-3 mb-1 text-sm font-semibold text-foreground first:mt-0">
        {children}
      </h4>
    ),
    h4: ({ children }) => (
      <h5 className="mt-2.5 mb-1 text-sm font-medium text-foreground first:mt-0">
        {children}
      </h5>
    ),
    p: ({ children }) => (
      <p className="my-2 leading-relaxed text-foreground first:mt-0 last:mb-0">
        {children}
      </p>
    ),
    ul: ({ children }) => (
      <ul className="my-2 list-disc space-y-1 pl-5 text-foreground first:mt-0 last:mb-0">
        {children}
      </ul>
    ),
    ol: ({ children, start }) => (
      <ol
        start={start}
        className="my-2 list-decimal space-y-1 pl-5 text-foreground first:mt-0 last:mb-0"
      >
        {children}
      </ol>
    ),
    li: ({ children }) => <li className="leading-relaxed">{children}</li>,
    blockquote: ({ children }) => (
      <blockquote className="my-2 border-l-2 border-border pl-3 text-muted-foreground first:mt-0 last:mb-0">
        {children}
      </blockquote>
    ),
    hr: () => <hr className="my-3 border-0 border-t border-border" />,
    pre: ({ children }) => {
      const fenced = extractCodeChildInfo(children);
      if (fenced !== null && fenced.language === "mermaid") {
        return <MermaidDiagram code={fenced.code} />;
      }
      if (
        fenced !== null &&
        (fenced.language === "math" || fenced.language === "latex")
      ) {
        return <MathFormula latex={fenced.code} displayMode />;
      }
      return (
        <pre className="my-2 overflow-x-auto rounded-material-base bg-gray-alpha-100 p-3 font-mono text-xs leading-relaxed text-foreground first:mt-0 last:mb-0">
          {children}
        </pre>
      );
    },
    code: ({ className, children }) => {
      const isFencedBlock =
        typeof className === "string" && className.includes("language-");
      if (isFencedBlock) {
        return (
          <code className={cn("font-mono text-xs", className)}>{children}</code>
        );
      }
      return (
        <code className="rounded-xs bg-gray-alpha-100 px-1 py-0.5 font-mono text-[0.875em] text-foreground">
          {children}
        </code>
      );
    },
    table: ({ children }) => (
      <div className="my-2.5 overflow-x-auto rounded-material-base border border-border first:mt-0 last:mb-0">
        <table className="w-full border-collapse text-left text-xs">
          {children}
        </table>
      </div>
    ),
    thead: ({ children }) => (
      <thead className="bg-gray-alpha-100 text-muted-foreground">
        {children}
      </thead>
    ),
    th: ({ children, style }) => (
      <th
        style={style}
        className="border-b border-border px-2.5 py-1.5 font-medium text-foreground"
      >
        {children}
      </th>
    ),
    td: ({ children, style }) => (
      <td
        style={style}
        className="border-b border-border/60 px-2.5 py-1.5 text-foreground"
      >
        {children}
      </td>
    ),
    input: ({ type, checked }) => {
      if (type === "checkbox") {
        return (
          <span
            role="img"
            aria-label={checked === true ? "Checked" : "Unchecked"}
            data-slot="markdown-task-checkbox"
            data-checked={checked === true ? "" : undefined}
            className="mr-1.5 inline-flex size-3.5 items-center justify-center rounded-xs border border-border align-middle text-[10px] leading-none text-foreground data-checked:bg-foreground data-checked:text-background"
          >
            {checked === true ? "✓" : ""}
          </span>
        );
      }
      return null;
    },
    a: ({ href, children }) => {
      const safeHref =
        typeof href === "string" ? transformMarkdownUrl(href) : "";
      if (safeHref.length === 0) {
        return <span className="text-foreground">{children}</span>;
      }
      const almetia = parseAlmetiaMarkdownUri(safeHref);
      if (almetia !== null) {
        const fallback = buildDefaultAlmetiaPreview(almetia, children);
        const preview =
          options.resolveAlmetiaLink?.(almetia, fallback) ?? fallback;
        const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
          options.onAlmetiaLinkClick?.(almetia, event);
        };
        const linkChildren: ReactNode = (
          <InsideMarkdownLinkContext.Provider value={true}>
            {children}
          </InsideMarkdownLinkContext.Provider>
        );
        return (
          <HoverCard delay={150} closeDelay={100}>
            <HoverCardTrigger
              href={preview.href}
              target={preview.openInNewTab ? "_blank" : undefined}
              rel={preview.openInNewTab ? "noopener noreferrer" : undefined}
              onClick={handleClick}
              data-almetia-target={`${almetia.toType}:${almetia.toId}`}
              data-almetia-relation={almetia.relation}
              className="inline-flex items-center gap-1 rounded-sm bg-gray-alpha-100 px-1.5 py-0.5 text-xs font-medium text-foreground no-underline transition-colors hover:bg-gray-alpha-200"
            >
              {linkChildren}
            </HoverCardTrigger>
            <HoverCardContent render={<span />}>
              <HoverCardArrow render={<span />} />
              <span className="flex flex-wrap items-center gap-1.5">
                <Badge variant="default">{preview.typeLabel}</Badge>
                {preview.relationLabel !== undefined &&
                preview.relationLabel.length > 0 ? (
                  <Badge variant="outline">{preview.relationLabel}</Badge>
                ) : null}
              </span>
              <span className="block text-sm font-medium text-foreground">
                {preview.title}
              </span>
              {preview.subtitle !== undefined && preview.subtitle.length > 0 ? (
                <span className="line-clamp-3 block text-xs text-muted-foreground">
                  {preview.subtitle}
                </span>
              ) : null}
            </HoverCardContent>
          </HoverCard>
        );
      }
      const isExternal = isHttpUrl(safeHref);
      return (
        <a
          href={safeHref}
          target={isExternal ? "_blank" : undefined}
          rel={isExternal ? "noopener noreferrer" : undefined}
          className="font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground"
        >
          <InsideMarkdownLinkContext.Provider value={true}>
            {children}
          </InsideMarkdownLinkContext.Provider>
        </a>
      );
    },
    img: ({ src, alt }) => (
      <MarkdownImageFallback
        src={src}
        alt={alt}
        allowRemoteImages={options.allowRemoteImages}
        resolveMediaUrl={options.resolveMediaUrl}
      />
    ),
  };
}

/** Renders Markdown via AST-to-React without HTML injection, enforcing URL, math, diagram, and image policy. */
export function renderMarkdownAst(props: MarkdownContentProps): ReactElement {
  const {
    content,
    className,
    variant = "default",
    clozeMode,
    allowRemoteImages = false,
    resolveMediaUrl,
    resolveAlmetiaLink,
    onAlmetiaLinkClick,
  } = props;
  const components = createMarkdownComponents({
    allowRemoteImages,
    resolveMediaUrl,
    resolveAlmetiaLink,
    onAlmetiaLinkClick,
  });

  const clozePluginTuple: [typeof remarkCloze, MarkdownClozeMode] | null =
    clozeMode !== undefined ? [remarkCloze, clozeMode] : null;
  const remarkPlugins =
    clozePluginTuple !== null
      ? [
          remarkGfm,
          remarkMath,
          remarkFilterCurrencyMath,
          remarkSafeInlineSupSub,
          clozePluginTuple,
        ]
      : [
          remarkGfm,
          remarkMath,
          remarkFilterCurrencyMath,
          remarkSafeInlineSupSub,
        ];

  return (
    <div
      data-slot="markdown-content"
      data-variant={variant}
      className={cn(
        "min-w-0 break-words text-foreground",
        variant === "compact" ? "text-xs" : "text-sm",
        className,
      )}
    >
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={[
          [rehypeKatex, { strict: false, trust: false, throwOnError: false }],
        ]}
        urlTransform={(url, key) => {
          if (key === "src") {
            const mediaMatch = ALMETIA_MEDIA_URI_RE.exec(url.trim());
            if (mediaMatch?.[1] !== undefined) {
              return `almetia-media:${mediaMatch[1].toLowerCase()}`;
            }
          }
          return transformMarkdownUrl(url);
        }}
        components={components}
      >
        {escapeCurrencyDollarsOutsideCode(
          clozeMode !== undefined
            ? preprocessBlockCrossingCloze(content, clozeMode)
            : content,
        )}
      </Markdown>
    </div>
  );
}

/** Displays formatted GFM Markdown with safe URL filtering, blocked remote images by default, and almetia:// previews. */
export function MarkdownContent(props: MarkdownContentProps): ReactElement {
  return renderMarkdownAst(props);
}

const PASSAGE_SUP_SUB_AT_RE = /^<(sup|sub)>([^<]+)<\/\1>/i;

/** Renders a verbatim Highlight passage keeping Markdown punctuation literal while rendering KaTeX math and safe sup/sub. */
export function PassageContent({
  text,
}: {
  readonly text: string;
}): ReactElement {
  if (!text.includes("$") && !/<(?:sup|sub)>/i.test(text)) {
    return <>{text}</>;
  }
  const nodes: ReactNode[] = [];
  let plainBuffer = "";
  let keyIdx = 0;
  let i = 0;

  const flushPlain = () => {
    if (plainBuffer.length > 0) {
      nodes.push(<Fragment key={`t-${keyIdx}`}>{plainBuffer}</Fragment>);
      keyIdx += 1;
      plainBuffer = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === "<") {
      const tagMatch = PASSAGE_SUP_SUB_AT_RE.exec(text.slice(i));
      if (tagMatch !== null) {
        const tag = tagMatch[1]?.toLowerCase();
        const body = tagMatch[2] ?? "";
        flushPlain();
        if (tag === "sup") {
          nodes.push(<sup key={`sup-${keyIdx}`}>{body}</sup>);
        } else {
          nodes.push(<sub key={`sub-${keyIdx}`}>{body}</sub>);
        }
        keyIdx += 1;
        i += tagMatch[0].length;
        continue;
      }
      plainBuffer += ch;
      i += 1;
      continue;
    }

    if (ch === "$") {
      if (countBackslashesBefore(text, i) % 2 === 1) {
        plainBuffer += ch;
        i += 1;
        continue;
      }
      if (text[i + 1] === "$") {
        const closeDouble = text.indexOf("$$", i + 2);
        if (closeDouble !== -1) {
          const displayLatex = text.slice(i + 2, closeDouble).trim();
          if (displayLatex.length > 0) {
            flushPlain();
            nodes.push(
              <MathFormula
                key={`dm-${keyIdx}`}
                latex={displayLatex}
                displayMode
              />,
            );
            keyIdx += 1;
            i = closeDouble + 2;
            continue;
          }
        }
        plainBuffer += "$$";
        i += 2;
        continue;
      }

      const nextCh = text[i + 1];
      if (
        nextCh === undefined ||
        nextCh === " " ||
        nextCh === "\t" ||
        nextCh === "\n"
      ) {
        plainBuffer += ch;
        i += 1;
        continue;
      }

      const lineEnd = text.indexOf("\n", i + 1);
      const limit = lineEnd === -1 ? text.length : lineEnd;
      let closeIdx = -1;
      for (let j = i + 2; j < limit; j += 1) {
        if (
          text[j] === "$" &&
          countBackslashesBefore(text, j) % 2 === 0 &&
          text[j + 1] !== "$"
        ) {
          const prev = text[j - 1];
          const after = text[j + 1];
          if (
            prev !== " " &&
            prev !== "\t" &&
            !(after !== undefined && after >= "0" && after <= "9")
          ) {
            closeIdx = j;
            break;
          }
        }
      }
      if (closeIdx !== -1) {
        const inlineLatex = text.slice(i + 1, closeIdx);
        if (
          inlineLatex.length > 0 &&
          !CURRENCY_INLINE_MATH_RE.test(inlineLatex)
        ) {
          flushPlain();
          nodes.push(<MathFormula key={`im-${keyIdx}`} latex={inlineLatex} />);
          keyIdx += 1;
          i = closeIdx + 1;
          continue;
        }
      }
      plainBuffer += ch;
      i += 1;
      continue;
    }

    plainBuffer += ch;
    i += 1;
  }

  flushPlain();
  return <>{nodes}</>;
}
