import { describe, expect, test } from "bun:test";
import {
  canMoveResumeHere,
  clampReadingProgress,
  createInitialDualProgressState,
  EXPLICIT_PERSIST_EPSILON,
  isMeaningfulPersistDelta,
  isResumeDiverged,
  PASSIVE_PERSIST_DELTA,
  RESUME_DIVERGENCE_PERCENT_POINTS,
  reduceDualProgress,
  toProgressPercent,
} from "./index";

describe("shared dual reading progress [criterion:READ-1]", () => {
  test("exports dual-progress reducer and helpers from @almetia/schemas with zero DOM dependencies", () => {
    expect(RESUME_DIVERGENCE_PERCENT_POINTS).toBe(5);
    expect(PASSIVE_PERSIST_DELTA).toBe(0.01);
    expect(EXPLICIT_PERSIST_EPSILON).toBe(0.0001);
    expect(clampReadingProgress(Number.NaN)).toBe(0);
    expect(clampReadingProgress(1.5)).toBe(1);
    expect(clampReadingProgress(-0.25)).toBe(0);
    expect(toProgressPercent(0.505)).toBe(51);

    let state = createInitialDualProgressState(0.2, true);
    const jump = reduceDualProgress(state, {
      kind: "programmatic_scroll",
      progress: 0.72,
    });
    expect(jump.flushMode).toBe("none");
    expect(jump.state.currentProgress).toBe(0.72);
    expect(jump.state.savedProgress).toBe(0.2);
    expect(isResumeDiverged(jump.state)).toBe(true);
    expect(canMoveResumeHere(jump.state)).toBe(true);
    state = jump.state;

    const rewind = reduceDualProgress(state, {
      kind: "explicit_resume",
      progress: 0.1,
    });
    expect(rewind.flushMode).toBe("immediate");
    expect(rewind.state.savedProgress).toBe(0.1);
    expect(rewind.state.pendingSource).toBe("explicit");
    expect(isMeaningfulPersistDelta(0.1, 0.2, "explicit")).toBe(true);
  });
});
