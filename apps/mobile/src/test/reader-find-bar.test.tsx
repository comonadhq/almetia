import { afterEach, describe, expect, mock, test } from "bun:test";

mock.module("expo", () => ({
  requireNativeView: () => null,
  requireOptionalNativeModule: () => null,
  requireNativeModule: () => ({}),
}));

import {
  describeAllReadingStates,
  describeReadingState,
  type MobileSurfaceTarget,
  READING_STATUS_STATES,
  resolveReadingSurfaceState,
} from "../lib/reading-states";
import {
  act,
  cleanup,
  fireEvent,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockViewLayout,
} from "./native";

const { GEIST_MOBILE_PALETTES } =
  await import("../components/reader/geist-theme");
const { ReaderFindBar } = await import("../components/reader/ReaderFindBar");

afterEach(() => {
  cleanup();
  resetMobileTestHarness();
});

describe("Shared mobile reading state map and mounted RN test harness [criterion:UX-1] [control:mobile-reading-states-and-harness]", () => {
  test("defines all six reading states consistently across phone, tablet, and Android targets", () => {
    expect(READING_STATUS_STATES).toEqual([
      "loading",
      "empty",
      "offline",
      "queued",
      "failed",
      "synced",
    ]);

    const targets: readonly MobileSurfaceTarget[] = [
      "phone",
      "tablet",
      "android",
    ];
    for (const target of targets) {
      const lightMap = describeAllReadingStates("light", target);
      const darkMap = describeAllReadingStates("dark", target);
      for (const state of READING_STATUS_STATES) {
        expect(lightMap[state].state).toBe(state);
        expect(darkMap[state].state).toBe(state);
        expect(lightMap[state].label).toBe(darkMap[state].label);
        expect(lightMap[state].accessibilityRole).toBe(
          darkMap[state].accessibilityRole,
        );
        expect(lightMap[state].supportsRetry).toBe(state === "failed");
      }
      expect(lightMap.failed.accessibilityRole).toBe("alert");
      expect(lightMap.failed.accessibilityLiveRegion).toBe("assertive");
      expect(lightMap.loading.accessibilityRole).toBe("progressbar");
    }

    const customDetail = describeReadingState("queued", {
      scheme: "dark",
      target: "android",
      detail: "2 captures waiting to sync.",
    });
    expect(customDetail.label).toBe("Queued");
    expect(customDetail.defaultMessage).toBe("2 captures waiting to sync.");
    expect(customDetail.tone).toBe("accent");
  });

  test("resolves reading surface state with deterministic failure, loading, queued, offline, empty, and synced precedence", () => {
    expect(
      resolveReadingSurfaceState({
        isLoading: true,
        isEmpty: true,
        isOffline: true,
        hasPendingWrites: true,
        hasFailure: true,
      }),
    ).toBe("failed");

    expect(
      resolveReadingSurfaceState({
        isLoading: true,
        isEmpty: true,
        isOffline: false,
        hasPendingWrites: false,
        hasFailure: false,
      }),
    ).toBe("loading");

    expect(
      resolveReadingSurfaceState({
        isLoading: false,
        isEmpty: false,
        isOffline: true,
        hasPendingWrites: true,
        hasFailure: false,
      }),
    ).toBe("queued");

    expect(
      resolveReadingSurfaceState({
        isLoading: false,
        isEmpty: false,
        isOffline: true,
        hasPendingWrites: false,
        hasFailure: false,
      }),
    ).toBe("offline");

    expect(
      resolveReadingSurfaceState({
        isLoading: false,
        isEmpty: true,
        isOffline: false,
        hasPendingWrites: false,
        hasFailure: false,
      }),
    ).toBe("empty");

    expect(
      resolveReadingSurfaceState({
        isLoading: false,
        isEmpty: false,
        isOffline: false,
        hasPendingWrites: false,
        hasFailure: false,
      }),
    ).toBe("synced");
  });

  test("mounts ReaderFindBar in jsdom, updates query text, guards disabled navigation buttons, and triggers prev, next, and close handlers", () => {
    const events: string[] = [];
    const { rerender } = render(
      <ReaderFindBar
        query=""
        matchCount={0}
        activeIndex={0}
        palette={GEIST_MOBILE_PALETTES.light}
        onChangeQuery={(next) => {
          events.push(`query:${next}`);
        }}
        onPrev={() => {
          events.push("prev");
        }}
        onNext={() => {
          events.push("next");
        }}
        onClose={() => {
          events.push("close");
        }}
      />,
    );

    const input = screen.getByLabelText("Find in Document");
    const prevButton = screen.getByLabelText("Previous match");
    const nextButton = screen.getByLabelText("Next match");
    const closeButton = screen.getByLabelText("Close Find bar");

    expect(screen.queryByText("0 matches")).toBeNull();
    expect(prevButton.getAttribute("aria-disabled")).toBe("true");
    expect(nextButton.getAttribute("aria-disabled")).toBe("true");

    fireEvent.click(prevButton);
    fireEvent.click(nextButton);
    expect(events).toEqual([]);

    fireEvent.change(input, { target: { value: "spaced" } });
    expect(events).toEqual(["query:spaced"]);

    rerender(
      <ReaderFindBar
        query="spaced"
        matchCount={0}
        activeIndex={0}
        palette={GEIST_MOBILE_PALETTES.light}
        onChangeQuery={(next) => {
          events.push(`query:${next}`);
        }}
        onPrev={() => {
          events.push("prev");
        }}
        onNext={() => {
          events.push("next");
        }}
        onClose={() => {
          events.push("close");
        }}
      />,
    );
    expect(screen.getByText("0 matches").textContent).toBe("0 matches");

    rerender(
      <ReaderFindBar
        query="spaced"
        matchCount={3}
        activeIndex={1}
        palette={GEIST_MOBILE_PALETTES.dark}
        onChangeQuery={(next) => {
          events.push(`query:${next}`);
        }}
        onPrev={() => {
          events.push("prev");
        }}
        onNext={() => {
          events.push("next");
        }}
        onClose={() => {
          events.push("close");
        }}
      />,
    );

    expect(screen.getByText("2 / 3").textContent).toBe("2 / 3");
    fireEvent.click(screen.getByLabelText("Previous match"));
    fireEvent.click(screen.getByLabelText("Next match"));
    fireEvent.click(closeButton);

    expect(events).toEqual(["query:spaced", "prev", "next", "close"]);
  });

  test("[criterion:CACHE-3] exposes media retry handler and accessible retry button on the native iOS ReaderSurface branch", async () => {
    const { setNativeReaderTextViewForTests } =
      await import("../../modules/almetia-reader-text/src");
    const { ReaderSurface } =
      await import("../components/reader/ReaderSurface");
    const { DEFAULT_READER_PREFERENCES } =
      await import("../components/reader/geist-theme");

    let capturedOnRetryMedia:
      | ((event: {
          readonly nativeEvent: { readonly mediaId: string };
        }) => void)
      | undefined;
    const StubNativeView = (props: {
      readonly onRetryMedia?: (event: {
        readonly nativeEvent: { readonly mediaId: string };
      }) => void;
    }) => {
      capturedOnRetryMedia = props.onRetryMedia;
      return null;
    };

    const retriedIds: string[] = [];
    setNativeReaderTextViewForTests(StubNativeView);
    try {
      render(
        <ReaderSurface
          documentKey="doc-native-retry"
          plainText="Article with diagram"
          blocks={[
            {
              id: "b1",
              kind: "paragraph",
              text: "Article with diagram",
              startOffset: 0,
              endOffset: 20,
            },
          ]}
          media={[
            {
              id: "slot-1",
              mediaId: "media-missing-1",
              anchorOffset: 20,
              alt: "System Diagram",
              placement: "block",
              localPath: null,
              width: 800,
              height: 450,
              state: "missing",
            },
          ]}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0}
          preferences={DEFAULT_READER_PREFERENCES}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onRetryMedia={(mediaId) => {
            retriedIds.push(mediaId);
          }}
        />,
      );

      expect(typeof capturedOnRetryMedia).toBe("function");
      capturedOnRetryMedia?.({
        nativeEvent: { mediaId: "media-missing-1" },
      });
      const retryButton = screen.getByLabelText(
        "Retry image download for System Diagram",
      );
      fireEvent.click(retryButton);
      expect(retriedIds).toEqual(["media-missing-1", "media-missing-1"]);
    } finally {
      setNativeReaderTextViewForTests(undefined);
    }
  });

  test("[criterion:CACHE-3] bounds the native iOS image retry bar inside a scrollable container when many images are uncached", async () => {
    const { setNativeReaderTextViewForTests } =
      await import("../../modules/almetia-reader-text/src");
    const { ReaderSurface } =
      await import("../components/reader/ReaderSurface");
    const { DEFAULT_READER_PREFERENCES } =
      await import("../components/reader/geist-theme");

    const StubNativeView = () => <div data-testid="stub-native-reader" />;
    const retriedIds: string[] = [];
    const missingMedia = Array.from({ length: 40 }, (_, index) => ({
      id: `slot-${index + 1}`,
      mediaId: `media-missing-${index + 1}`,
      anchorOffset: 20,
      alt: `Diagram ${index + 1}`,
      placement: "block" as const,
      localPath: null,
      width: 800,
      height: 450,
      state: "missing" as const,
    }));

    setNativeReaderTextViewForTests(StubNativeView);
    try {
      render(
        <ReaderSurface
          documentKey="doc-native-many-retries"
          plainText="Article with forty images"
          blocks={[
            {
              id: "b1",
              kind: "paragraph",
              text: "Article with forty images",
              startOffset: 0,
              endOffset: 25,
            },
          ]}
          media={missingMedia}
          highlights={[]}
          matches={[]}
          scrollRequest={null}
          initialProgress={0}
          preferences={DEFAULT_READER_PREFERENCES}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
          onRetryMedia={(mediaId) => {
            retriedIds.push(mediaId);
          }}
        />,
      );

      const retryBar = screen.getByTestId("native-reader-retry-bar");
      expect(retryBar.getAttribute("data-scrollview")).toBe("true");
      const maxHeight = Number(retryBar.getAttribute("data-max-height"));
      expect(maxHeight).toBeGreaterThan(0);
      expect(maxHeight).toBeLessThanOrEqual(160);
      expect(retryBar.getAttribute("data-flex-grow")).toBe("0");
      expect(retryBar.getAttribute("data-flex-shrink")).toBe("0");
      expect(screen.getByTestId("stub-native-reader")).toBeDefined();

      fireEvent.click(
        screen.getByLabelText("Retry image download for Diagram 1"),
      );
      fireEvent.click(
        screen.getByLabelText("Retry image download for Diagram 40"),
      );
      expect(retriedIds).toEqual(["media-missing-1", "media-missing-40"]);
    } finally {
      setNativeReaderTextViewForTests(undefined);
    }
  });

  test("[criterion:SEARCH-6] scrolls the Android fallback ReaderSurface to Highlight and Find jump offsets instead of staying at top", async () => {
    const { setNativeReaderTextViewForTests } =
      await import("../../modules/almetia-reader-text/src");
    const { ReaderSurface } =
      await import("../components/reader/ReaderSurface");
    const { DEFAULT_READER_PREFERENCES } =
      await import("../components/reader/geist-theme");

    setNativeReaderTextViewForTests(null);
    try {
      const blocks = [
        {
          id: "b1",
          kind: "paragraph" as const,
          text: "A".repeat(100),
          startOffset: 0,
          endOffset: 100,
        },
        {
          id: "b2",
          kind: "paragraph" as const,
          text: "B".repeat(100),
          startOffset: 102,
          endOffset: 202,
        },
      ];
      const plainText = `${"A".repeat(100)}\n\n${"B".repeat(100)}`;

      const { rerender } = render(
        <ReaderSurface
          documentKey="doc-android-jump"
          plainText={plainText}
          blocks={blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={{ offset: 180, requestId: 1 }}
          initialProgress={0}
          preferences={DEFAULT_READER_PREFERENCES}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
        />,
      );

      act(() => {
        triggerMockScrollViewLayout({ width: 390, height: 500 });
        triggerMockScrollViewContentSize(390, 5000);
      });

      const afterProportional = getRecordedScrollCalls();
      expect(afterProportional.length).toBeGreaterThan(0);
      expect(
        afterProportional[afterProportional.length - 1]?.y ?? 0,
      ).toBeGreaterThan(3500);

      act(() => {
        triggerMockViewLayout("reader-block-b1", { y: 16, height: 2200 });
        triggerMockViewLayout("reader-block-b2", { y: 2400, height: 1000 });
      });

      const afterBlockLayout = getRecordedScrollCalls();
      const exactY = afterBlockLayout[afterBlockLayout.length - 1]?.y ?? 0;
      expect(exactY).toBeGreaterThanOrEqual(2400);
      expect(exactY).toBeLessThanOrEqual(3400);

      rerender(
        <ReaderSurface
          documentKey="doc-android-jump"
          plainText={plainText}
          blocks={blocks}
          highlights={[]}
          matches={[]}
          scrollRequest={{ offset: 10, requestId: 2 }}
          initialProgress={0}
          preferences={DEFAULT_READER_PREFERENCES}
          palette={GEIST_MOBILE_PALETTES.light}
          onSelectionChange={() => {}}
          onHighlightAction={() => {}}
          onScrollProgress={() => {}}
        />,
      );

      const afterFindJump = getRecordedScrollCalls();
      const findY = afterFindJump[afterFindJump.length - 1]?.y ?? -1;
      expect(findY).toBeGreaterThanOrEqual(16);
      expect(findY).toBeLessThan(500);
    } finally {
      setNativeReaderTextViewForTests(undefined);
    }
  });
});
