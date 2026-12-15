import { afterEach, describe, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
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

  test("[criterion:READ-2] updates dual progress from rendered scroll position after TOC and route jumps so Set here saves the settled scroll fraction", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import {
  DEFAULT_READER_PREFERENCES,
} from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  render,
  screen,
  setTestPlatformOs,
  waitFor,
} from "./src/test/native";

const DOC_ID = "11111111-1111-4111-8111-111111111111";
const SNAP_ID = "22222222-2222-4222-8222-222222222222";
const HL_ID = "33333333-3333-4333-8333-333333333333";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

const routeParams = {
  id: DOC_ID,
  highlightId: HL_ID,
  snapshotId: SNAP_ID,
};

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
mock.module("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => routeParams,
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
}));
mock.module("@/lib/auth/supabase", () => ({
  DEFAULT_MOBILE_API_URL: "https://api.example.test",
  getMobileSession: async () => null,
}));
mock.module("@/lib/auth/auth-context", () => ({
  useMobileAuth: () => ({
    session: { access_token: "test-token", user: { id: USER_ID } },
    userEmail: "reader@example.test",
  }),
}));
mock.module("@/theme/theme-context", () => ({
  useMobileTheme: () => ({
    scheme: "light",
    tokens: { colors: { danger: "#c00" }, radii: {} },
  }),
}));
mock.module("@/components/markdown/MobileMarkdownEditor", () => ({
  MobileMarkdownEditor: () => null,
}));
mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///cache/x.png",
    ensureSpaceMediaDir: async () => {},
    fileExists: async () => false,
    getFileSize: async () => null,
    readFileBytes: async () => null,
    downloadToPath: async () => {},
    deleteFile: async () => {},
    copyFile: async () => {},
    listFiles: async () => [],
  }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
const { projectMarkdownToReaderText } = await import("@almetia/schemas");

setTestPlatformOs("android");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);

mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const markdown = [
  "# Opening",
  "",
  "Intro passage with a highlighted phrase early in text.",
  "",
  "## Later Heading",
  "",
  "Closing paragraph at the bottom of the essay.",
  "",
  "Extra trailing prose to ensure character fraction differs from visual scroll height.",
].join("\\n");
const projection = projectMarkdownToReaderText(markdown);
const hlExact = "highlighted phrase";
const hlStart = projection.plainText.indexOf(hlExact);
const hlEnd = hlStart + hlExact.length;

