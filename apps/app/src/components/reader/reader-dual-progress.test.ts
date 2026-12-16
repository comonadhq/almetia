import { describe, expect, test } from "bun:test";
import "../../test/setup";
import {
  captureTopVisibleBlockAnchor,
  computeBlockAnchorScrollDelta,
  computePassageScrollProgress,
  computePassageTargetScrollY,
  measurePassageProgressAtTargetScrollY,
} from "./reader-anchors";
import {
  canMoveResumeHere,
  clampReadingProgress,
  createInitialDualProgressState,
  isResumeDiverged,
  projectMarkdownToReaderText,
  reduceDualProgress,
  toProgressPercent,
} from "@almetia/schemas";

describe("Dual reading progress reducer [criterion:PROG-FAIL-1] [criterion:PROG-FAIL-2] [criterion:PROG-RACE-1] [criterion:PROG-JUMP-1] [criterion:PROG-SHORT-1] [control:reader-dual-progress-state]", () => {
  test("advances savedProgress on forward scroll and preserves savedProgress with zero writes on passive upward scroll", () => {
    let state = createInitialDualProgressState(0.2, true);

    const forward = reduceDualProgress(state, {
      kind: "user_scroll",
      progress: 0.6,
    });
    expect(forward.state.currentProgress).toBe(0.6);
    expect(forward.state.savedProgress).toBe(0.6);
    expect(forward.state.pendingTarget).toBe(0.6);
    expect(forward.flushMode).toBe("debounced");
    expect(forward.notifyExplicitError).toBe(false);
    state = forward.state;

    const upward = reduceDualProgress(state, {
      kind: "user_scroll",
      progress: 0.15,
    });
    expect(upward.state.currentProgress).toBe(0.15);
    expect(upward.state.savedProgress).toBe(0.6);
    expect(upward.state.pendingTarget).toBe(0.6);
    expect(upward.flushMode).toBe("none");
    expect(isResumeDiverged(upward.state)).toBe(true);
    expect(canMoveResumeHere(upward.state)).toBe(true);
  });

  test("computes 5 percentage point divergence in integer percent symmetrically across float boundaries", () => {
    const boundaryBackward = {
      ...createInitialDualProgressState(0.6, true),
      currentProgress: 0.55,
    };
    expect(isResumeDiverged(boundaryBackward)).toBe(true);

    const underThreshold = {
      ...createInitialDualProgressState(0.6, true),
      currentProgress: 0.56,
    };
    expect(isResumeDiverged(underThreshold)).toBe(false);

    const forwardJump = reduceDualProgress(
      createInitialDualProgressState(0.2, true),
      {
        kind: "programmatic_scroll",
        progress: 0.7,
      },
    );
    expect(forwardJump.state.currentProgress).toBe(0.7);
    expect(forwardJump.state.savedProgress).toBe(0.2);
    expect(forwardJump.flushMode).toBe("none");
    expect(isResumeDiverged(forwardJump.state)).toBe(true);
    expect(canMoveResumeHere(forwardJump.state)).toBe(true);
  });

  test("rolls back passive failure silently without retry loop and allows 100% endpoint retry on next scroll", () => {
    const base = createInitialDualProgressState(0.995, true);
    const toEnd = reduceDualProgress(base, {
      kind: "user_scroll",
      progress: 1,
    });
    expect(toEnd.flushMode).toBe("debounced");
    expect(toEnd.state.pendingTarget).toBe(1);

    const started = reduceDualProgress(toEnd.state, {
      kind: "write_started",
      target: 1,
    });
    const failed = reduceDualProgress(started.state, {
      kind: "write_failed",
      target: 1,
    });
    expect(failed.state.savedProgress).toBe(0.995);
    expect(failed.state.persistedProgress).toBe(0.995);
    expect(failed.state.pendingTarget).toBeNull();
    expect(failed.state.endpointRetryPending).toBe(true);
    expect(failed.flushMode).toBe("none");
    expect(failed.notifyExplicitError).toBe(false);

    const upwardAtEnd = reduceDualProgress(failed.state, {
      kind: "user_scroll",
      progress: 1,
      direction: "backward",
    });
    expect(upwardAtEnd.state.savedProgress).toBe(0.995);
    expect(upwardAtEnd.state.endpointRetryPending).toBe(true);
    expect(upwardAtEnd.flushMode).toBe("none");

    const retryScroll = reduceDualProgress(upwardAtEnd.state, {
      kind: "user_scroll",
      progress: 1,
      direction: "forward",
    });
    expect(retryScroll.state.savedProgress).toBe(1);
    expect(retryScroll.state.pendingTarget).toBe(1);
    expect(retryScroll.state.endpointRetryPending).toBe(false);
    expect(retryScroll.flushMode).toBe("debounced");
  });

  test("flushes explicit setSavedHere immediately and rolls back with error flag on failure", () => {
    let state = createInitialDualProgressState(0.6, true);
    state = reduceDualProgress(state, {
      kind: "user_scroll",
      progress: 0.15,
    }).state;

    const explicit = reduceDualProgress(state, {
      kind: "explicit_resume",
      progress: 0.15,
    });
    expect(explicit.state.savedProgress).toBe(0.15);
    expect(explicit.state.pendingTarget).toBe(0.15);
    expect(explicit.flushMode).toBe("immediate");

    const started = reduceDualProgress(explicit.state, {
      kind: "write_started",
      target: 0.15,
    });
    const failed = reduceDualProgress(started.state, {
      kind: "write_failed",
      target: 0.15,
    });
    expect(failed.state.savedProgress).toBe(0.6);
    expect(failed.state.persistedProgress).toBe(0.6);
    expect(failed.flushMode).toBe("none");
    expect(failed.notifyExplicitError).toBe(true);
    expect(isResumeDiverged(failed.state)).toBe(true);
  });

  test("reconciles explicit setSavedHere during in-flight write on resolve and skips no-op on reject", () => {
    const base = createInitialDualProgressState(0.2, true);
    const fwd = reduceDualProgress(base, {
      kind: "user_scroll",
      progress: 0.8,
    }).state;
    const inFlight = reduceDualProgress(fwd, {
      kind: "write_started",
      target: 0.8,
    }).state;

    const passiveBack = reduceDualProgress(inFlight, {
      kind: "user_scroll",
      progress: 0.2,
    });
    expect(passiveBack.state.savedProgress).toBe(0.8);
    expect(passiveBack.state.pendingTarget).toBeNull();

    const explicitBack = reduceDualProgress(passiveBack.state, {
      kind: "explicit_resume",
      progress: 0.2,
    });
    expect(explicitBack.state.savedProgress).toBe(0.2);
    expect(explicitBack.state.pendingTarget).toBe(0.2);
    expect(explicitBack.flushMode).toBe("none");

    const onResolve = reduceDualProgress(explicitBack.state, {
      kind: "write_succeeded",
      target: 0.8,
    });
    expect(onResolve.state.persistedProgress).toBe(0.8);
    expect(onResolve.state.pendingTarget).toBe(0.2);
    expect(onResolve.flushMode).toBe("immediate");

    const onReject = reduceDualProgress(explicitBack.state, {
      kind: "write_failed",
      target: 0.8,
    });
    expect(onReject.state.persistedProgress).toBe(0.2);
    expect(onReject.state.savedProgress).toBe(0.2);
    expect(onReject.state.pendingTarget).toBeNull();
    expect(onReject.flushMode).toBe("none");
    expect(onReject.notifyExplicitError).toBe(false);

    const forwardAfterExplicit = reduceDualProgress(explicitBack.state, {
      kind: "user_scroll",
      progress: 0.4,
    });
    expect(forwardAfterExplicit.state.savedProgress).toBe(0.4);
    expect(forwardAfterExplicit.state.pendingTarget).toBe(0.4);
    const onResolveThenForward = reduceDualProgress(
      forwardAfterExplicit.state,
      {
        kind: "write_succeeded",
        target: 0.8,
      },
    );
    expect(onResolveThenForward.state.pendingTarget).toBe(0.4);
    expect(onResolveThenForward.flushMode).toBe("immediate");
  });

  test("hides divergence cues when scrollable is false and preserves savedProgress across scrollable transitions", () => {
    const shortState = createInitialDualProgressState(0.65, false);
    expect(isResumeDiverged(shortState)).toBe(false);
    expect(canMoveResumeHere(shortState)).toBe(false);

    const becameScrollable = reduceDualProgress(shortState, {
      kind: "set_scrollable",
      scrollable: true,
      currentProgress: 0.1,
    });
    expect(becameScrollable.state.savedProgress).toBe(0.65);
    expect(becameScrollable.state.currentProgress).toBe(0.1);
    expect(becameScrollable.flushMode).toBe("none");
    expect(isResumeDiverged(becameScrollable.state)).toBe(true);
  });

  test("satisfies left and right identity laws on full DualProgressTransition equality", () => {
    const start = createInitialDualProgressState(0.4, true);
    const idState = (state: typeof start) =>
      reduceDualProgress(state, {
        kind: "programmatic_scroll",
        progress: state.currentProgress,
      }).state;
    const idTransition = (
      transition: ReturnType<typeof reduceDualProgress>,
    ): ReturnType<typeof reduceDualProgress> => {
      const next = reduceDualProgress(transition.state, {
        kind: "programmatic_scroll",
        progress: transition.state.currentProgress,
      });
      return {
        state: next.state,
        flushMode:
          next.flushMode === "none" ? transition.flushMode : next.flushMode,
        notifyExplicitError:
          transition.notifyExplicitError || next.notifyExplicitError,
      };
    };

    const explicitStarted = reduceDualProgress(
      reduceDualProgress(
        reduceDualProgress(start, { kind: "user_scroll", progress: 0.15 })
          .state,
        {
          kind: "explicit_resume",
          progress: 0.15,
        },
      ).state,
      { kind: "write_started", target: 0.15 },
    ).state;

    const endpointFailed = reduceDualProgress(
      reduceDualProgress(
        reduceDualProgress(createInitialDualProgressState(0.995, true), {
          kind: "user_scroll",
          progress: 1,
        }).state,
        { kind: "write_started", target: 1 },
      ).state,
      { kind: "write_failed", target: 1 },
    ).state;

    const cases: readonly {
      readonly state: typeof start;
      readonly action: Parameters<typeof reduceDualProgress>[1];
    }[] = [
      { state: start, action: { kind: "user_scroll", progress: 0.7 } },
      { state: start, action: { kind: "user_scroll", progress: 0.15 } },
      { state: start, action: { kind: "explicit_resume", progress: 0.15 } },
      {
        state: explicitStarted,
        action: { kind: "write_failed", target: 0.15 },
      },
      {
        state: endpointFailed,
        action: { kind: "user_scroll", progress: 1, direction: "forward" },
      },
      {
        state: endpointFailed,
        action: { kind: "user_scroll", progress: 1, direction: "backward" },
      },
    ];

    for (const item of cases) {
      const direct = reduceDualProgress(item.state, item.action);
      const leftId = reduceDualProgress(idState(item.state), item.action);
      const rightId = idTransition(direct);

      expect(leftId).toEqual(direct);
      expect(rightId).toEqual(direct);
    }

    const noopResume = reduceDualProgress(start, {
      kind: "explicit_resume",
      progress: start.persistedProgress,
    });
    expect(noopResume).toEqual({
      state: start,
      flushMode: "none",
      notifyExplicitError: false,
    });
  });

  test("clears stale pendingTarget when forward user_scroll returns to persistedProgress", () => {
    const start = createInitialDualProgressState(0.8, true);
    const up = reduceDualProgress(start, { kind: "user_scroll", progress: 0 });
    const setZero = reduceDualProgress(up.state, {
      kind: "explicit_resume",
      progress: 0,
    });
    const started = reduceDualProgress(setZero.state, {
      kind: "write_started",
      target: 0,
    });
    const forwardDuringFlight = reduceDualProgress(started.state, {
      kind: "user_scroll",
      progress: 0.2,
    });
    const failed = reduceDualProgress(forwardDuringFlight.state, {
      kind: "write_failed",
      target: 0,
    });
    expect(failed.state.pendingTarget).toBe(0.2);
    expect(failed.flushMode).toBe("debounced");

    const returnedToPersisted = reduceDualProgress(failed.state, {
      kind: "user_scroll",
      progress: 0.8,
    });
    expect(returnedToPersisted.state.savedProgress).toBe(0.8);
    expect(returnedToPersisted.state.pendingTarget).toBeNull();
    expect(returnedToPersisted.state.pendingSource).toBeNull();
    expect(returnedToPersisted.flushMode).toBe("none");
  });

  test("preserves savedProgress on upward scroll after a forward programmatic jump", () => {
    const start = createInitialDualProgressState(0.2, true);
    const down = reduceDualProgress(start, {
      kind: "user_scroll",
      progress: 0.6,
    });
    const inFlight = reduceDualProgress(down.state, {
      kind: "write_started",
      target: 0.6,
    });
    const findJump = reduceDualProgress(inFlight.state, {
      kind: "programmatic_scroll",
      progress: 0.98,
    });
    const scrollUpDuringFlight = reduceDualProgress(findJump.state, {
      kind: "user_scroll",
      progress: 0.9413,
    });
    expect(scrollUpDuringFlight.state.currentProgress).toBe(0.9413);
    expect(scrollUpDuringFlight.state.savedProgress).toBe(0.6);
    expect(scrollUpDuringFlight.state.pendingTarget).toBeNull();
    expect(scrollUpDuringFlight.flushMode).toBe("none");

    const settled = reduceDualProgress(scrollUpDuringFlight.state, {
      kind: "write_succeeded",
      target: 0.6,
    });
    expect(settled.state.savedProgress).toBe(0.6);
    expect(settled.state.persistedProgress).toBe(0.6);
    expect(settled.flushMode).toBe("none");

    const scrollUpAfterSettle = reduceDualProgress(settled.state, {
      kind: "user_scroll",
      progress: 0.9,
    });
    expect(scrollUpAfterSettle.state.currentProgress).toBe(0.9);
    expect(scrollUpAfterSettle.state.savedProgress).toBe(0.6);
    expect(scrollUpAfterSettle.state.pendingTarget).toBeNull();
    expect(scrollUpAfterSettle.flushMode).toBe("none");

    const sameRoundedStep = reduceDualProgress(scrollUpAfterSettle.state, {
      kind: "user_scroll",
      progress: 0.9,
    });
    expect(sameRoundedStep.state.savedProgress).toBe(0.6);
    expect(sameRoundedStep.state.pendingTarget).toBeNull();
    expect(sameRoundedStep.flushMode).toBe("none");

    const findEnd = reduceDualProgress(settled.state, {
      kind: "programmatic_scroll",
      progress: 1,
    });
    const clampedAtEnd = reduceDualProgress(findEnd.state, {
      kind: "user_scroll",
      progress: 1,
    });
    expect(clampedAtEnd.state.savedProgress).toBe(0.6);
    expect(clampedAtEnd.state.pendingTarget).toBeNull();
    expect(clampedAtEnd.flushMode).toBe("none");
  });

  test("persists single-step 0.9999 to 1 endpoint write and exact 0.01 passive steps without float drift", () => {
    const nearEnd = createInitialDualProgressState(0.9999, true);
    const toEnd = reduceDualProgress(nearEnd, {
      kind: "user_scroll",
      progress: 1,
    });
    expect(toEnd.state.savedProgress).toBe(1);
    expect(toEnd.state.pendingTarget).toBe(1);
    expect(toEnd.flushMode).toBe("debounced");

    const nearStart = createInitialDualProgressState(0.0001, true);
    const upZero = reduceDualProgress(nearStart, {
      kind: "user_scroll",
      progress: 0,
    });
    const setZero = reduceDualProgress(upZero.state, {
      kind: "explicit_resume",
      progress: 0,
    });
    expect(setZero.state.pendingTarget).toBe(0);
    expect(setZero.flushMode).toBe("immediate");

    const passiveBase = createInitialDualProgressState(0.29, true);
    const passiveStep = reduceDualProgress(passiveBase, {
      kind: "user_scroll",
      progress: 0.3,
    });
    expect(passiveStep.state.pendingTarget).toBe(0.3);
    expect(passiveStep.flushMode).toBe("debounced");
  });

  test("rounds display percents from integer storage steps so five-point half-percent gaps stay diverged", () => {
    expect(toProgressPercent(0.565)).toBe(57);
    expect(toProgressPercent(0.515)).toBe(52);
    expect(toProgressPercent(0.145)).toBe(15);
    expect(toProgressPercent(0.285)).toBe(29);

    const halfPercentGap = reduceDualProgress(
      createInitialDualProgressState(0.565, true),
      {
        kind: "user_scroll",
        progress: 0.515,
      },
    ).state;
    expect(isResumeDiverged(halfPercentGap)).toBe(true);
    expect(canMoveResumeHere(halfPercentGap)).toBe(true);

    for (let step = 0; step <= 9_500; step += 1) {
      const low = step / 10_000;
      const high = (step + 500) / 10_000;
      expect(toProgressPercent(high) - toProgressPercent(low)).toBe(5);
      const state = {
        ...createInitialDualProgressState(high, true),
        currentProgress: low,
      };
      expect(isResumeDiverged(state)).toBe(true);
      expect(canMoveResumeHere(state)).toBe(true);
    }
  });
});

