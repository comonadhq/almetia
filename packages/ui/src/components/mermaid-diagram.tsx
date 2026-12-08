"use client";

import { renderMermaidSVG } from "beautiful-mermaid";
import { fromHtml } from "hast-util-from-html";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Code2, Eye, Maximize2, X } from "lucide-react";
import { type ReactElement, useMemo, useState } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { cn } from "../lib/utils";
import { Button } from "./button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "./dialog";

export interface MermaidDiagramProps {
  readonly code: string;
  readonly className?: string | undefined;
}

const DISALLOWED_SVG_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "feimage",
]);

interface HastNodeLike {
  readonly type: string;
  readonly tagName?: string;
  value?: string;
  readonly properties?: Record<string, unknown>;
  readonly children?: HastNodeLike[];
}

const SAFE_FRAGMENT_REF_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const CSS_HAZARD_RE = /(?:url|-webkit-image-set|image-set)\s*\(|@import/i;

function decodeCssEscapesAndComments(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = current
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(
        /\\(?:([0-9a-fA-F]{1,6})[ \t\r\n\f]?|([^\r\n\f0-9a-fA-F]))/g,
        (_match, hex: string | undefined, literal: string | undefined) => {
          if (literal !== undefined) return literal;
          const code = Number.parseInt(hex ?? "0", 16);
          if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) {
            return "\uFFFD";
          }
          return String.fromCodePoint(code);
        },
      );
    if (next === current) {
      break;
    }
    current = next;
  }
  return current.replace(/\\|\/\*|\*\//g, "");
}

function skipBalancedCssArgs(input: string, openParenIdx: number): number {
  let depth = 1;
  let i = openParenIdx + 1;
  let quote: string | null = null;
  while (i < input.length && depth > 0) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    i += 1;
  }
  return i;
}

function stripCssAtImports(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    if (
      css[i] === "@" &&
      css.slice(i, i + 7).toLowerCase() === "@import" &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(css[i - 1] ?? "")) &&
      !/[A-Za-z0-9_-]/.test(css[i + 7] ?? "")
    ) {
      let j = i + 7;
      let quote: string | null = null;
      let parenDepth = 0;
      while (j < css.length) {
        const ch = css[j];
        if (quote !== null) {
          if (ch === "\\" && j + 1 < css.length) {
            j += 2;
            continue;
          }
          if (ch === quote) quote = null;
          j += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")" && parenDepth > 0) {
          parenDepth -= 1;
        } else if (parenDepth === 0 && (ch === ";" || ch === "\n")) {
          if (ch === ";") j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    out += css[i];
    i += 1;
  }
  return out;
}

function sanitizeSvgCssValue(raw: string): string {
  const normalized = stripCssAtImports(decodeCssEscapesAndComments(raw));
  let out = "";
  let i = 0;
  while (i < normalized.length) {
    const rest = normalized.slice(i);
    const prevCh = i > 0 ? (normalized[i - 1] ?? "") : "";
    const boundaryOk = prevCh.length === 0 || !/[A-Za-z0-9_-]/.test(prevCh);
    const imgSetMatch = boundaryOk
      ? /^(?:-webkit-)?image-set\s*\(/i.exec(rest)
      : null;
    if (imgSetMatch !== null) {
      const openIdx = i + imgSetMatch[0].length - 1;
      out += "none";
      i = skipBalancedCssArgs(normalized, openIdx);
      continue;
    }
    const urlMatch = boundaryOk ? /^url\s*\(/i.exec(rest) : null;
    if (urlMatch !== null) {
      const openIdx = i + urlMatch[0].length - 1;
      const closeAfter = skipBalancedCssArgs(normalized, openIdx);
      const hasClosingParen = normalized[closeAfter - 1] === ")";
      let inner = normalized
        .slice(openIdx + 1, hasClosingParen ? closeAfter - 1 : closeAfter)
        .trim();
      if (
        inner.length >= 2 &&
        ((inner.startsWith('"') && inner.endsWith('"')) ||
          (inner.startsWith("'") && inner.endsWith("'")))
      ) {
        inner = inner.slice(1, -1).trim();
      }
      out +=
        hasClosingParen && SAFE_FRAGMENT_REF_RE.test(inner)
          ? `url(${inner})`
          : "none";
      i = closeAfter;
      continue;
    }
    out += normalized[i];
    i += 1;
  }
  return out;
}

function isHastNodeLike(value: unknown): value is HastNodeLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  );
}

function stripUnsafeSvgHastNodes(node: HastNodeLike): void {
  if (node.properties !== undefined) {
    for (const key of Object.keys(node.properties)) {
      const lower = key.toLowerCase();
      if (lower.startsWith("on")) {
        delete node.properties[key];
        continue;
      }
      const val = node.properties[key];
      if (
        lower === "href" ||
        lower === "xlink:href" ||
        lower === "xlinkhref" ||
        lower === "src"
      ) {
        if (typeof val !== "string" || !SAFE_FRAGMENT_REF_RE.test(val.trim())) {
          delete node.properties[key];
        }
        continue;
      }
      if (
        typeof val === "string" &&
        (lower === "style" ||
          CSS_HAZARD_RE.test(decodeCssEscapesAndComments(val)))
      ) {
        node.properties[key] = sanitizeSvgCssValue(val);
      }
    }
  }
  if (!Array.isArray(node.children)) {
    return;
  }
  const isStyleTag =
    node.type === "element" &&
    typeof node.tagName === "string" &&
    node.tagName.toLowerCase() === "style";
  for (let i = node.children.length - 1; i >= 0; i -= 1) {
    const child = node.children[i];
    if (!isHastNodeLike(child)) continue;
    if (
      isStyleTag &&
      child.type === "text" &&
      typeof child.value === "string"
    ) {
      child.value = sanitizeSvgCssValue(child.value);
      continue;
    }
    if (
      child.type === "element" &&
      typeof child.tagName === "string" &&
      DISALLOWED_SVG_ELEMENTS.has(child.tagName.toLowerCase())
    ) {
      node.children.splice(i, 1);
      continue;
    }
    stripUnsafeSvgHastNodes(child);
  }
}

function renderMermaidToReactElement(code: string): ReactElement | null {
  const trimmed = code.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const svg = renderMermaidSVG(trimmed, {
      bg: "var(--background)",
      fg: "var(--foreground)",
      line: "var(--muted-foreground)",
      accent: "var(--accent)",
      muted: "var(--muted-foreground)",
      surface: "var(--card)",
      border: "var(--border)",
      font: "Geist",
      transparent: true,
    });
    const tree = fromHtml(svg, { fragment: true, space: "svg" });
    if (isHastNodeLike(tree)) {
      stripUnsafeSvgHastNodes(tree);
    }
    return toJsxRuntime(tree, { Fragment, jsx, jsxs });
  } catch {
    return null;
  }
}

