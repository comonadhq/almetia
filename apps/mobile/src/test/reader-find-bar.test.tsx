import { afterEach, describe, expect, mock, test } from "bun:test";

mock.module("expo", () => ({
  requireNativeView: () => null,
  requireOptionalNativeModule: () => null,
}));
import { cleanup, fireEvent, render, screen } from "./native";
import {
  describeAllReadingStates,
  describeReadingState,
  READING_STATUS_STATES,
  resolveReadingSurfaceState,
  type MobileSurfaceTarget,
} from "../lib/reading-states";

const { GEIST_MOBILE_PALETTES } =
  await import("../components/reader/geist-theme");
const { ReaderFindBar } = await import("../components/reader/ReaderFindBar");

afterEach(() => {
  cleanup();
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
});
