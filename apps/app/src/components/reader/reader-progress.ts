"use client";

import { useEffect, useRef, useState } from "react";
import { createApiClient, updateDocumentProgress } from "@/lib/api";
import {
  computeScrollProgress,
  computeTargetScrollTop,
} from "./reader-anchors";

export const DEFAULT_PROGRESS_DEBOUNCE_MS = 400;

function createDebouncedProgressSaver(debounceMs: number) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(task: () => void) {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        task();
      }, debounceMs);
    },
    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export function useReadingProgressSync({
  documentId,
  initialProgress,
  ready,
  debounceMs = DEFAULT_PROGRESS_DEBOUNCE_MS,
}: {
  readonly documentId: string | null;
  readonly initialProgress: number | undefined;
  readonly ready: boolean;
  readonly debounceMs?: number;
}): { readonly progress: number } {
  const safeInitial =
    initialProgress !== undefined &&
    Number.isFinite(initialProgress) &&
    initialProgress >= 0 &&
    initialProgress <= 1
      ? initialProgress
      : 0;

  const [progress, setProgress] = useState(safeInitial);
  const activeDocIdRef = useRef<string | null>(null);
  const initialProgressRef = useRef<number>(safeInitial);
  const lastPersistedRef = useRef<number>(safeInitial);

  useEffect(() => {
    initialProgressRef.current = safeInitial;
  }, [safeInitial]);

  useEffect(() => {
    const restoreTarget = initialProgressRef.current;
    activeDocIdRef.current = documentId;
    setProgress(restoreTarget);
    lastPersistedRef.current = restoreTarget;

    if (!ready || documentId === null) {
      return;
    }

    let cancelled = false;
    let armed = false;
    const targetDocId = documentId;
    const saver = createDebouncedProgressSaver(debounceMs);

    const rafId = window.requestAnimationFrame(() => {
      if (cancelled || activeDocIdRef.current !== targetDocId) {
        return;
      }
      const scrollHeight = document.documentElement.scrollHeight;
      const clientHeight = window.innerHeight;
      if (restoreTarget > 0) {
        const targetTop = computeTargetScrollTop(
          restoreTarget,
          scrollHeight,
          clientHeight,
        );
        if (targetTop !== null && typeof window.scrollTo === "function") {
          window.scrollTo({ top: targetTop, behavior: "auto" });
        }
      }
      armed = true;
    });

    function handleScroll() {
      if (cancelled || !armed || activeDocIdRef.current !== targetDocId) {
        return;
      }
      const next = computeScrollProgress(
        window.scrollY,
        document.documentElement.scrollHeight,
        window.innerHeight,
      );
      if (next === null) {
        return;
      }
      setProgress(next);
      saver.schedule(() => {
        if (cancelled || activeDocIdRef.current !== targetDocId) {
          return;
        }
        if (Math.abs(next - lastPersistedRef.current) < 0.01) {
          return;
        }
        const client = createApiClient();
        void updateDocumentProgress(client, {
          documentId: targetDocId,
          readingProgress: next,
        })
          .then(() => {
            if (!cancelled && activeDocIdRef.current === targetDocId) {
              lastPersistedRef.current = next;
            }
          })
          .catch(() => {});
      });
    }

    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      cancelled = true;
      armed = false;
      saver.cancel();
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", handleScroll);
    };
  }, [debounceMs, documentId, ready]);

  return { progress };
}
