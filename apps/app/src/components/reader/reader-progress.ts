"use client";

import { toast } from "@almetia/ui";
import {
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { createApiClient, updateDocumentProgress } from "@/lib/api";
import {
  captureTopVisibleMediaAnchorAtTargetScrollY,
  computeMediaAnchorTargetScrollY,
  computePassageScrollProgress,
  computePassageTargetScrollY,
  computeScrollProgress,
  measurePassageProgressAtTargetScrollY,
  type VisibleMediaAnchor,
} from "./reader-anchors";
import {
  canMoveResumeHere,
  clampReadingProgress,
  createInitialDualProgressState,
  type DualProgressAction,
  type DualReadingProgressState,
  isResumeDiverged,
  type ReaderProjection,
  type ReadingProgressUnit,
  reduceDualProgress,
  type ScrollDirection,
} from "@almetia/schemas";

export const DEFAULT_PROGRESS_DEBOUNCE_MS = 400;

const SCROLL_NAV_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

export interface ProgrammaticScrollOptions {
  readonly expectedScrollY?: number;
  readonly expectedProgress?: number;
  readonly preserveGeometryAnchor?: boolean;
  readonly skipNextRemeasureScroll?: boolean;
  readonly geometryReanchor?: () => boolean;
}

type WebGeometryAnchor =
  | { readonly kind: "bottom" }
  | { readonly kind: "utf16_pinned"; readonly progress: number }
  | {
      readonly kind: "media_pinned";
      readonly anchor: VisibleMediaAnchor;
      readonly progress: number;
    }
  | { readonly kind: "legacy_deferred"; readonly progress: number }
  | { readonly kind: "reanchor"; readonly apply: () => boolean };

export interface ReadingProgressSyncResult {
  readonly currentProgress: number;
  readonly savedProgress: number;
  readonly scrollable: boolean;
  readonly isDiverged: boolean;
  readonly canMoveResumeHere: boolean;
  readonly jumpToSaved: () => void;
  readonly setSavedHere: () => void;
  readonly runProgrammaticScroll: (
    scrollAction: () => void,
    options?: ProgrammaticScrollOptions,
  ) => void;
  readonly remeasureGeometry: () => void;
}

interface ProgressGeometry {
  readonly scrollTop: number;
  readonly contentTop: number;
  readonly contentHeight: number;
  readonly viewportHeight: number;
  readonly scrollable: boolean;
}

interface SessionActions {
  readonly jumpToSaved: () => void;
  readonly setSavedHere: () => void;
  readonly runProgrammaticScroll: (
    scrollAction: () => void,
    options?: ProgrammaticScrollOptions,
  ) => void;
  readonly remeasureGeometry: () => void;
}

function readProgressGeometry(contentEl: HTMLElement | null): ProgressGeometry {
  const viewportHeight = window.innerHeight;
  const scrollY = window.scrollY;
  if (contentEl !== null) {
    const rect = contentEl.getBoundingClientRect();
    const measuredHeight =
      rect.height > 0 ? rect.height : contentEl.scrollHeight;
    if (measuredHeight > 0) {
      return {
        scrollTop: -rect.top,
        contentTop: rect.top + scrollY,
        contentHeight: measuredHeight,
        viewportHeight,
        scrollable: measuredHeight - viewportHeight > 1,
      };
    }
  }
  const docHeight = document.documentElement.scrollHeight;
  return {
    scrollTop: scrollY,
    contentTop: 0,
    contentHeight: docHeight,
    viewportHeight,
    scrollable: docHeight - viewportHeight > 1,
  };
}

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

export function syncReadingProgress({
  targetDocId,
  restoreTarget,
  initialProgressUnit = "scroll",
  contentRef,
  projectionRef,
  getAnchorTopYRef,
  debounceMs,
  activeDocIdRef,
  stateRef,
  onStateChange,
  onRestored,
  onProgressSaved,
}: {
  readonly targetDocId: string;
  readonly restoreTarget: number;
  readonly initialProgressUnit?: ReadingProgressUnit;
  readonly contentRef?: RefObject<HTMLElement | null>;
  readonly projectionRef?: RefObject<ReaderProjection | null>;
  readonly getAnchorTopYRef?: RefObject<(() => number) | undefined>;
  readonly debounceMs: number;
  readonly activeDocIdRef: RefObject<string | null>;
  readonly stateRef: { current: DualReadingProgressState };
  readonly onStateChange: (next: DualReadingProgressState) => void;
  readonly onRestored?: () => void;
  readonly onProgressSaved?:
    ((previous: number, next: number) => void) | undefined;
}): { readonly actions: SessionActions; readonly dispose: () => void } {
  let cancelled = false;
  let armed = false;
  let savedProgressUnit: ReadingProgressUnit = initialProgressUnit;
  let inScrollAction = false;
  let programmaticActive = false;
  let programmaticToken = 0;
  let programmaticExpectedY: number | null = null;
  let programmaticExpectedProgress: number | null = null;
  let programmaticPinnedProgress: number | null = null;
  let programmaticAnchoredY: number | null = null;
  let programmaticAnchoredProgress: number | null = null;
  let programmaticRaf1: number | null = null;
  let programmaticRaf2: number | null = null;
  let geometryAnchor: WebGeometryAnchor | null = null;
  let savedMediaAnchor: {
    readonly anchor: VisibleMediaAnchor;
    readonly progress: number;
  } | null = null;
  let previousSavedMediaAnchorOnExplicit: {
    readonly anchor: VisibleMediaAnchor;
    readonly progress: number;
  } | null = null;
  let skipNextRemeasureScroll = false;
  let lastScrollY: number | null = null;
  let lastScrollTop: number | null = null;
  let lastContentTop: number | null = null;
  let lastViewportHeight: number | null = null;
  let lastViewportWidth: number | null = null;

  function recordScrollBaseline(geom: ProgressGeometry) {
    lastScrollY = window.scrollY;
    lastScrollTop = geom.scrollTop;
    lastContentTop = geom.contentTop;
    lastViewportHeight = geom.viewportHeight;
    lastViewportWidth = window.innerWidth;
  }

  function resolveAnchorTopY(): number {
    const custom = getAnchorTopYRef?.current?.();
    return custom !== undefined && Number.isFinite(custom)
      ? Math.max(0, custom)
      : 12;
  }

  function measureProgress(geom: ProgressGeometry): number | null {
    return computePassageScrollProgress({
      contentEl: contentRef?.current ?? null,
      projection: projectionRef?.current ?? null,
      scrollTop: geom.scrollTop,
      scrollY: window.scrollY,
      contentHeight: geom.contentHeight,
      viewportHeight: geom.viewportHeight,
      anchorTopY: resolveAnchorTopY(),
    });
  }

  function resolveTargetScrollY(
    progress: number,
    geom: ProgressGeometry,
    progressUnit: ReadingProgressUnit,
  ): number | null {
    return computePassageTargetScrollY({
      contentEl: contentRef?.current ?? null,
      projection: projectionRef?.current ?? null,
      progress,
      progressUnit,
      scrollY: window.scrollY,
      contentTop: geom.contentTop,
      contentHeight: geom.contentHeight,
      viewportHeight: geom.viewportHeight,
      anchorTopY: resolveAnchorTopY(),
    });
  }

  function convertLegacyTargetToPassageProgress(
    targetScrollY: number,
    geom: ProgressGeometry,
    fallback: number,
  ): number {
    const converted = measurePassageProgressAtTargetScrollY({
      contentEl: contentRef?.current ?? null,
      projection: projectionRef?.current ?? null,
      targetScrollY,
      currentScrollY: window.scrollY,
      contentTop: geom.contentTop,
      contentHeight: geom.contentHeight,
      viewportHeight: geom.viewportHeight,
      anchorTopY: resolveAnchorTopY(),
    });
    return converted ?? fallback;
  }

  function resolveUtf16SettledProgress(
    targetScrollY: number,
    geom: ProgressGeometry,
    requestedProgress: number,
  ): number {
    const scrollable = geom.contentHeight - geom.viewportHeight;
    if (!Number.isFinite(scrollable) || scrollable <= 1) {
      return clampReadingProgress(requestedProgress);
    }
    const maxScrollY = Math.max(0, Math.round(geom.contentTop + scrollable));
    const clamped = clampReadingProgress(requestedProgress);
    if (clamped <= 0.000001) {
      return 0;
    }
    if (clamped >= 0.999999) {
      return 1;
    }
    if (targetScrollY > 1 && targetScrollY >= maxScrollY - 2) {
      return 1;
    }
    return Math.min(0.999998, Math.round(clamped * 1_000_000) / 1_000_000);
  }

  function resolveGeometryAnchorForBookmark(
    progress: number,
    unit: ReadingProgressUnit,
  ): WebGeometryAnchor | null {
    const clamped = clampReadingProgress(progress);
    if (clamped >= 0.999999) {
      return { kind: "bottom" };
    }
    if (unit === "scroll") {
      return clamped > 0
        ? { kind: "legacy_deferred", progress: clamped }
        : null;
    }
    if (clamped > 0.000001) {
      return { kind: "utf16_pinned", progress: clamped };
    }
    return null;
  }

  function resolveConvertedLegacyGeometryAnchor(
    targetScrollY: number,
    convertedProgress: number,
  ): WebGeometryAnchor | null {
    const clamped = clampReadingProgress(convertedProgress);
    if (clamped >= 0.999999) {
      return { kind: "bottom" };
    }
    const mediaAnchor = captureTopVisibleMediaAnchorAtTargetScrollY({
      contentEl: contentRef?.current ?? null,
      targetScrollY,
      currentScrollY: window.scrollY,
      anchorTopY: resolveAnchorTopY(),
    });
    if (mediaAnchor !== null) {
      return {
        kind: "media_pinned",
        anchor: mediaAnchor,
        progress: clamped,
      };
    }
    return resolveGeometryAnchorForBookmark(clamped, "utf16");
  }

  function convertDeferredLegacyBaseline(
    geom: ProgressGeometry,
    scrollToTarget: boolean,
  ): "none" | "pending" | "converted" | "handled" {
    if (savedProgressUnit !== "scroll" || stateRef.current.savedProgress <= 0) {
      return "none";
    }
    if (!geom.scrollable) {
      return "pending";
    }
    const saved = stateRef.current.savedProgress;
    const targetTop = resolveTargetScrollY(saved, geom, "scroll");
    if (targetTop === null) {
      return "pending";
    }
    const converted = convertLegacyTargetToPassageProgress(
      targetTop,
      geom,
      saved,
    );
    const wasScrollable = stateRef.current.scrollable;
    savedProgressUnit = "utf16";
    const resolvedLegacyAnchor = resolveConvertedLegacyGeometryAnchor(
      targetTop,
      converted,
    );
    savedMediaAnchor =
      resolvedLegacyAnchor?.kind === "media_pinned"
        ? {
            anchor: resolvedLegacyAnchor.anchor,
            progress: resolvedLegacyAnchor.progress,
          }
        : null;
    if (scrollToTarget) {
      geometryAnchor = resolvedLegacyAnchor;
      if (typeof window.scrollTo === "function") {
        runProgrammaticScroll(
          () => {
            window.scrollTo({ top: targetTop, behavior: "auto" });
          },
          {
            expectedScrollY: targetTop,
            expectedProgress: converted,
            preserveGeometryAnchor: true,
          },
        );
      } else {
        recordScrollBaseline(geom);
      }
      applyAction({
        kind: "rebase_baseline",
        progress: converted,
        scrollable: true,
      });
      return "handled";
    }
    if (geometryAnchor?.kind === "legacy_deferred") {
      geometryAnchor = null;
    }
    applyAction({
      kind: "rebase_baseline",
      progress: converted,
      scrollable: true,
      preserveCurrent: wasScrollable,
    });
    return "converted";
  }

  const saver = createDebouncedProgressSaver(debounceMs);

  const isSessionLive = (): boolean =>
    !cancelled && activeDocIdRef.current === targetDocId;

  function cancelProgrammaticGuard() {
    programmaticToken += 1;
    programmaticActive = false;
    programmaticExpectedY = null;
    programmaticExpectedProgress = null;
    programmaticPinnedProgress = null;
    programmaticAnchoredY = null;
    programmaticAnchoredProgress = null;
    if (programmaticRaf1 !== null) {
      window.cancelAnimationFrame(programmaticRaf1);
      programmaticRaf1 = null;
    }
    if (programmaticRaf2 !== null) {
      window.cancelAnimationFrame(programmaticRaf2);
      programmaticRaf2 = null;
    }
  }

  function applyAction(action: DualProgressAction) {
    if (!isSessionLive()) {
      return;
    }
    const prevSaved = stateRef.current.savedProgress;
    const transition = reduceDualProgress(stateRef.current, action);
    if (action.kind === "explicit_resume") {
      savedProgressUnit = "utf16";
      previousSavedMediaAnchorOnExplicit = savedMediaAnchor;
      const liveMediaAnchor =
        transition.state.savedProgress < 0.999999
          ? captureTopVisibleMediaAnchorAtTargetScrollY({
              contentEl: contentRef?.current ?? null,
              targetScrollY: window.scrollY,
              currentScrollY: window.scrollY,
              anchorTopY: resolveAnchorTopY(),
            })
          : null;
      savedMediaAnchor =
        liveMediaAnchor !== null
          ? {
              anchor: liveMediaAnchor,
              progress: transition.state.savedProgress,
            }
          : null;
    } else if (
      action.kind === "user_scroll" &&
      transition.state.savedProgress !== prevSaved
    ) {
      savedProgressUnit = "utf16";
      const liveMediaAnchor =
        transition.state.savedProgress < 0.999999
          ? captureTopVisibleMediaAnchorAtTargetScrollY({
              contentEl: contentRef?.current ?? null,
              targetScrollY: window.scrollY,
              currentScrollY: window.scrollY,
              anchorTopY: resolveAnchorTopY(),
            })
          : null;
      savedMediaAnchor =
        liveMediaAnchor !== null
          ? {
              anchor: liveMediaAnchor,
              progress: transition.state.savedProgress,
            }
          : null;
    } else if (action.kind === "write_succeeded") {
      previousSavedMediaAnchorOnExplicit = null;
    } else if (
      action.kind === "write_failed" &&
      transition.state.savedProgress !== prevSaved
    ) {
      savedMediaAnchor = previousSavedMediaAnchorOnExplicit;
      previousSavedMediaAnchorOnExplicit = null;
    }
    stateRef.current = transition.state;
    onStateChange(transition.state);
    if (transition.notifyExplicitError) {
      toast.error("Could not save reading position.");
    }
    if (transition.flushMode === "immediate") {
      saver.cancel();
      flushProgress();
    } else if (transition.flushMode === "debounced") {
      saver.schedule(flushProgress);
    } else if (transition.state.pendingTarget === null) {
      saver.cancel();
    }
  }

  function flushProgress() {
    if (!isSessionLive()) {
      return;
    }
    const current = stateRef.current;
    if (current.inFlightTarget !== null || current.pendingTarget === null) {
      return;
    }
    const target = current.pendingTarget;
    applyAction({ kind: "write_started", target });
    const client = createApiClient();
    void updateDocumentProgress(client, {
      documentId: targetDocId,
      readingProgress: target,
      readingProgressUnit: "utf16",
    })
      .then(({ document }) => {
        if (!isSessionLive()) {
          return;
        }
        if (document.previousSyncSeq !== undefined) {
          onProgressSaved?.(document.previousSyncSeq, document.syncSeq);
        }
        applyAction({ kind: "write_succeeded", target });
      })
      .catch(() => {
        if (!isSessionLive()) {
          return;
        }
        applyAction({ kind: "write_failed", target });
      });
  }

  function runProgrammaticScroll(
    scrollAction: () => void,
    options?: ProgrammaticScrollOptions,
  ) {
    if (!isSessionLive()) {
      return;
    }
    cancelProgrammaticGuard();
    const prevScrollY = lastScrollY;
    const prevScrollTop = lastScrollTop;
    const prevContentTop = lastContentTop;
    const scrollYBeforeAction = window.scrollY;
    const myToken = programmaticToken;
    programmaticActive = true;
    inScrollAction = true;
    try {
      scrollAction();
    } finally {
      inScrollAction = false;
    }
    if (!isSessionLive()) {
      return;
    }
    if (options?.geometryReanchor !== undefined) {
      geometryAnchor = {
        kind: "reanchor",
        apply: options.geometryReanchor,
      };
    } else if (
      options?.preserveGeometryAnchor === false ||
      (options?.preserveGeometryAnchor !== true &&
        (Math.abs(window.scrollY - scrollYBeforeAction) > 1 ||
          options?.expectedScrollY !== undefined))
    ) {
      geometryAnchor = null;
    }
    skipNextRemeasureScroll = options?.skipNextRemeasureScroll === true;
    programmaticExpectedY = options?.expectedScrollY ?? window.scrollY;
    const geom = readProgressGeometry(contentRef?.current ?? null);
    const contentTopShift =
      options?.expectedScrollY === undefined &&
      prevContentTop !== null &&
      prevScrollY !== null &&
      Math.abs(window.scrollY - prevScrollY) <= 1 &&
      Math.abs(geom.contentTop - prevContentTop) > 0.5
        ? geom.contentTop - prevContentTop
        : 0;
    programmaticAnchoredY =
      contentTopShift !== 0 ? window.scrollY + contentTopShift : null;
    programmaticAnchoredProgress =
      contentTopShift !== 0 && prevScrollTop !== null
        ? projectionRef?.current !== null &&
          projectionRef?.current !== undefined &&
          projectionRef.current.plainText.length > 0
          ? stateRef.current.currentProgress
          : computeScrollProgress(
              prevScrollTop,
              geom.contentHeight,
              geom.viewportHeight,
            )
        : null;
    if (
      options?.expectedScrollY !== undefined &&
      window.scrollY === scrollYBeforeAction
    ) {
      lastScrollY = options.expectedScrollY;
      lastScrollTop = options.expectedScrollY - geom.contentTop;
      lastContentTop = geom.contentTop;
      lastViewportHeight = geom.viewportHeight;
      lastViewportWidth = window.innerWidth;
    } else {
      recordScrollBaseline(geom);
    }
    const measured = measureProgress(geom);
    const nextProgress =
      options?.expectedProgress ?? programmaticAnchoredProgress ?? measured;
    programmaticExpectedProgress = nextProgress;
    programmaticPinnedProgress = options?.expectedProgress ?? null;
    if (nextProgress !== null) {
      applyAction({ kind: "programmatic_scroll", progress: nextProgress });
    }
    programmaticRaf1 = window.requestAnimationFrame(() => {
      programmaticRaf1 = null;
      if (!isSessionLive() || programmaticToken !== myToken) {
        return;
      }
      programmaticRaf2 = window.requestAnimationFrame(() => {
        programmaticRaf2 = null;
        if (programmaticToken === myToken) {
          programmaticActive = false;
          programmaticExpectedY = null;
          programmaticExpectedProgress = null;
          programmaticPinnedProgress = null;
          programmaticAnchoredY = null;
          programmaticAnchoredProgress = null;
        }
      });
    });
  }

  function jumpToSaved() {
    if (!isSessionLive()) {
      return;
    }
    const geom = readProgressGeometry(contentRef?.current ?? null);
    if (!geom.scrollable) {
      return;
    }
    const saved = stateRef.current.savedProgress;
    const jumpUnit = savedProgressUnit;
    if (
      jumpUnit === "utf16" &&
      savedMediaAnchor !== null &&
      Math.abs(saved - savedMediaAnchor.progress) <= 0.000001
    ) {
      const mediaTargetTop = computeMediaAnchorTargetScrollY({
        contentEl: contentRef?.current ?? null,
        anchor: savedMediaAnchor.anchor,
        scrollY: window.scrollY,
        contentTop: geom.contentTop,
        contentHeight: geom.contentHeight,
        viewportHeight: geom.viewportHeight,
        anchorTopY: resolveAnchorTopY(),
      });
      if (mediaTargetTop !== null && typeof window.scrollTo === "function") {
        const effective = resolveUtf16SettledProgress(
          mediaTargetTop,
          geom,
          saved,
        );
        geometryAnchor = {
          kind: "media_pinned",
          anchor: savedMediaAnchor.anchor,
          progress: saved,
        };
        runProgrammaticScroll(
          () => {
            window.scrollTo({ top: mediaTargetTop, behavior: "auto" });
          },
          {
            expectedScrollY: mediaTargetTop,
            expectedProgress: effective,
            preserveGeometryAnchor: true,
          },
        );
        return;
      }
    }
    const targetTop = resolveTargetScrollY(saved, geom, jumpUnit);
    if (targetTop === null || typeof window.scrollTo !== "function") {
      return;
    }
    const effectiveProgress =
      jumpUnit === "scroll" && saved > 0
        ? convertLegacyTargetToPassageProgress(targetTop, geom, saved)
        : resolveUtf16SettledProgress(targetTop, geom, saved);
    geometryAnchor =
      jumpUnit === "scroll" && saved > 0
        ? resolveConvertedLegacyGeometryAnchor(targetTop, effectiveProgress)
        : resolveGeometryAnchorForBookmark(saved, jumpUnit);
    if (jumpUnit === "scroll" && saved > 0) {
      savedMediaAnchor =
        geometryAnchor?.kind === "media_pinned"
          ? {
              anchor: geometryAnchor.anchor,
              progress: geometryAnchor.progress,
            }
          : null;
    }
    runProgrammaticScroll(
      () => {
        window.scrollTo({ top: targetTop, behavior: "auto" });
      },
      {
        expectedScrollY: targetTop,
        expectedProgress: effectiveProgress,
        preserveGeometryAnchor: true,
      },
    );
    if (jumpUnit === "scroll" && saved > 0) {
      savedProgressUnit = "utf16";
      applyAction({
        kind: "rebase_baseline",
        progress: effectiveProgress,
        scrollable: true,
      });
    }
  }

  function setSavedHere() {
    if (!isSessionLive() || !stateRef.current.scrollable) {
      return;
    }
    if (stateRef.current.currentProgress >= 0.999999) {
      geometryAnchor = { kind: "bottom" };
    }
    applyAction({
      kind: "explicit_resume",
      progress: stateRef.current.currentProgress,
    });
  }

  function remeasureGeometry() {
    if (!isSessionLive()) {
      return;
    }
    const skipAnchorScroll = skipNextRemeasureScroll;
    skipNextRemeasureScroll = false;
    const geom = readProgressGeometry(contentRef?.current ?? null);
    if (
      geom.scrollable &&
      savedProgressUnit === "scroll" &&
      stateRef.current.savedProgress > 0
    ) {
      const shouldScrollToLegacy =
        !skipAnchorScroll &&
        (geometryAnchor?.kind === "bottom" ||
          (geometryAnchor?.kind === "legacy_deferred" && window.scrollY <= 1));
      const legacyOutcome = convertDeferredLegacyBaseline(
        geom,
        shouldScrollToLegacy,
      );
      if (legacyOutcome === "handled") {
        return;
      }
      if (legacyOutcome === "pending") {
        recordScrollBaseline(geom);
        applyAction({ kind: "set_scrollable", scrollable: true });
        return;
      }
    }
    if (geometryAnchor !== null) {
      if (!geom.scrollable) {
        if (!skipAnchorScroll) {
          runProgrammaticScroll(() => {}, { preserveGeometryAnchor: true });
        }
        applyAction({ kind: "set_scrollable", scrollable: false });
        return;
      }
      if (skipAnchorScroll) {
        recordScrollBaseline(geom);
        const effective =
          geometryAnchor.kind === "bottom"
            ? 1
            : geometryAnchor.kind === "utf16_pinned" ||
                geometryAnchor.kind === "media_pinned"
              ? resolveUtf16SettledProgress(
                  window.scrollY,
                  geom,
                  geometryAnchor.progress,
                )
              : measureProgress(geom);
        applyAction({
          kind: "set_scrollable",
          scrollable: true,
          ...(effective !== null ? { currentProgress: effective } : {}),
        });
        return;
      }
      switch (geometryAnchor.kind) {
        case "bottom": {
          const scrollable = geom.contentHeight - geom.viewportHeight;
          const maxScrollY = Math.max(
            0,
            Math.round(geom.contentTop + scrollable),
          );
          if (typeof window.scrollTo === "function") {
            runProgrammaticScroll(
              () => {
                window.scrollTo({ top: maxScrollY, behavior: "auto" });
              },
              {
                expectedScrollY: maxScrollY,
                expectedProgress: 1,
                preserveGeometryAnchor: true,
              },
            );
          } else {
            recordScrollBaseline(geom);
          }
          applyAction({
            kind: "set_scrollable",
            scrollable: true,
            currentProgress: 1,
          });
          return;
        }
        case "utf16_pinned": {
          const targetTop = resolveTargetScrollY(
            geometryAnchor.progress,
            geom,
            "utf16",
          );
          if (targetTop !== null) {
            const effective = resolveUtf16SettledProgress(
              targetTop,
              geom,
              geometryAnchor.progress,
            );
            if (typeof window.scrollTo === "function") {
              runProgrammaticScroll(
                () => {
                  window.scrollTo({ top: targetTop, behavior: "auto" });
                },
                {
                  expectedScrollY: targetTop,
                  expectedProgress: effective,
                  preserveGeometryAnchor: true,
                },
              );
            } else {
              recordScrollBaseline(geom);
            }
            applyAction({
              kind: "set_scrollable",
              scrollable: true,
              currentProgress: effective,
            });
            return;
          }
          break;
        }
        case "media_pinned": {
          const targetTop = computeMediaAnchorTargetScrollY({
            contentEl: contentRef?.current ?? null,
            anchor: geometryAnchor.anchor,
            scrollY: window.scrollY,
            contentTop: geom.contentTop,
            contentHeight: geom.contentHeight,
            viewportHeight: geom.viewportHeight,
            anchorTopY: resolveAnchorTopY(),
          });
          if (targetTop !== null) {
            const effective = resolveUtf16SettledProgress(
              targetTop,
              geom,
              geometryAnchor.progress,
            );
            if (typeof window.scrollTo === "function") {
              runProgrammaticScroll(
                () => {
                  window.scrollTo({ top: targetTop, behavior: "auto" });
                },
                {
                  expectedScrollY: targetTop,
                  expectedProgress: effective,
                  preserveGeometryAnchor: true,
                },
              );
            } else {
              recordScrollBaseline(geom);
            }
            applyAction({
              kind: "set_scrollable",
              scrollable: true,
              currentProgress: effective,
            });
            return;
          }
          break;
        }
        case "reanchor": {
          const anchor = geometryAnchor;
          let applied = false;
          runProgrammaticScroll(
            () => {
              applied = anchor.apply();
            },
            { preserveGeometryAnchor: true },
          );
          if (!applied) {
            geometryAnchor = null;
            break;
          }
          const postGeom = readProgressGeometry(contentRef?.current ?? null);
          const postMeasured = measureProgress(postGeom);
          applyAction({
            kind: "set_scrollable",
            scrollable: postGeom.scrollable,
            ...(postMeasured !== null ? { currentProgress: postMeasured } : {}),
          });
          return;
        }
        case "legacy_deferred":
          break;
        default: {
          const exhaustive: never = geometryAnchor;
          return exhaustive;
        }
      }
    }
    recordScrollBaseline(geom);
    const measured = measureProgress(geom);
    applyAction({
      kind: "set_scrollable",
      scrollable: geom.scrollable,
      ...(measured !== null ? { currentProgress: measured } : {}),
    });
  }

  const restoreRafId = window.requestAnimationFrame(() => {
    if (!isSessionLive()) {
      return;
    }
    const geom = readProgressGeometry(contentRef?.current ?? null);
    if (geom.scrollable && restoreTarget > 0) {
      const restoreUnit = savedProgressUnit;
      const targetTop = resolveTargetScrollY(restoreTarget, geom, restoreUnit);
      const effectiveRestoreProgress =
        targetTop === null
          ? restoreTarget
          : restoreUnit === "scroll"
            ? convertLegacyTargetToPassageProgress(
                targetTop,
                geom,
                restoreTarget,
              )
            : resolveUtf16SettledProgress(targetTop, geom, restoreTarget);
      geometryAnchor =
        restoreUnit === "scroll" && targetTop !== null
          ? resolveConvertedLegacyGeometryAnchor(
              targetTop,
              effectiveRestoreProgress,
            )
          : resolveGeometryAnchorForBookmark(restoreTarget, restoreUnit);
      if (restoreUnit === "scroll" && targetTop !== null) {
        savedMediaAnchor =
          geometryAnchor?.kind === "media_pinned"
            ? {
                anchor: geometryAnchor.anchor,
                progress: geometryAnchor.progress,
              }
            : null;
      }
      if (targetTop !== null && typeof window.scrollTo === "function") {
        runProgrammaticScroll(
          () => {
            window.scrollTo({ top: targetTop, behavior: "auto" });
          },
          {
            expectedScrollY: targetTop,
            expectedProgress: effectiveRestoreProgress,
            preserveGeometryAnchor: true,
          },
        );
      }
      if (restoreUnit === "scroll" && targetTop !== null) {
        savedProgressUnit = "utf16";
        applyAction({
          kind: "rebase_baseline",
          progress: effectiveRestoreProgress,
          scrollable: true,
        });
      } else if (restoreUnit === "scroll") {
        recordScrollBaseline(geom);
        applyAction({
          kind: "set_scrollable",
          scrollable: true,
        });
      } else {
        applyAction({
          kind: "set_scrollable",
          scrollable: true,
          currentProgress: effectiveRestoreProgress,
        });
      }
    } else {
      geometryAnchor = resolveGeometryAnchorForBookmark(
        restoreTarget,
        savedProgressUnit,
      );
      const measured = measureProgress(geom);
      recordScrollBaseline(geom);
      applyAction({
        kind: "set_scrollable",
        scrollable: geom.scrollable,
        ...(measured !== null ? { currentProgress: measured } : {}),
      });
    }
    armed = true;
    onRestored?.();
  });

  function handleScroll() {
    if (!isSessionLive() || !armed) {
      return;
    }
    const geom = readProgressGeometry(contentRef?.current ?? null);
    const viewportChanged =
      (lastViewportHeight !== null &&
        Math.abs(geom.viewportHeight - lastViewportHeight) > 0.5) ||
      (lastViewportWidth !== null &&
        Math.abs(window.innerWidth - lastViewportWidth) > 0.5);
    if (viewportChanged && !inScrollAction) {
      remeasureGeometry();
      return;
    }
    const prevScrollY = lastScrollY;
    const prevScrollTop = lastScrollTop;
    const prevContentTop = lastContentTop;
    recordScrollBaseline(geom);
    const next = measureProgress(geom);
    if (next === null) {
      if (stateRef.current.scrollable) {
        applyAction({ kind: "set_scrollable", scrollable: false });
      }
      return;
    }
    if (inScrollAction) {
      applyAction({ kind: "programmatic_scroll", progress: next });
      return;
    }
    const deltaContentTop =
      prevContentTop === null ? 0 : geom.contentTop - prevContentTop;
    const deltaScrollY =
      prevScrollY === null ? 0 : window.scrollY - prevScrollY;
    const deltaScrollTop =
      prevScrollTop === null ? 0 : geom.scrollTop - prevScrollTop;
    const isLayoutAnchorShift =
      prevContentTop !== null &&
      Math.abs(deltaContentTop) > 0.5 &&
      (Math.abs(deltaScrollTop) <= 1 ||
        (deltaScrollY * deltaContentTop > 0 &&
          Math.abs(deltaScrollY) <= Math.abs(deltaContentTop) + 1));
    if (programmaticActive) {
      const matchesExpectedY =
        programmaticExpectedY === null ||
        Math.abs(window.scrollY - programmaticExpectedY) <= 2;
      const matchesAnchoredY =
        programmaticAnchoredY !== null &&
        Math.abs(window.scrollY - programmaticAnchoredY) <= 2;
      const matchesExpectedProgress =
        programmaticExpectedProgress !== null &&
        Math.abs(next - programmaticExpectedProgress) <= 0.015;
      const matchesAnchoredProgress =
        programmaticAnchoredProgress !== null &&
        Math.abs(next - programmaticAnchoredProgress) <= 0.015;
      if (
        isLayoutAnchorShift ||
        matchesExpectedY ||
        matchesAnchoredY ||
        matchesExpectedProgress ||
        matchesAnchoredProgress
      ) {
        const settledProgress =
          matchesExpectedY && programmaticPinnedProgress !== null
            ? programmaticPinnedProgress
            : next;
        applyAction({ kind: "programmatic_scroll", progress: settledProgress });
        return;
      }
      cancelProgrammaticGuard();
    }
    if (isLayoutAnchorShift) {
      applyAction({ kind: "programmatic_scroll", progress: next });
      return;
    }
    if (savedProgressUnit === "scroll" && stateRef.current.savedProgress > 0) {
      const legacyOutcome = convertDeferredLegacyBaseline(geom, false);
      if (legacyOutcome === "pending") {
        applyAction({ kind: "programmatic_scroll", progress: next });
        return;
      }
    }
    const direction: ScrollDirection =
      (prevScrollTop !== null && geom.scrollTop < prevScrollTop) ||
      (prevScrollY !== null && window.scrollY < prevScrollY)
        ? "backward"
        : "forward";
    geometryAnchor = next >= 0.999999 ? { kind: "bottom" } : null;
    applyAction({ kind: "user_scroll", progress: next, direction });
  }

  function handleResize() {
    if (!isSessionLive() || !armed) {
      return;
    }
    if (geometryAnchor === null) {
      runProgrammaticScroll(() => {}, { preserveGeometryAnchor: true });
    }
    remeasureGeometry();
  }

  function handleUserInputCancelGuard() {
    if (programmaticActive && !inScrollAction) {
      cancelProgrammaticGuard();
    }
  }

  function isEditableEventTarget(target: EventTarget | null): boolean {
    const element =
      target instanceof Element
        ? target
        : target instanceof Node
          ? target.parentElement
          : null;
    if (element === null) {
      return false;
    }
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    ) {
      return true;
    }
    if (element instanceof HTMLElement && element.isContentEditable) {
      return true;
    }
    return (
      element.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
      ) !== null
    );
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || isEditableEventTarget(event.target)) {
      return;
    }
    if (SCROLL_NAV_KEYS.has(event.key)) {
      handleUserInputCancelGuard();
    }
  }

  window.addEventListener("scroll", handleScroll, { passive: true });
  window.addEventListener("resize", handleResize, { passive: true });
  window.addEventListener("wheel", handleUserInputCancelGuard, {
    passive: true,
  });
  window.addEventListener("touchstart", handleUserInputCancelGuard, {
    passive: true,
  });
  window.addEventListener("keydown", handleKeyDown, { passive: true });

  return {
    actions: {
      jumpToSaved,
      setSavedHere,
      runProgrammaticScroll,
      remeasureGeometry,
    },
    dispose() {
      cancelled = true;
      armed = false;
      saver.cancel();
      cancelProgrammaticGuard();
      window.cancelAnimationFrame(restoreRafId);
      window.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("wheel", handleUserInputCancelGuard);
      window.removeEventListener("touchstart", handleUserInputCancelGuard);
      window.removeEventListener("keydown", handleKeyDown);
    },
  };
}

