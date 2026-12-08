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
]);

interface HastNodeLike {
  readonly type: string;
  readonly tagName?: string;
  value?: string;
  readonly properties?: Record<string, unknown>;
  readonly children?: HastNodeLike[];
}

const CSS_IMPORT_RULE_RE =
  /@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;\n]*;?/gi;
const CSS_URL_RE = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi;
const SAFE_FRAGMENT_REF_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;

function sanitizeSvgCssValue(raw: string): string {
  return raw
    .replace(CSS_IMPORT_RULE_RE, "")
    .replace(CSS_URL_RE, (_full, _quote: string, target: string) => {
      const trimmed = target.trim();
      return SAFE_FRAGMENT_REF_RE.test(trimmed) ? `url(${trimmed})` : "none";
    });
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
      if (typeof val === "string" && /url\(/i.test(val)) {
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
