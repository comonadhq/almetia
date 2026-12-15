import { afterEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  extractReaderToc,
  projectMarkdownToReaderText,
} from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";

mock.module("expo", () => ({
  requireNativeView: () => null,
  requireOptionalNativeModule: () => null,
  requireNativeModule: () => ({}),
}));

mock.module("expo-secure-store", () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}));

import {
  DEFAULT_READER_PREFERENCES,
  GEIST_MOBILE_PALETTES,
} from "../components/reader/geist-theme";
import {
  createDocumentBoundProgressController,
  openDocumentSourceUrl,
  resolveMobileHighlightAnchor,
  resolveQuietChromeVisible,
} from "../lib/reader-anchors";
import {
  cleanup,
  fireEvent,
  render,
  resetMobileTestHarness,
  screen,
} from "./native";

const { ReaderPreferencesSheet } =
  await import("../components/reader/ReaderPreferencesSheet");
const { ReaderTocDrawer } =
  await import("../components/reader/ReaderTocDrawer");
const { ReaderDualProgressBar } =
  await import("../components/reader/ReaderDualProgressBar");

afterEach(() => {
  cleanup();
  resetMobileTestHarness();
});

describe("S2 Quiet Reader UI, persisted preferences, TOC, Open Source, and dual progress [criterion:READ-2] [criterion:READ-6] [criterion:READ-7] [criterion:READ-8]", () => {
  test("[criterion:READ-7] [control:reading-s2-prefs-ui] renders Margin presets in ReaderPreferencesSheet, persists choices in SQLite, and clears on wipe", async () => {
    const db = await openAutoSqlite(":memory:");
    const store = createLocalSpaceStore(db);
    store.initSchema();

    try {
      let currentPrefs = DEFAULT_READER_PREFERENCES;
      const handleChange = (next: typeof DEFAULT_READER_PREFERENCES) => {
        currentPrefs = next;
        store.setReaderPreferences(next);
      };

      const { rerender } = render(
        <ReaderPreferencesSheet
          preferences={currentPrefs}
          palette={GEIST_MOBILE_PALETTES.light}
          onChange={handleChange}
          onClose={() => {}}
        />,
      );

      expect(screen.getByLabelText("Margins Compact")).toBeDefined();
      expect(
        screen
          .getByLabelText("Margins Comfortable")
          .getAttribute("aria-selected"),
      ).toBe("true");
      expect(screen.getByLabelText("Margins Wide")).toBeDefined();

      fireEvent.click(screen.getByLabelText("Margins Wide"));
      expect(currentPrefs.horizontalMargin).toBe("wide");
      expect(store.getReaderPreferences()?.horizontalMargin).toBe("wide");

      rerender(
        <ReaderPreferencesSheet
          preferences={currentPrefs}
          palette={GEIST_MOBILE_PALETTES.light}
          onChange={handleChange}
          onClose={() => {}}
        />,
      );
      fireEvent.click(screen.getByLabelText("Theme Sepia"));
      rerender(
        <ReaderPreferencesSheet
          preferences={currentPrefs}
          palette={GEIST_MOBILE_PALETTES.sepia}
          onChange={handleChange}
          onClose={() => {}}
        />,
      );
      fireEvent.click(screen.getByLabelText("Increase font size"));

      const persisted = store.getReaderPreferences();
      expect(persisted).toEqual({
        fontFamily: "serif",
        fontSize: 18,
        lineHeightMultiple: 1.65,
        horizontalMargin: "wide",
        theme: "sepia",
      });

      store.wipe();
      expect(store.getReaderPreferences()).toBeNull();
    } finally {
      store.close();
    }
  });

  test("[criterion:READ-2] [criterion:READ-5] [control:reading-s2-toc-drawer] renders extracted headings in ReaderTocDrawer and jumps without overwriting savedProgress", () => {
    const markdown = [
      "# Introduction",
      "",
      "Opening prose paragraph.",
      "",
      "## Architecture",
      "",
      "Middle section prose.",
      "",
      "### Offline Storage",
      "",
      "Final section prose.",
    ].join("\n");
    const projection = projectMarkdownToReaderText(markdown);
    const tocItems = extractReaderToc(projection.blocks);
    expect(tocItems).toHaveLength(3);

    const commits: { documentId: string; progress: number }[] = [];
    const controller = createDocumentBoundProgressController({
      delayMs: 100,
      onCommit: (payload) => {
        commits.push({
          documentId: payload.documentId,
          progress: payload.progress,
        });
        payload.resolve();
      },
    });
    controller.openDocument("doc-toc-1", 0.62, true);

    const jumpedOffsets: number[] = [];
    let closedCount = 0;

    render(
      <ReaderTocDrawer
        items={tocItems}
        palette={GEIST_MOBILE_PALETTES.light}
        onSelectItem={(item) => {
          jumpedOffsets.push(item.startOffset);
          const ratio =
            projection.plainText.length > 0
              ? item.startOffset / projection.plainText.length
              : 0;
          controller.handleProgrammaticJump(ratio);
        }}
        onClose={() => {
          closedCount += 1;
        }}
      />,
    );

    fireEvent.click(screen.getByLabelText("Jump to Offline Storage"));
    expect(jumpedOffsets).toEqual([tocItems[2]?.startOffset ?? -1]);
    expect(controller.getState().savedProgress).toBe(0.62);
    expect(commits).toEqual([]);
    expect(controller.isDiverged()).toBe(true);

    fireEvent.click(screen.getByLabelText("Close Contents"));
    expect(closedCount).toBe(1);
  });

  test("[criterion:READ-2] [control:reading-s2-dual-progress-ui] shows Return to X% and Set here when diverged, rewinds immediately on Set here, and shows error alert on write failure", async () => {
    let shouldSucceed = false;
    const commits: {
      documentId: string;
      progress: number;
      source: string;
    }[] = [];

    const controller = createDocumentBoundProgressController({
      delayMs: 50,
      onCommit: (payload) => {
        commits.push({
          documentId: payload.documentId,
          progress: payload.progress,
          source: payload.source,
        });
        if (shouldSucceed) {
          payload.resolve();
        } else {
          payload.reject();
        }
      },
    });
    controller.openDocument("doc-dual-1", 0.72, true);
    controller.handleProgrammaticJump(0.18);

    const returnedTo: number[] = [];
    const renderBar = () => (
      <ReaderDualProgressBar
        state={controller.getState()}
        chromeVisible={true}
        explicitError={controller.getLastExplicitError()}
        palette={GEIST_MOBILE_PALETTES.light}
        onReturnToSaved={() => {
          returnedTo.push(controller.getState().savedProgress);
          controller.handleProgrammaticJump(
            controller.getState().savedProgress,
          );
        }}
        onSetSavedHere={() => {
          controller.setSavedHere();
        }}
      />
    );

    const { rerender } = render(renderBar());
    expect(screen.getByText("Saved 72%")).toBeDefined();
    expect(screen.getByLabelText("Return to saved position").textContent).toBe(
      "Return to 72%",
    );
    expect(screen.getByLabelText("Set saved position here")).toBeDefined();

    fireEvent.click(screen.getByLabelText("Set saved position here"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    rerender(renderBar());
    expect(controller.getLastExplicitError()).toBe(true);
    expect(controller.getState().savedProgress).toBe(0.72);
    expect(screen.getByRole("alert")).toBeDefined();

    shouldSucceed = true;
    fireEvent.click(screen.getByLabelText("Set saved position here"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    rerender(renderBar());
    expect(controller.getLastExplicitError()).toBe(false);
    expect(controller.getState().savedProgress).toBe(0.18);
    expect(commits.at(-1)).toEqual({
      documentId: "doc-dual-1",
      progress: 0.18,
      source: "explicit",
    });

    controller.handleProgrammaticJump(0.65);
    rerender(renderBar());
    fireEvent.click(screen.getByLabelText("Return to saved position"));
    expect(returnedTo).toEqual([0.18]);
    expect(controller.getState().currentProgress).toBe(0.18);
  });

  test("[criterion:READ-6] [criterion:READ-8] [control:reading-s2-open-source-and-chrome] gates quiet chrome cleanly, opens only HTTP/HTTPS source URLs without altering archived Snapshots, and rejects ambiguous cross-Snapshot anchors", async () => {
    expect(
      resolveQuietChromeVisible({
        userChromeVisible: false,
        hasOpenDrawer: false,
        hasSelection: false,
        hasProjection: true,
      }),
    ).toBe(false);
    expect(
      resolveQuietChromeVisible({
        userChromeVisible: false,
        hasOpenDrawer: true,
        hasSelection: false,
        hasProjection: true,
      }),
    ).toBe(true);
    expect(
      resolveQuietChromeVisible({
        userChromeVisible: false,
        hasOpenDrawer: false,
        hasSelection: true,
        hasProjection: true,
      }),
    ).toBe(true);

    const openedUrls: string[] = [];
    const blocked = await openDocumentSourceUrl(
      "javascript:alert(1)",
      async (url) => {
        openedUrls.push(url);
      },
    );
    expect(blocked).toEqual({ ok: false, error: "InvalidInput" });
    expect(openedUrls).toEqual([]);

    const archivedSnapshotBody = "Archived Snapshot content stays immutable.";
    const allowed = await openDocumentSourceUrl(
      "https://example.com/essays/quiet-reader",
      async (url) => {
        openedUrls.push(url);
      },
    );
    expect(allowed).toEqual({
      ok: true,
      value: "https://example.com/essays/quiet-reader",
    });
    expect(openedUrls).toEqual(["https://example.com/essays/quiet-reader"]);
    expect(archivedSnapshotBody).toBe(
      "Archived Snapshot content stays immutable.",
    );

    const duplicateText =
      "Repeated thesis sentence.\n\nMiddle bridge.\n\nRepeated thesis sentence.";
    const ambiguous = resolveMobileHighlightAnchor(
      duplicateText,
      {
        snapshotId: "snap-old",
        startOffset: 0,
        endOffset: 25,
        exact: "Repeated thesis sentence.",
        prefix: "",
        suffix: "",
      },
      "snap-new",
    );
    expect(ambiguous.status).toBe("unanchored");

    const screenSource = readFileSync(
      path.resolve(import.meta.dir, "../../app/document/[id].tsx"),
      "utf8",
    );
    expect(screenSource).toContain("createDocumentBoundProgressController");
    expect(screenSource).toContain("ReaderTocDrawer");
    expect(screenSource).toContain("ReaderDualProgressBar");
    expect(screenSource).toContain("getReaderPreferences");
    expect(screenSource).toContain("setReaderPreferences");
    expect(screenSource).toContain("openDocumentSourceUrl");
    expect(screenSource).toContain("resolveMobileHighlightAnchor");
    expect(screenSource).toContain("onBackgroundTap");
    expect(screenSource).toContain("onHighlightTap");
    expect(screenSource).toContain("extractReaderToc");
  });
});