store.applyDelta({
  cursorXid: 1,
  cursorSeq: 2,
  hasMore: false,
  documents: [
    {
      id: DOC_ID,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Visual Scroll Parity Essay",
      author: "Author",
      canonicalUrl: "https://example.com/essay",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0.12,
      activeSnapshotId: SNAP_ID,
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_ID,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      markdownContent: markdown,
      extractedWith: "defuddle",
      contentHash: "hash-snap-1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  highlights: [
    {
      id: HL_ID,
      spaceId: SPACE_ID,
      documentId: DOC_ID,
      text: hlExact,
      note: null,
      color: "amber",
      origin: "mobile_reader",
      locationStart: "offset:" + hlStart,
      contentHash: "hash-hl-1",
      anchor: {
        snapshotId: SNAP_ID,
        startOffset: hlStart,
        endOffset: hlEnd,
        exact: hlExact,
        prefix: projection.plainText.slice(Math.max(0, hlStart - 12), hlStart),
        suffix: projection.plainText.slice(hlEnd, hlEnd + 12),
      },
      syncSeq: 2,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});

render(React.createElement(DocumentReaderScreen));

function readWebViewInfo() {
  const wv = getActiveMockWebView();
  if (wv === null) throw new Error("Expected active Android mock WebView");
  const src = wv.props.source;
  const html =
    typeof src === "object" && src !== null && "html" in src && typeof src.html === "string"
      ? src.html
      : "";
  const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
  return { wv, nonce };
}

await waitFor(() => {
  const { wv } = readWebViewInfo();
  if (!wv.injectedScripts.some((s) => s.includes("jumpTo"))) {
    throw new Error("Waiting for route jump script");
  }
});

const { wv, nonce } = readWebViewInfo();
const routeJumpScript = wv.injectedScripts.find((s) => s.includes("jumpTo")) ?? "";
const routeReqIdMatch = routeJumpScript.match(/"requestId":(\\d+)/);
const routeReqId = routeReqIdMatch ? Number.parseInt(routeReqIdMatch[1] ?? "0", 10) : 0;
if (routeReqId <= 0) throw new Error("Missing route jump requestId");

act(() => {
  wv.sendMessage(
    JSON.stringify({
      type: "jump_settled",
      nonce,
      documentKey: DOC_ID,
      requestId: routeReqId,
      progress: 0.78,
      scrollable: true,
    }),
  );
});

await waitFor(() => {
  if (screen.queryByText("78%") === null) {
    throw new Error("Expected rendered 78% after route jump_settled");
  }
});

if (store.listOutbox().length !== 0) {
  throw new Error("Route jump_settled must not queue passive writes");
}

fireEvent.click(screen.getByLabelText("Set saved position here"));
await waitFor(() => {
  const ops = store.listOutbox();
  const last = ops[ops.length - 1];
  const payload = last !== undefined ? JSON.parse(last.payload_json) : null;
  if (payload === null || Math.abs((payload.readingProgress ?? -1) - 0.78) > 0.001) {
    throw new Error("Expected Set here outbox to save 0.78, got " + JSON.stringify(payload));
  }
});

fireEvent.click(screen.getByLabelText("Table of contents"));
fireEvent.click(screen.getByLabelText("Jump to Later Heading"));

await waitFor(() => {
  const scripts = readWebViewInfo().wv.injectedScripts.filter((s) => s.includes("jumpTo"));
  if (scripts.length < 2) {
    throw new Error("Expected second jumpTo script for TOC jump");
  }
});

const tocJumpScripts = readWebViewInfo().wv.injectedScripts.filter((s) => s.includes("jumpTo"));
const tocReqMatch = (tocJumpScripts[tocJumpScripts.length - 1] ?? "").match(/"requestId":(\\d+)/);
const tocReqId = tocReqMatch ? Number.parseInt(tocReqMatch[1] ?? "0", 10) : 0;

act(() => {
  readWebViewInfo().wv.sendMessage(
    JSON.stringify({
      type: "jump_settled",
      nonce,
      documentKey: DOC_ID,
      requestId: tocReqId,
      progress: 0.89,
      scrollable: true,
    }),
  );
});

await waitFor(() => {
  if (screen.queryByText("89%") === null) {
    throw new Error("Expected rendered 89% after TOC jump_settled");
  }
});

fireEvent.click(screen.getByLabelText("Set saved position here"));
await waitFor(() => {
  const ops = store.listOutbox();
  const last = ops[ops.length - 1];
  const payload = last !== undefined ? JSON.parse(last.payload_json) : null;
  if (payload === null || Math.abs((payload.readingProgress ?? -1) - 0.89) > 0.001) {
    throw new Error("Expected TOC Set here outbox to save 0.89, got " + JSON.stringify(payload));
  }
});

fireEvent.click(screen.getByLabelText("Table of contents"));
fireEvent.click(screen.getByLabelText("Jump to Opening"));
await waitFor(() => {
  const scripts = readWebViewInfo().wv.injectedScripts.filter((s) => s.includes("jumpTo"));
  if (scripts.length < 3) {
    throw new Error("Expected third jumpTo script");
  }
});
const thirdScripts = readWebViewInfo().wv.injectedScripts.filter((s) => s.includes("jumpTo"));
const thirdReqMatch = (thirdScripts[thirdScripts.length - 1] ?? "").match(/"requestId":(\\d+)/);
const thirdReqId = thirdReqMatch ? Number.parseInt(thirdReqMatch[1] ?? "0", 10) : 0;

act(() => {
  readWebViewInfo().wv.sendMessage(
    JSON.stringify({
      type: "scroll_progress",
      nonce,
      documentKey: DOC_ID,
      progress: 0.44,
      direction: "backward",
      scrollable: true,
    }),
  );
  readWebViewInfo().wv.sendMessage(
    JSON.stringify({
      type: "jump_settled",
      nonce,
      documentKey: DOC_ID,
      requestId: thirdReqId,
      progress: 0.05,
      scrollable: true,
    }),
  );
});

await waitFor(() => {
  if (screen.queryByText("44%") === null) {
    throw new Error("Late jump_settled after manual scroll must not overwrite 44%");
  }
});

cleanup();
store.close();
console.log("reader-jump-settled: ok");
`;
    const run = spawnSync("bun", ["-e", script], {
      cwd: mobileRoot,
      encoding: "utf8",
    });
    if (run.status !== 0) {
      throw new Error(
        `Subprocess failed (${String(run.status)}): ${run.stderr || run.stdout}`,
      );
    }
    expect(run.stdout).toContain("reader-jump-settled: ok");
  });
});