export function useReadingProgressSync({
  documentId,
  initialProgress,
  initialProgressUnit = "scroll",
  ready,
  contentRef,
  projection,
  getAnchorTopY,
  onRestored,
  onProgressSaved,
  debounceMs = DEFAULT_PROGRESS_DEBOUNCE_MS,
}: {
  readonly documentId: string | null;
  readonly initialProgress: number | undefined;
  readonly initialProgressUnit?: ReadingProgressUnit | undefined;
  readonly ready: boolean;
  readonly contentRef?: RefObject<HTMLElement | null>;
  readonly projection?: ReaderProjection | null;
  readonly getAnchorTopY?: () => number;
  readonly onRestored?: () => void;
  readonly onProgressSaved?: (previous: number, next: number) => void;
  readonly debounceMs?: number;
}): ReadingProgressSyncResult {
  const safeInitial = clampReadingProgress(initialProgress);
  const [state, setState] = useState<DualReadingProgressState>(() =>
    createInitialDualProgressState(safeInitial, false),
  );
  const stateRef = useRef<DualReadingProgressState>(state);
  const activeDocIdRef = useRef<string | null>(null);
  const initialProgressRef = useRef<number>(safeInitial);
  const initialProgressUnitRef =
    useRef<ReadingProgressUnit>(initialProgressUnit);
  const projectionRef = useRef<ReaderProjection | null>(projection ?? null);
  const getAnchorTopYRef = useRef<(() => number) | undefined>(getAnchorTopY);
  const sessionActionsRef = useRef<SessionActions | null>(null);
  const handleRestored = useEffectEvent(() => onRestored?.());

  useEffect(() => {
    projectionRef.current = projection ?? null;
  }, [projection]);

  useEffect(() => {
    getAnchorTopYRef.current = getAnchorTopY;
  }, [getAnchorTopY]);

  useEffect(() => {
    initialProgressRef.current = safeInitial;
    initialProgressUnitRef.current = initialProgressUnit;
  }, [initialProgressUnit, safeInitial]);

  useEffect(() => {
    const restoreTarget = initialProgressRef.current;
    const restoreUnit = initialProgressUnitRef.current;
    activeDocIdRef.current = documentId;
    const initialState = createInitialDualProgressState(restoreTarget, false);
    stateRef.current = initialState;
    setState(initialState);
    sessionActionsRef.current = null;

    if (!ready || documentId === null) {
      return;
    }

    const session = syncReadingProgress({
      targetDocId: documentId,
      restoreTarget,
      initialProgressUnit: restoreUnit,
      contentRef,
      projectionRef,
      getAnchorTopYRef,
      debounceMs,
      activeDocIdRef,
      stateRef,
      onStateChange: setState,
      onRestored: handleRestored,
      onProgressSaved,
    });
    sessionActionsRef.current = session.actions;

    return () => {
      sessionActionsRef.current = null;
      session.dispose();
    };
  }, [contentRef, debounceMs, documentId, onProgressSaved, ready]);

  const jumpToSaved = useCallback(() => {
    sessionActionsRef.current?.jumpToSaved();
  }, []);

  const setSavedHere = useCallback(() => {
    sessionActionsRef.current?.setSavedHere();
  }, []);

  const runProgrammaticScroll = useCallback(
    (scrollAction: () => void, options?: ProgrammaticScrollOptions) => {
      const actions = sessionActionsRef.current;
      if (actions !== null) {
        actions.runProgrammaticScroll(scrollAction, options);
      } else {
        scrollAction();
      }
    },
    [],
  );

  const remeasureGeometry = useCallback(() => {
    sessionActionsRef.current?.remeasureGeometry();
  }, []);

  return {
    currentProgress: state.currentProgress,
    savedProgress: state.savedProgress,
    scrollable: state.scrollable,
    isDiverged: isResumeDiverged(state),
    canMoveResumeHere: canMoveResumeHere(state),
    jumpToSaved,
    setSavedHere,
    runProgrammaticScroll,
    remeasureGeometry,
  };
}
