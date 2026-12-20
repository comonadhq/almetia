"use client";

import { usePathname } from "next/navigation";
import {
  createContext,
  type MouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { LibraryFilter } from "@/app/(portal)/library/page";
import type { SearchFilters } from "@/app/(portal)/search/page";
import type { ReviewResume } from "../review/review-session";

type Origin =
  | { readonly page: "library"; readonly filter: LibraryFilter }
  | { readonly page: "inbox"; readonly tab: "inbox" | "later" }
  | {
      readonly page: "search";
      readonly query: string;
      readonly filters: SearchFilters;
    }
  | {
      readonly page: "review";
      readonly spaceId: string;
      readonly projectId: string;
      readonly resume: ReviewResume;
    };

interface ReaderReturn {
  readonly origin: Origin;
  readonly documentId: string;
  readonly index: number;
  readonly top: number;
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
  useEffect(() => {
    remember((previous) =>
      previous && pathname === `/documents/${previous.documentId}`
        ? previous
        : null,
    );
  }, [pathname]);
  return (
    <ReturnContext.Provider value={{ current, remember }}>
      {children}
    </ReturnContext.Provider>
  );
}

function readerRows() {
  return Array.from(
    document.querySelectorAll<HTMLAnchorElement>(
      "a[data-reader-row],a[data-search-result]",
    ),
  );
}

export function useReaderReturn() {
  const context = useContext(ReturnContext);
  const [entry] = useState(context?.current ?? null);
  function remember(documentId: string, origin: Origin) {
    const rows = readerRows();
    const index = rows.findIndex((row) => row.dataset.readerRow === documentId);
    const link = rows[index];
    if (!link) return;
    context?.remember({
      origin,
      documentId,
      index,
      top: link.getBoundingClientRect().top,
    });
  }
  function capture(event: MouseEvent, origin: Origin) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      event.ctrlKey
    )
      return;
    const target = event.target;
    const id =
      target instanceof Element
        ? target.closest<HTMLAnchorElement>("a[data-reader-row]")?.dataset
            .readerRow
        : undefined;
    if (id) remember(id, origin);
  }
  return { entry, remember, capture };
}

export function useRestoreReaderRow(
  entry: ReaderReturn | null,
  ready: boolean,
  options?: {
    readonly loadMore?: (() => void) | undefined;
    readonly select?: (index: number) => void;
  },
) {
  const restored = useRef(false);
  const requestedAt = useRef(-1);
  useEffect(() => {
    if (!entry || !ready || restored.current) return;
    const rows = readerRows();
    const match = rows.findIndex(
      (link) => link.dataset.readerRow === entry.documentId,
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
    restored.current = true;
    if (!row) {
      document
        .querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.focus();
      return;
    }
    options?.select?.(index);
    row.focus({ preventScroll: true });
    const offset = row.getBoundingClientRect().top - entry.top;
    if (Math.abs(offset) > 1)
      window.scrollBy({ top: offset, behavior: "instant" });
  }, [entry, ready, options]);
}
