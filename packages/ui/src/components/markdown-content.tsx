"use client";

import {
  Children,
  createContext,
  isValidElement,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useContext,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "../lib/utils";
import {
  HoverCard,
  HoverCardArrow,
  HoverCardContent,
  HoverCardTrigger,
} from "./hover-card";
import { Badge } from "./surface";

const ALMETIA_URI_RE =
  /^almetia:\/\/(document|highlight|note)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})(?:\?rel=(backlink|supports|contradicts))?$/;
const SAFE_FRAGMENT_RE = /^#[A-Za-z0-9._-]+$/;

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
  readonly typeLabel: string;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly relationLabel?: string | undefined;
}

export interface MarkdownContentProps {
  readonly content: string;
  readonly className?: string | undefined;
  readonly variant?: "default" | "compact" | undefined;
  readonly allowRemoteImages?: boolean | undefined;
  readonly resolveAlmetiaLink?: (
    link: MarkdownAlmetiaLink,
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
}: {
  readonly src: unknown;
  readonly alt: unknown;
  readonly allowRemoteImages: boolean;
}): ReactElement {
  const insideLink = useContext(InsideMarkdownLinkContext);
  const safeSrc = typeof src === "string" ? transformMarkdownUrl(src) : "";
  const label =
    typeof alt === "string" && alt.trim().length > 0 ? alt.trim() : "Image";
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
      return `/highlights?edit=${encodeURIComponent(toId)}`;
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

function createMarkdownComponents(options: {
  readonly allowRemoteImages: boolean;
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
    pre: ({ children }) => (
      <pre className="my-2 overflow-x-auto rounded-material-base bg-gray-alpha-100 p-3 font-mono text-xs leading-relaxed text-foreground first:mt-0 last:mb-0">
        {children}
      </pre>
    ),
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
        const preview =
          options.resolveAlmetiaLink?.(almetia) ??
          buildDefaultAlmetiaPreview(almetia, children);
        const resolvedHref = preview.href;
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
              href={resolvedHref}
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
      />
    ),
  };
}

/** Renders Markdown via AST-to-React without HTML injection, enforcing URL and image policy. */
export function renderMarkdownAst(props: MarkdownContentProps): ReactElement {
  const {
    content,
    className,
    variant = "default",
    allowRemoteImages = false,
    resolveAlmetiaLink,
    onAlmetiaLinkClick,
  } = props;
  const components = createMarkdownComponents({
    allowRemoteImages,
    resolveAlmetiaLink,
    onAlmetiaLinkClick,
  });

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
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => transformMarkdownUrl(url)}
        components={components}
      >
        {content}
      </Markdown>
    </div>
  );
}

/** Displays formatted GFM Markdown with safe URL filtering, blocked remote images by default, and almetia:// previews. */
export function MarkdownContent(props: MarkdownContentProps): ReactElement {
  return renderMarkdownAst(props);
}
