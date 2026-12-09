import { describe, expect, test } from "bun:test";
import {
  MOBILE_TAB_DESCRIPTORS,
  MOBILE_TABS,
  rewriteMobileIncomingPath,
} from "./navigation";

describe("B13 mobile 5-tab navigation and deep-link redirects [control:b13-mobile-nav]", () => {
  test("defines the 5 canonical tabs in order [criterion:B13-NAV-1]", () => {
    expect(MOBILE_TABS).toEqual([
      "today",
      "inbox",
      "library",
      "review",
      "more",
    ]);
    expect(MOBILE_TAB_DESCRIPTORS.map((tab) => tab.title)).toEqual([
      "Today",
      "Inbox",
      "Library",
      "Review",
      "More",
    ]);
  });

  test("rewrites almetia://recall and /recall deep links to /review preserving widget query params [criterion:B13-THEME-1]", () => {
    expect(
      rewriteMobileIncomingPath(
        "almetia://recall?source=widget&subjectKind=highlight&subjectId=hl-1",
      ),
    ).toBe("/review?source=widget&subjectKind=highlight&subjectId=hl-1");
    expect(
      rewriteMobileIncomingPath("/recall?source=widget&subjectId=hl-2"),
    ).toBe("/review?source=widget&subjectId=hl-2");
    expect(rewriteMobileIncomingPath("/recall")).toBe("/review");
    expect(rewriteMobileIncomingPath("almetia://recall")).toBe("/review");
    expect(rewriteMobileIncomingPath("/brain")).toBe("/notes");
    expect(
      rewriteMobileIncomingPath(
        "almetia://share?dataUrl=almetiaShareKey",
        "almetiaShareKey",
      ),
    ).toBe("/share");
    expect(rewriteMobileIncomingPath("/document/abc")).toBe("/document/abc");
  });
});