describe("Typography visible-block anchoring [criterion:TYPO-ANCHOR-1]", () => {
  function makeRect(top: number, height: number): DOMRect {
    return {
      top,
      bottom: top + height,
      height,
      left: 0,
      right: 600,
      width: 600,
      x: 0,
      y: top,
      toJSON: () => ({}),
    };
  }

  function makeProseWithBlocks(
    blocks: readonly {
      readonly id: string;
      readonly top: number;
      readonly height: number;
    }[],
  ): HTMLElement {
    const root = document.createElement("div");
    for (const block of blocks) {
      const el = document.createElement("p");
      el.setAttribute("data-reader-block-id", block.id);
      el.getBoundingClientRect = () => makeRect(block.top, block.height);
      root.appendChild(el);
    }
    return root;
  }

  test("captures standard visible block below dock and computes exact reflow delta", () => {
    const prose = makeProseWithBlocks([
      { id: "block-0", top: -120, height: 80 },
      { id: "block-1", top: 100, height: 90 },
    ]);
    const anchor = captureTopVisibleBlockAnchor(prose, 80, 400);
    expect(anchor).toEqual({
      blockId: "block-1",
      offsetFromViewportTop: 100,
      visibleFraction: 0,
    });

    const block1 = prose.querySelector('[data-reader-block-id="block-1"]');
    if (block1 instanceof HTMLElement) {
      block1.getBoundingClientRect = () => makeRect(172, 120);
    }
    if (anchor === null) {
      throw new Error("Expected non-null anchor");
    }
    expect(computeBlockAnchorScrollDelta(prose, anchor, 80)).toBe(72);
  });

  test("tracks fractional offset inside a tall block spanning the dock bottom edge", () => {
    const prose = makeProseWithBlocks([
      { id: "block-tall", top: -420, height: 1000 },
    ]);
    const anchor = captureTopVisibleBlockAnchor(prose, 80, 500);
    expect(anchor).toEqual({
      blockId: "block-tall",
      offsetFromViewportTop: 80,
      visibleFraction: 0.5,
    });

    const tall = prose.querySelector('[data-reader-block-id="block-tall"]');
    if (tall instanceof HTMLElement) {
      tall.getBoundingClientRect = () => makeRect(-420, 1400);
    }
    if (anchor === null) {
      throw new Error("Expected non-null anchor");
    }
    expect(computeBlockAnchorScrollDelta(prose, anchor, 80)).toBe(200);
  });

  test("returns null at top of document or when prose has no blocks", () => {
    const prose = makeProseWithBlocks([
      { id: "block-0", top: 120, height: 80 },
    ]);
    expect(captureTopVisibleBlockAnchor(prose, 80, 0)).toBeNull();
    expect(
      captureTopVisibleBlockAnchor(document.createElement("div"), 80, 300),
    ).toBeNull();
  });

  test("encodes and restores canonical UTF-16 passage progress compatible with mobile Readers on uneven layouts", () => {
    const shortParagraph = "A short field note.";
    const longParagraph =
      "Reading at a different screen width changes how many lines a paragraph occupies. "
        .repeat(8)
        .trim();
    const markdown = [
      ...Array.from({ length: 150 }, () => shortParagraph),
      ...Array.from({ length: 28 }, () => longParagraph),
    ].join("\n\n");
    const projection = projectMarkdownToReaderText(markdown);

    let scrollY = 0;
    const blockMetrics: {
      readonly id: string;
      readonly docTop: number;
      readonly height: number;
    }[] = [];
    let cursorY = 0;
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height = i < 150 ? 42.6 : 467.75;
      blockMetrics.push({ id: block.id, docTop: cursorY, height });
      cursorY += height;
    }
    const contentHeight = Math.round(cursorY);
    const viewportHeight = 667;
    const anchorTopY = 12;

    const prose = document.createElement("div");
    for (const metric of blockMetrics) {
      const el = document.createElement("p");
      el.setAttribute("data-reader-block-id", metric.id);
      el.getBoundingClientRect = () =>
        makeRect(metric.docTop - scrollY, metric.height);
      prose.appendChild(el);
    }

    const block150 = projection.blocks[150];
    const block150Metric = blockMetrics[150];
    if (block150 === undefined || block150Metric === undefined) {
      throw new Error("Expected block 150");
    }
    const mobileBookmark = clampReadingProgress(
      block150.startOffset / projection.plainText.length,
    );
    expect(mobileBookmark).toBeCloseTo(0.1477, 3);

    const restoredScrollY = computePassageTargetScrollY({
      contentEl: prose,
      projection,
      progress: mobileBookmark,
      scrollY,
      contentTop: 0,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(restoredScrollY).toBe(
      Math.round(block150Metric.docTop - anchorTopY),
    );

    scrollY = restoredScrollY ?? 0;
    const measuredFromWeb = computePassageScrollProgress({
      contentEl: prose,
      projection,
      scrollTop: scrollY,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(measuredFromWeb).toBe(mobileBookmark);

    const imageOnlyFallback = computePassageTargetScrollY({
      contentEl: document.createElement("div"),
      projection: projectMarkdownToReaderText(""),
      progress: 0.5,
      scrollY: 0,
      contentTop: 0,
      contentHeight: 2667,
      viewportHeight: 667,
      anchorTopY: 12,
    });
    expect(imageOnlyFallback).toBe(1000);

    const unmeasuredProse = document.createElement("div");
    for (const block of projection.blocks.slice(0, 3)) {
      const el = document.createElement("p");
      el.setAttribute("data-reader-block-id", block.id);
      unmeasuredProse.appendChild(el);
    }
    expect(
      computePassageTargetScrollY({
        contentEl: unmeasuredProse,
        projection,
        progress: 0.2,
        scrollY: 0,
        contentTop: 0,
        contentHeight: 2000,
        viewportHeight: 1000,
        anchorTopY: 140,
      }),
    ).toBe(200);
  });

  test("preserves legacy pixel-fraction web bookmarks while restoring UTF-16 passage bookmarks at the exact same block", () => {
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );

    const contentTop = 428;
    const viewportHeight = 800;
    const anchorTopY = 140;
    let cursorY = 0;
    const blockMetrics: {
      readonly id: string;
      readonly docTop: number;
      readonly height: number;
    }[] = [];
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height = i < 150 ? 44 : 210;
      blockMetrics.push({ id: block.id, docTop: contentTop + cursorY, height });
      cursorY += height;
    }
    const contentHeight = cursorY;
    const scrollable = contentHeight - viewportHeight;
    const block150Metric = blockMetrics[150];
    const block150 = projection.blocks[150];
    if (block150Metric === undefined || block150 === undefined) {
      throw new Error("Expected block 150");
    }

    const legacyScrollYAtBlock150 = Math.round(
      block150Metric.docTop - anchorTopY,
    );
    const legacyScrollProgress =
      Math.round(
        ((legacyScrollYAtBlock150 - contentTop) / scrollable) * 10_000,
      ) / 10_000;
    const utf16Progress = clampReadingProgress(
      block150.startOffset / projection.plainText.length,
    );

    const prose = document.createElement("div");
    for (const metric of blockMetrics) {
      const el = document.createElement("p");
      el.setAttribute("data-reader-block-id", metric.id);
      el.getBoundingClientRect = () => makeRect(metric.docTop, metric.height);
      prose.appendChild(el);
    }

    const restoredLegacyScrollY = computePassageTargetScrollY({
      contentEl: prose,
      projection,
      progress: legacyScrollProgress,
      progressUnit: "scroll",
      scrollY: 0,
      contentTop,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(restoredLegacyScrollY).toBe(legacyScrollYAtBlock150);

    const restoredUtf16ScrollY = computePassageTargetScrollY({
      contentEl: prose,
      projection,
      progress: utf16Progress,
      progressUnit: "utf16",
      scrollY: 0,
      contentTop,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(restoredUtf16ScrollY).toBe(legacyScrollYAtBlock150);
  });

  test("measures the visible block beneath the sticky dock even when prose top stays positive below viewport top", () => {
    const paragraphs = Array.from(
      { length: 40 },
      (_, idx) =>
        `Paragraph ${String(idx + 1)} beneath the sticky dock header.`,
    );
    const projection = projectMarkdownToReaderText(paragraphs.join("\n\n"));

    const contentTop = 428;
    const anchorTopY = 140;
    const viewportHeight = 800;
    const blockHeight = 44;
    const scrollY = 420;
    const contentHeight = projection.blocks.length * blockHeight;

    const prose = document.createElement("div");
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const el = document.createElement("p");
      el.setAttribute("data-reader-block-id", block.id);
      const docTop = contentTop + i * blockHeight;
      el.getBoundingClientRect = () => makeRect(docTop - scrollY, blockHeight);
      prose.appendChild(el);
    }

    const block3 = projection.blocks[3];
    if (block3 === undefined) throw new Error("Expected block 3");
    const expectedProgress = clampReadingProgress(
      block3.startOffset / projection.plainText.length,
    );
    expect(expectedProgress).toBeGreaterThan(0);

    const measured = computePassageScrollProgress({
      contentEl: prose,
      projection,
      scrollTop: scrollY - contentTop,
      scrollY,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(measured).toBe(expectedProgress);

    const restored = computePassageTargetScrollY({
      contentEl: prose,
      projection,
      progress: expectedProgress,
      progressUnit: "utf16",
      scrollY,
      contentTop,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(restored).toBe(scrollY);

    expect(
      computePassageScrollProgress({
        contentEl: prose,
        projection,
        scrollTop: -contentTop,
        scrollY: 0,
        contentHeight,
        viewportHeight,
        anchorTopY,
      }),
    ).toBe(0);
  });

  test("converts a legacy web scroll target accurately even when browser reload restores a deeper scrollY", () => {
    const shortParagraphs = Array.from(
      { length: 150 },
      (_, idx) => `Short note ${String(idx + 1)}.`,
    );
    const longParagraphs = Array.from(
      { length: 28 },
      (_, idx) =>
        `Long analysis section ${String(idx + 1)} ` +
        "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
          10,
        ),
    );
    const projection = projectMarkdownToReaderText(
      [...shortParagraphs, ...longParagraphs].join("\n\n"),
    );

    const contentTop = 428;
    const viewportHeight = 800;
    const anchorTopY = 140;
    const restoredBrowserScrollY = 9_900;
    let cursorY = 0;
    const blockMetrics: {
      readonly id: string;
      readonly docTop: number;
      readonly height: number;
    }[] = [];
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const height = i < 150 ? 44 : 210;
      blockMetrics.push({ id: block.id, docTop: contentTop + cursorY, height });
      cursorY += height;
    }
    const contentHeight = cursorY;
    const block150Metric = blockMetrics[150];
    const block150 = projection.blocks[150];
    if (block150Metric === undefined || block150 === undefined) {
      throw new Error("Expected block 150");
    }

    const targetScrollYAtBlock150 = Math.round(
      block150Metric.docTop - anchorTopY,
    );
    const expectedUtf16 = clampReadingProgress(
      block150.startOffset / projection.plainText.length,
    );

    const prose = document.createElement("div");
    for (const metric of blockMetrics) {
      const el = document.createElement("p");
      el.setAttribute("data-reader-block-id", metric.id);
      el.getBoundingClientRect = () =>
        makeRect(metric.docTop - restoredBrowserScrollY, metric.height);
      prose.appendChild(el);
    }

    const converted = measurePassageProgressAtTargetScrollY({
      contentEl: prose,
      projection,
      targetScrollY: targetScrollYAtBlock150,
      currentScrollY: restoredBrowserScrollY,
      contentTop,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(converted).toBe(expectedUtf16);
  });

  test("reserves completed progress 1 until trailing standalone media below the last prose block is passed", () => {
    const projection = projectMarkdownToReaderText(
      "Opening note.\n\nClosing note before trailing gallery.",
    );
    const contentTop = 0;
    const viewportHeight = 800;
    const contentHeight = 3_200;
    const anchorTopY = 140;
    let scrollY = 500;

    const prose = document.createElement("div");
    const tops = [40, 220];
    const heights = [120, 140];
    for (let i = 0; i < projection.blocks.length; i += 1) {
      const block = projection.blocks[i];
      if (block === undefined) continue;
      const el = document.createElement("p");
      el.setAttribute("data-reader-block-id", block.id);
      const docTop = tops[i] ?? 0;
      const height = heights[i] ?? 100;
      el.getBoundingClientRect = () => makeRect(docTop - scrollY, height);
      prose.appendChild(el);
    }

    const midGalleryProgress = computePassageScrollProgress({
      contentEl: prose,
      projection,
      scrollTop: scrollY,
      scrollY,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(midGalleryProgress).not.toBeNull();
    expect(midGalleryProgress ?? 1).toBeLessThan(1);

    const restoredScrollY = computePassageTargetScrollY({
      contentEl: prose,
      projection,
      progress: midGalleryProgress ?? 0,
      progressUnit: "utf16",
      scrollY: 0,
      contentTop,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(restoredScrollY).not.toBeNull();
    expect(restoredScrollY ?? contentHeight).toBeLessThan(
      contentHeight - viewportHeight,
    );

    scrollY = contentHeight - viewportHeight;
    const bottomProgress = computePassageScrollProgress({
      contentEl: prose,
      projection,
      scrollTop: scrollY,
      scrollY,
      contentHeight,
      viewportHeight,
      anchorTopY,
    });
    expect(bottomProgress).toBe(1);
  });
});