/** Renders a Mermaid fenced code block into theme-aware React SVG elements with source toggle and lightbox zoom. */
export function MermaidDiagram({
  code,
  className,
}: MermaidDiagramProps): ReactElement {
  const [view, setView] = useState<"diagram" | "code">("diagram");
  const [zoomOpen, setZoomOpen] = useState(false);

  const svgElement = useMemo(() => renderMermaidToReactElement(code), [code]);

  if (svgElement === null) {
    return (
      <pre
        data-slot="mermaid-diagram-fallback"
        className={cn(
          "my-2 overflow-x-auto rounded-material-base bg-gray-alpha-100 p-3 font-mono text-xs leading-relaxed text-foreground",
          className,
        )}
      >
        <code className="language-mermaid font-mono text-xs">{code}</code>
      </pre>
    );
  }

  return (
    <figure
      data-slot="mermaid-diagram"
      className={cn(
        "my-3 overflow-hidden rounded-material-base border border-border bg-background",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-gray-alpha-100/60 px-3 py-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          Diagram
        </span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant={view === "diagram" ? "secondary" : "ghost"}
            aria-label="Show rendered diagram"
            onClick={() => setView("diagram")}
          >
            <Eye className="size-3.5" aria-hidden="true" />
            <span>Diagram</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant={view === "code" ? "secondary" : "ghost"}
            aria-label="Show Mermaid source"
            onClick={() => setView("code")}
          >
            <Code2 className="size-3.5" aria-hidden="true" />
            <span>Code</span>
          </Button>
          {view === "diagram" ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="Expand diagram"
              onClick={() => setZoomOpen(true)}
            >
              <Maximize2 className="size-3.5" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>

      {view === "diagram" ? (
        <div
          data-slot="mermaid-diagram-canvas"
          className="block overflow-x-auto p-4"
        >
          <div className="mx-auto w-fit [&_svg]:block [&_svg]:h-auto [&_svg]:w-auto [&_svg]:max-w-none">
            {svgElement}
          </div>
        </div>
      ) : (
        <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-foreground">
          <code className="language-mermaid font-mono text-xs">{code}</code>
        </pre>
      )}

      <Dialog open={zoomOpen} onOpenChange={setZoomOpen}>
        <DialogBackdrop />
        <DialogContent className="max-h-[90vh] max-w-5xl overflow-hidden">
          <div className="flex items-center justify-between gap-2">
            <DialogTitle>Diagram</DialogTitle>
            <DialogClose aria-label="Close diagram preview">
              <X className="size-4" aria-hidden="true" />
            </DialogClose>
          </div>
          <div className="block max-h-[75vh] overflow-auto rounded-material-base border border-border bg-background p-4">
            <div className="mx-auto w-fit [&_svg]:block [&_svg]:h-auto [&_svg]:w-auto [&_svg]:max-w-none">
              {svgElement}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </figure>
  );
}
