"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  createContext,
  type MouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { HighlightViewFilter } from "@/app/(portal)/highlights/page";
import type { LibraryFilter } from "@/app/(portal)/library/page";
import type { SearchFilters } from "@/app/(portal)/search/page";
import type { LinkReceipt } from "@/lib/api";
import { subscribeOfflineStoreClear } from "@/lib/offline-store";
import { type PassageHref, requestedOrigin } from "@/lib/passage";
import type { LearningSubject } from "@almetia/schemas";
import type { ReflectCardDraft } from "../review/reflect-card";
import type { ReviewResume } from "../review/review-session";

type Origin =
  | { readonly page: "today" }
  | { readonly page: "notes"; readonly query: string }
  | { readonly page: "highlights"; readonly filters: HighlightViewFilter }
  | { readonly page: "project"; readonly projectId: string }
  | { readonly page: "library"; readonly filter: LibraryFilter }
  | {
      readonly page: "inbox";
      readonly tab: "inbox" | "later";
      readonly receipt?: LinkReceipt;
    }
  | {
      readonly page: "search";
      readonly query: string;
      readonly filters?: SearchFilters;
    }
  | {
      readonly page: "review";
      readonly ownerId: string | null;
      readonly reflectDrafts?: readonly {
        readonly subject: LearningSubject;
        readonly draft: ReflectCardDraft;
      }[];
      readonly spaceId: string;
      readonly projectId: string;
      readonly resume: ReviewResume;
    };

interface ReaderReturn {
  readonly origin: Origin;
  readonly rowKey: string;
  readonly destination: string;
  readonly index: number;
  readonly top: number | null;
}

const ReturnContext = createContext<{
  readonly current: ReaderReturn | null;
  readonly remember: (entry: ReaderReturn) => void;
} | null>(null);

export function ReaderReturnProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const pathname = usePathname();
  const [current, remember] = useState<ReaderReturn | null>(null);
  useEffect(() => subscribeOfflineStoreClear(() => remember(null)), []);
  useEffect(() => {
    const from = requestedOrigin(new URLSearchParams(window.location.search));
    const sourceNote =
      from?.startsWith("/notes/") &&
      (pathname.startsWith("/highlights/") ||
        pathname.startsWith("/documents/"))
        ? from
        : null;
    remember((previous) => {
      if (
        previous?.destination === pathname ||
        previous?.destination === sourceNote
      )
        return previous;
      return null;
    });
  }, [pathname]);
  const value = useMemo(() => ({ current, remember }), [current]);
  return (
    <ReturnContext.Provider value={value}>{children}</ReturnContext.Provider>
  );
}

function readerRows() {
  return Array.from(
    document.querySelectorAll<HTMLAnchorElement | HTMLButtonElement>(
      "a[data-reader-row],button[data-reader-row]",
    ),
  );
}

function followsInPlace(event: MouseEvent) {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.defaultPrevented
  );
}

export function PassageLink({
  href,
  children,
  className,
}: {
  readonly href: PassageHref;
  readonly children: ReactNode;
  readonly className: string;
}) {
  const context = useContext(ReturnContext);
  return (
    <Link
      href={href}
      className={className}
      onClick={(event) => {
        if (
          context?.current &&
          !context.current.destination.startsWith("/notes/") &&
          followsInPlace(event)
        ) {
          context.remember({
            ...context.current,
            destination: event.currentTarget.pathname,
          });
        }
      }}
    >
      {children}
    </Link>
  );
}

export function useReaderReturn() {
  const context = useContext(ReturnContext);
  const [entry] = useState(context?.current ?? null);
  function remember(rowKey: string, origin: Origin, targetPath?: string) {
    const rows = readerRows();
    const index = rows.findIndex((row) => row.dataset.readerRow === rowKey);
    const link = rows[index];
    if (!link) return;
    const destination = "pathname" in link ? link.pathname : targetPath;
    if (!destination) return;
    context?.remember({
      origin,
      rowKey,
      destination,
      index,
      top: link.getBoundingClientRect().top,
    });
  }
  function capture(event: MouseEvent, origin: Origin) {
    if (!followsInPlace(event)) return;
    const target = event.target;
    const id =
      target instanceof Element
        ? target.closest<HTMLAnchorElement>("a[data-reader-row]")?.dataset
            .readerRow
        : undefined;
    if (id) remember(id, origin);
  }
  function rememberCommand(
    query: string,
    rowKey: string,
    href: string,
    index: number,
  ) {
    context?.remember({
      origin: { page: "search", query },
      rowKey,
      destination: new URL(href, window.location.href).pathname,
      index,
      top: null,
    });
  }
  return { entry, remember, capture, rememberCommand };
}

export function useRestoreReaderRow(
  previous: ReaderReturn | null,
  ready: boolean,
  options?: {
    readonly loadMore?: (() => void) | undefined;
    readonly select?: (index: number) => void;
  },
) {
  const [removed, setRemoved] = useState<Pick<
    ReaderReturn,
    "rowKey" | "index" | "top"
  > | null>(null);
  const entry = removed ?? previous;
  const restored = useRef<typeof entry>(null);
  const requestedAt = useRef(-1);
  useEffect(() => {
    if (!entry || !ready || restored.current === entry) return;
    const rows = readerRows();
    const match = rows.findIndex(
      (link) => link.dataset.readerRow === entry.rowKey,
    );
    if (
      match < 0 &&
      requestedAt.current <= entry.index &&
      options?.loadMore &&
      requestedAt.current < rows.length
    ) {
      requestedAt.current = rows.length;
      options.loadMore();
      return;
    }
    const index = match < 0 ? Math.min(entry.index, rows.length - 1) : match;
    const row = rows[index];
    restored.current = entry;
    if (!row) {
      const target =
        document.querySelector<HTMLElement>(
          '[role="tab"][aria-selected="true"]',
        ) ?? document.querySelector("h1");
      if (target) {
        if (target.tagName === "H1") target.tabIndex = -1;
        target.focus();
      }
      return;
    }
    options?.select?.(index);
    if (entry.top === null) {
      row.focus();
      return;
    }
    row.focus({ preventScroll: true });
    const offset = row.getBoundingClientRect().top - entry.top;
    if (Math.abs(offset) > 1)
      window.scrollBy({ top: offset, behavior: "instant" });
  }, [entry, ready, options]);
  return function restoreAfterRemoval(rowKey = "") {
    const rows = readerRows();
    const index = rows.findIndex((row) => row.dataset.readerRow === rowKey);
    requestedAt.current = -1;
    setRemoved({ rowKey, index: Math.max(0, index), top: null });
  };
}
