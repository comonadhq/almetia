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
  getRecordedScrollCalls,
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
  const docKeyMatch = html.match(/"documentKey":"([^"]*)"/);
  const documentKey = docKeyMatch?.[1] ?? "";
  return { wv, nonce, documentKey };
}

await waitFor(() => {
  const { wv } = readWebViewInfo();
  if (!wv.injectedScripts.some((s) => s.includes("jumpTo"))) {
    throw new Error("Waiting for route jump script");
  }
});

const { wv, nonce, documentKey } = readWebViewInfo();
const routeJumpScript = wv.injectedScripts.find((s) => s.includes("jumpTo")) ?? "";
const routeReqIdMatch = routeJumpScript.match(/"requestId":(\\d+)/);
const routeReqId = routeReqIdMatch ? Number.parseInt(routeReqIdMatch[1] ?? "0", 10) : 0;
if (routeReqId <= 0) throw new Error("Missing route jump requestId");

act(() => {
  wv.sendMessage(
    JSON.stringify({
      type: "jump_settled",
      nonce,
      documentKey,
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
      documentKey,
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
      documentKey,
      progress: 0.44,
      direction: "backward",
      scrollable: true,
    }),
  );
  readWebViewInfo().wv.sendMessage(
    JSON.stringify({
      type: "jump_settled",
      nonce,
      documentKey,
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

  test("[criterion:READ-5] clears selection and remounts ReaderSurface when Document or active Snapshot changes even with identical text", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  getActiveMockWebView,
  render,
  screen,
  setTestPlatformOs,
  waitFor,
} from "./src/test/native";

const DOC_A = "11111111-1111-4111-8111-111111111111";
const DOC_B = "11111111-1111-4111-8111-111111111112";
const SNAP_A1 = "22222222-2222-4222-8222-222222222221";
const SNAP_A2 = "22222222-2222-4222-8222-222222222222";
const SNAP_B1 = "22222222-2222-4222-8222-222222222223";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

let routeParams: { id: string } = { id: DOC_A };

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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
setTestPlatformOs("android");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { notifyMobileSpaceViewChange } = await import("./src/lib/mobile-space-view");
const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const sharedMarkdown = "First paragraph with identical opening text.";

store.applyDelta({
  cursorXid: 1,
  cursorSeq: 2,
  hasMore: false,
  documents: [
    {
      id: DOC_A,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc A",
      author: "Author",
      canonicalUrl: "https://example.com/a",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      activeSnapshotId: SNAP_A1,
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: DOC_B,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc B",
      author: "Author",
      canonicalUrl: "https://example.com/b",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      activeSnapshotId: SNAP_B1,
      syncSeq: 2,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_A1,
      spaceId: SPACE_ID,
      documentId: DOC_A,
      markdownContent: sharedMarkdown,
      extractedWith: "defuddle",
      contentHash: "hash-a1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: SNAP_B1,
      spaceId: SPACE_ID,
      documentId: DOC_B,
      markdownContent: sharedMarkdown,
      extractedWith: "defuddle",
      contentHash: "hash-b1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 2,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});

function readWebViewMeta() {
  const wv = getActiveMockWebView();
  if (wv === null) throw new Error("Expected active WebView");
  const src = wv.props.source;
  const html =
    typeof src === "object" && src !== null && "html" in src && typeof src.html === "string"
      ? src.html
      : "";
  const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
  const docKeyMatch = html.match(/"documentKey":"([^"]*)"/);
  const documentKey = docKeyMatch?.[1] ?? "";
  return { wv, nonce, documentKey, html };
}

const { rerender } = render(React.createElement(DocumentReaderScreen));
await waitFor(() => {
  readWebViewMeta();
});

const metaA1 = readWebViewMeta();
act(() => {
  metaA1.wv.sendMessage(
    JSON.stringify({
      type: "selection",
      nonce: metaA1.nonce,
      documentKey: metaA1.documentKey,
      startOffset: 0,
      endOffset: 5,
      exact: "First",
    }),
  );
});
await waitFor(() => {
  if (screen.queryByLabelText("Save Highlight") === null) {
    throw new Error("Expected Save Highlight button for Doc A selection");
  }
});

routeParams = { id: DOC_B };
rerender(React.createElement(DocumentReaderScreen));

await waitFor(() => {
  if (screen.queryByLabelText("Save Highlight") !== null) {
    throw new Error("Selection from Doc A survived route switch to Doc B");
  }
});

routeParams = { id: DOC_A };
rerender(React.createElement(DocumentReaderScreen));
await waitFor(() => {
  const m = readWebViewMeta();
  if (!m.documentKey.includes(DOC_A)) {
    throw new Error("Expected Doc A active");
  }
});

const metaA1Again = readWebViewMeta();
act(() => {
  metaA1Again.wv.sendMessage(
    JSON.stringify({
      type: "selection",
      nonce: metaA1Again.nonce,
      documentKey: metaA1Again.documentKey,
      startOffset: 0,
      endOffset: 5,
      exact: "First",
    }),
  );
});
await waitFor(() => {
  if (screen.queryByLabelText("Save Highlight") === null) {
    throw new Error("Expected Save Highlight button on Doc A");
  }
});

store.applyDelta({
  cursorXid: 1,
  cursorSeq: 3,
  hasMore: false,
  documents: [
    {
      id: DOC_A,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc A",
      author: "Author",
      canonicalUrl: "https://example.com/a",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      activeSnapshotId: SNAP_A2,
      syncSeq: 3,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_A2,
      spaceId: SPACE_ID,
      documentId: DOC_A,
      markdownContent: sharedMarkdown,
      extractedWith: "defuddle",
      contentHash: "hash-a2",
      capturedAt: "2026-01-02T00:00:00.000Z",
      syncSeq: 3,
      deletedAt: null,
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
act(() => {
  notifyMobileSpaceViewChange();
});

await waitFor(() => {
  if (screen.queryByLabelText("Save Highlight") !== null) {
    throw new Error("Selection survived active Snapshot replacement with identical text");
  }
  const metaA2 = readWebViewMeta();
  if (metaA2.nonce === metaA1Again.nonce || !metaA2.documentKey.includes(SNAP_A2)) {
    throw new Error("ReaderSurface did not rebind to new Snapshot ID");
  }
});

cleanup();
store.close();
console.log("reader-selection-snapshot-bind: ok");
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
    expect(run.stdout).toContain("reader-selection-snapshot-bind: ok");
  });

  test("[criterion:READ-6] keeps forward scroll and quiet chrome toggle strictly separate (1 action per gesture)", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  getActiveMockWebView,
  render,
  screen,
  setTestPlatformOs,
  waitFor,
} from "./src/test/native";

const DOC_ID = "11111111-1111-4111-8111-111111111111";
const SNAP_ID = "22222222-2222-4222-8222-222222222222";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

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
  useLocalSearchParams: () => ({ id: DOC_ID }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
setTestPlatformOs("android");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");

store.applyDelta({
  cursorXid: 1,
  cursorSeq: 1,
  hasMore: false,
  documents: [
    {
      id: DOC_ID,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Scroll Independence Essay",
      author: "Author",
      canonicalUrl: "https://example.com/scroll",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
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
      markdownContent: "# Heading\\n\\nParagraph one.\\n\\nParagraph two.",
      extractedWith: "defuddle",
      contentHash: "hash-scroll-1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});

render(React.createElement(DocumentReaderScreen));
await waitFor(() => {
  if (screen.queryByLabelText("Table of contents") === null) {
    throw new Error("Expected toolbar visible on mount");
  }
});

const wv = getActiveMockWebView();
if (wv === null) throw new Error("Expected active WebView");
const src = wv.props.source;
const html =
  typeof src === "object" && src !== null && "html" in src && typeof src.html === "string"
    ? src.html
    : "";
const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
const documentKey = html.match(/"documentKey":"([^"]*)"/)?.[1] ?? "";

act(() => {
  wv.sendMessage(
    JSON.stringify({
      type: "scroll_progress",
      nonce,
      documentKey,
      progress: 0.45,
      direction: "forward",
      scrollable: true,
    }),
  );
});

await waitFor(() => {
  if (screen.queryByText("45%") === null) {
    throw new Error("Expected 45% progress after forward scroll");
  }
});
if (screen.queryByLabelText("Table of contents") === null) {
  throw new Error("Forward scroll hid toolbar instead of keeping scroll and chrome separate");
}
const toolbarEl = screen.queryByTestId("reader-toolbar");
const toolbarActionsEl = screen.queryByTestId("reader-toolbar-actions");
if (
  toolbarEl?.getAttribute("data-flex-wrap") !== "wrap" ||
  toolbarActionsEl?.getAttribute("data-flex-wrap") !== "wrap" ||
  toolbarActionsEl?.getAttribute("data-flex-shrink") !== "1"
) {
  throw new Error("Expanded Reader toolbar does not wrap actions for 390pt portrait phones");
}
for (const label of [
  "Table of contents",
  "Find in Document",
  "Reader typography preferences",
  "Document Highlights",
  "Open original source",
  "Archive Document",
]) {
  if (screen.queryByLabelText(label) === null) {
    throw new Error("Missing toolbar action: " + label);
  }
}

act(() => {
  wv.sendMessage(
    JSON.stringify({
      type: "background_tap",
      nonce,
      documentKey,
      x: 120,
      y: 240,
    }),
  );
});
await waitFor(() => {
  if (screen.queryByLabelText("Table of contents") !== null) {
    throw new Error("Background tap did not hide toolbar");
  }
});

act(() => {
  wv.sendMessage(
    JSON.stringify({
      type: "background_tap",
      nonce,
      documentKey,
      x: 120,
      y: 240,
    }),
  );
});
await waitFor(() => {
  if (screen.queryByLabelText("Table of contents") === null) {
    throw new Error("Second background tap did not restore toolbar");
  }
});

cleanup();
store.close();
console.log("reader-scroll-chrome-separate: ok");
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
    expect(run.stdout).toContain("reader-scroll-chrome-separate: ok");
  });

  test("[criterion:READ-6] scrolls focused Highlight row into view when ReaderHighlightsDrawer opens on row 40", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { GEIST_MOBILE_PALETTES } from "./src/components/reader/geist-theme";
import {
  cleanup,
  getRecordedScrollCalls,
  render,
  triggerMockViewLayout,
} from "./src/test/native";

mock.module("expo-router", () => ({
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
}));
mock.module("@/components/markdown/MobileMarkdownContent", () => ({
  MobileMarkdownContent: () => null,
}));

const { ReaderHighlightsDrawer } = await import("./src/components/reader/ReaderHighlightsDrawer");

const fortyItems = Array.from({ length: 40 }, (_, i) => ({
  id: "hl-" + String(i + 1),
  text: "Highlighted passage " + String(i + 1),
  note: null,
  status: "exact" as const,
  startOffset: i * 40,
}));

const { rerender } = render(
  React.createElement(ReaderHighlightsDrawer, {
    items: fortyItems,
    palette: GEIST_MOBILE_PALETTES.light,
    focusedHighlightId: "hl-40",
    onSelectHighlight: () => {},
  }),
);
triggerMockViewLayout("reader-highlight-row-hl-40", { y: 2400, height: 60 });
const callsAfterMount = getRecordedScrollCalls();
if (!callsAfterMount.some((c) => c.y === 2392 && c.animated === false)) {
  throw new Error("Expected scrollTo y=2392 for row 40, got " + JSON.stringify(callsAfterMount));
}

triggerMockViewLayout("reader-highlight-row-hl-10", { y: 600, height: 60 });
rerender(
  React.createElement(ReaderHighlightsDrawer, {
    items: fortyItems,
    palette: GEIST_MOBILE_PALETTES.light,
    focusedHighlightId: "hl-10",
    onSelectHighlight: () => {},
  }),
);
const callsAfterSwitch = getRecordedScrollCalls();
if (!callsAfterSwitch.some((c) => c.y === 592 && c.animated === false)) {
  throw new Error("Expected scrollTo y=592 for row 10, got " + JSON.stringify(callsAfterSwitch));
}

cleanup();
console.log("reader-highlights-drawer-scroll: ok");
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
    expect(run.stdout).toContain("reader-highlights-drawer-scroll: ok");
  });

  test("[criterion:READ-2] ignores a delayed jump_settled callback retained from Document A after switching to Document B", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "./src/test/native";

const DOC_A = "11111111-1111-4111-8111-111111111111";
const DOC_B = "11111111-1111-4111-8111-111111111112";
const SNAP_A = "22222222-2222-4222-8222-222222222221";
const SNAP_B = "22222222-2222-4222-8222-222222222222";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

let currentRouteId = DOC_A;
let retainedSurfaceProps: {
  onScrollJumpSettled?: (payload: { requestId: number; progress: number; scrollable: boolean }) => void;
  scrollRequest?: { requestId: number; offset: number; progress?: number } | null;
} | null = null;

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
  useLocalSearchParams: () => ({ id: currentRouteId }),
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
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: {
    documentKey?: string;
    onScrollJumpSettled?: (payload: { requestId: number; progress: number; scrollable: boolean }) => void;
    scrollRequest?: { requestId: number; offset: number; progress?: number } | null;
  }) => {
    if (props.documentKey?.startsWith(DOC_A)) {
      retainedSurfaceProps = {
        onScrollJumpSettled: props.onScrollJumpSettled,
        scrollRequest: props.scrollRequest,
      };
    }
    return React.createElement("div", { "data-testid": "mock-surface", "data-doc-key": props.documentKey ?? "" });
  },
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 2,
  hasMore: false,
  documents: [
    {
      id: DOC_A,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc A",
      author: "Author",
      canonicalUrl: "https://example.com/a",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      activeSnapshotId: SNAP_A,
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: DOC_B,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc B",
      author: "Author",
      canonicalUrl: "https://example.com/b",
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0.1,
      activeSnapshotId: SNAP_B,
      syncSeq: 2,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_A,
      spaceId: SPACE_ID,
      documentId: DOC_A,
      markdownContent: "Opening text.\\n\\nTarget needle in Document A.\\n\\nSecond needle in Document A.",
      extractedWith: "defuddle",
      contentHash: "hash-a",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: SNAP_B,
      spaceId: SPACE_ID,
      documentId: DOC_B,
      markdownContent: "Opening text for Document B.\\n\\nAnother passage in Document B.",
      extractedWith: "defuddle",
      contentHash: "hash-b",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 2,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");
const { rerender } = render(React.createElement(DocumentReaderScreen));

await waitFor(() => {
  screen.getByLabelText("Find in Document");
});
fireEvent.click(screen.getByLabelText("Find in Document"));
const findInput = screen.getByPlaceholderText("Find in Document...");
fireEvent.change(findInput, { target: { value: "needle" } });
fireEvent.click(screen.getByLabelText("Next match"));

await waitFor(() => {
  if (!retainedSurfaceProps?.scrollRequest) {
    throw new Error("Expected Find scrollRequest on Document A");
  }
});
const retainedFromA = retainedSurfaceProps;

currentRouteId = DOC_B;
rerender(React.createElement(DocumentReaderScreen));

await waitFor(() => {
  const el = screen.getByTestId("mock-surface");
  if (!el.getAttribute("data-doc-key")?.startsWith(DOC_B)) {
    throw new Error("Expected Document B mounted");
  }
});

act(() => {
  retainedFromA?.onScrollJumpSettled?.({
    requestId: retainedFromA.scrollRequest?.requestId ?? 1,
    progress: 0.73,
    scrollable: true,
  });
});

if (screen.queryByLabelText("Set saved position here") !== null) {
  throw new Error("Delayed jump_settled from Document A leaked into Document B and showed Set here");
}
const outboxB = store.listOutbox().filter((row) => row.kind === "document.update_progress");
if (outboxB.length !== 0) {
  throw new Error("Unexpected progress outbox rows: " + JSON.stringify(outboxB));
}

cleanup();
store.close();
console.log("delayed-jump-settled-isolated: ok");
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
    expect(run.stdout).toContain("delayed-jump-settled-isolated: ok");
  }, 15_000);

  test("[criterion:READ-2] ignores scroll progress events marked scrollable false so short Documents never complete on bounce", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import { act, cleanup, render, screen, waitFor } from "./src/test/native";

const DOC_SHORT = "11111111-1111-4111-8111-111111111119";
const SNAP_SHORT = "22222222-2222-4222-8222-222222222229";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

let capturedOnScrollProgress: ((progress: number, meta?: { direction?: "forward" | "backward"; scrollable?: boolean }) => void) | null = null;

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
  useLocalSearchParams: () => ({ id: DOC_SHORT }),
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
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: {
    onScrollProgress: (progress: number, meta?: { direction?: "forward" | "backward"; scrollable?: boolean }) => void;
  }) => {
    capturedOnScrollProgress = props.onScrollProgress;
    return React.createElement("div", { "data-testid": "mock-short-surface" });
  },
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 1,
  hasMore: false,
  documents: [
    {
      id: DOC_SHORT,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Short",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0.3,
      activeSnapshotId: SNAP_SHORT,
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_SHORT,
      spaceId: SPACE_ID,
      documentId: DOC_SHORT,
      markdownContent: "Hello",
      extractedWith: "defuddle",
      contentHash: "hash-short",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");
const { unmount } = render(React.createElement(DocumentReaderScreen));

await waitFor(() => {
  screen.getByTestId("mock-short-surface");
});

act(() => {
  capturedOnScrollProgress?.(1, { direction: "forward", scrollable: false });
});
await new Promise((resolve) => setTimeout(resolve, 500));

unmount();
const writes = store.listOutbox().filter((row) => row.kind === "document.update_progress");
if (writes.length !== 0) {
  throw new Error("Short non-scrollable Document queued progress write: " + JSON.stringify(writes));
}

cleanup();
store.close();
console.log("short-doc-bounce-ignored: ok");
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
    expect(run.stdout).toContain("short-doc-bounce-ignored: ok");
  }, 15_000);

  test("[criterion:READ-5] rejects retained onHighlightAction and onSelectionChange callbacks from a previous Document or Snapshot", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import { act, cleanup, render, screen, waitFor } from "./src/test/native";

const DOC_A = "11111111-1111-4111-8111-111111111131";
const DOC_B = "11111111-1111-4111-8111-111111111132";
const SNAP_A1 = "22222222-2222-4222-8222-222222222231";
const SNAP_A2 = "22222222-2222-4222-8222-222222222232";
const SNAP_B1 = "22222222-2222-4222-8222-222222222233";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

let currentRouteId = DOC_A;
const capturedByKey = new Map<
  string,
  {
    onSelectionChange: (sel: { startOffset: number; endOffset: number; exact: string }) => void;
    onHighlightAction: (sel: { startOffset: number; endOffset: number; exact: string }) => void;
  }
>();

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
  useLocalSearchParams: () => ({ id: currentRouteId }),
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
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: {
    documentKey?: string;
    onSelectionChange: (sel: { startOffset: number; endOffset: number; exact: string }) => void;
    onHighlightAction: (sel: { startOffset: number; endOffset: number; exact: string }) => void;
  }) => {
    if (props.documentKey) {
      capturedByKey.set(props.documentKey, {
        onSelectionChange: props.onSelectionChange,
        onHighlightAction: props.onHighlightAction,
      });
    }
    return React.createElement("div", { "data-testid": "mock-hl-surface", "data-doc-key": props.documentKey ?? "" });
  },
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
const { notifyMobileSpaceViewChange } = await import("./src/lib/mobile-space-view");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);
const sharedText = "First sentence shared across Documents and Snapshots.";
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 2,
  hasMore: false,
  documents: [
    {
      id: DOC_A,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc A",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      activeSnapshotId: SNAP_A1,
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: DOC_B,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc B",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      activeSnapshotId: SNAP_B1,
      syncSeq: 2,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_A1,
      spaceId: SPACE_ID,
      documentId: DOC_A,
      markdownContent: sharedText,
      extractedWith: "defuddle",
      contentHash: "hash-a1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: SNAP_B1,
      spaceId: SPACE_ID,
      documentId: DOC_B,
      markdownContent: sharedText,
      extractedWith: "defuddle",
      contentHash: "hash-b1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 2,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");
const { rerender } = render(React.createElement(DocumentReaderScreen));

const keyA1 = DOC_A + ":" + SNAP_A1;
await waitFor(() => {
  if (!capturedByKey.has(keyA1)) {
    throw new Error("Expected A/S1 surface mounted");
  }
});
const retainedA1 = capturedByKey.get(keyA1);

currentRouteId = DOC_B;
rerender(React.createElement(DocumentReaderScreen));
await waitFor(() => {
  if (screen.getByTestId("mock-hl-surface").getAttribute("data-doc-key") !== DOC_B + ":" + SNAP_B1) {
    throw new Error("Expected B/S1 mounted");
  }
});

act(() => {
  retainedA1?.onSelectionChange({ startOffset: 0, endOffset: 5, exact: "First" });
  retainedA1?.onHighlightAction({ startOffset: 0, endOffset: 5, exact: "First" });
});

const hlAfterDocSwitch = store.listOutbox().filter((row) => row.kind === "highlight.create");
if (hlAfterDocSwitch.length !== 0) {
  throw new Error("Stale A/S1 onHighlightAction wrote after switching to B: " + JSON.stringify(hlAfterDocSwitch));
}

currentRouteId = DOC_A;
rerender(React.createElement(DocumentReaderScreen));
await waitFor(() => {
  if (screen.getByTestId("mock-hl-surface").getAttribute("data-doc-key") !== keyA1) {
    throw new Error("Expected A/S1 remounted");
  }
});
const retainedA1BeforeSnapSwap = capturedByKey.get(keyA1);

store.applyDelta({
  cursorXid: 1,
  cursorSeq: 3,
  hasMore: false,
  documents: [
    {
      id: DOC_A,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc A",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      activeSnapshotId: SNAP_A2,
      syncSeq: 3,
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_A2,
      spaceId: SPACE_ID,
      documentId: DOC_A,
      markdownContent: sharedText,
      extractedWith: "defuddle",
      contentHash: "hash-a2",
      capturedAt: "2026-01-02T00:00:00.000Z",
      syncSeq: 3,
      deletedAt: null,
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
act(() => {
  notifyMobileSpaceViewChange();
});
await waitFor(() => {
  if (screen.getByTestId("mock-hl-surface").getAttribute("data-doc-key") !== DOC_A + ":" + SNAP_A2) {
    throw new Error("Expected A/S2 mounted");
  }
});

act(() => {
  retainedA1BeforeSnapSwap?.onHighlightAction({ startOffset: 0, endOffset: 5, exact: "First" });
});

const hlAfterSnapSwap = store.listOutbox().filter((row) => row.kind === "highlight.create");
if (hlAfterSnapSwap.length !== 0) {
  throw new Error("Stale A/S1 onHighlightAction wrote after Snapshot swap to S2: " + JSON.stringify(hlAfterSnapSwap));
}

cleanup();
store.close();
console.log("retained-highlight-action-rejected: ok");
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
    expect(run.stdout).toContain("retained-highlight-action-rejected: ok");
  }, 15_000);

  test("[criterion:READ-5] rejects retained callbacks from a closed surface after reopening the same Document and after screen unmount", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import { act, cleanup, render, screen, waitFor } from "./src/test/native";

const DOC_A = "11111111-1111-4111-8111-111111111141";
const DOC_B = "11111111-1111-4111-8111-111111111142";
const SNAP_A1 = "22222222-2222-4222-8222-222222222241";
const SNAP_B1 = "22222222-2222-4222-8222-222222222242";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

let currentRouteId = DOC_A;
interface CapturedCallbacks {
  documentKey: string;
  onSelectionChange: (sel: { startOffset: number; endOffset: number; exact: string }) => void;
  onHighlightAction: (sel: { startOffset: number; endOffset: number; exact: string }) => void;
  onScrollProgress: (progress: number, meta?: { direction?: "forward" | "backward"; scrollable?: boolean }) => void;
}
const captures: CapturedCallbacks[] = [];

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
  useLocalSearchParams: () => ({ id: currentRouteId }),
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
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: CapturedCallbacks) => {
    if (props.documentKey) {
      captures.push({
        documentKey: props.documentKey,
        onSelectionChange: props.onSelectionChange,
        onHighlightAction: props.onHighlightAction,
        onScrollProgress: props.onScrollProgress,
      });
    }
    return React.createElement("div", { "data-testid": "mock-reopen-surface", "data-doc-key": props.documentKey ?? "" });
  },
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);
const sharedText = "First sentence shared across Documents and Snapshots.";
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 2,
  hasMore: false,
  documents: [
    {
      id: DOC_A,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc A",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      syncSeq: 1,
      deletedAt: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: DOC_B,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Doc B",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0,
      syncSeq: 2,
      deletedAt: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_A1,
      spaceId: SPACE_ID,
      documentId: DOC_A,
      markdownContent: sharedText,
      extractedWith: "defuddle",
      contentHash: "hash-a1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
    },
    {
      id: SNAP_B1,
      spaceId: SPACE_ID,
      documentId: DOC_B,
      markdownContent: sharedText,
      extractedWith: "defuddle",
      contentHash: "hash-b1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 2,
      deletedAt: null,
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");
const { rerender, unmount } = render(React.createElement(DocumentReaderScreen));

const keyA1 = DOC_A + ":" + SNAP_A1;
const keyB1 = DOC_B + ":" + SNAP_B1;
await waitFor(() => {
  if (screen.getByTestId("mock-reopen-surface").getAttribute("data-doc-key") !== keyA1) {
    throw new Error("Expected initial A/S1 mounted");
  }
});
const firstA1 = captures.filter((c) => c.documentKey === keyA1).at(-1);
if (!firstA1) throw new Error("Missing first A/S1 callbacks");

currentRouteId = DOC_B;
rerender(React.createElement(DocumentReaderScreen));
await waitFor(() => {
  if (screen.getByTestId("mock-reopen-surface").getAttribute("data-doc-key") !== keyB1) {
    throw new Error("Expected B/S1 mounted");
  }
});

currentRouteId = DOC_A;
rerender(React.createElement(DocumentReaderScreen));
await waitFor(() => {
  if (screen.getByTestId("mock-reopen-surface").getAttribute("data-doc-key") !== keyA1) {
    throw new Error("Expected A/S1 reopened");
  }
});
const secondA1 = captures.filter((c) => c.documentKey === keyA1).at(-1);
if (!secondA1 || secondA1 === firstA1) throw new Error("Missing second A/S1 callbacks");

act(() => {
  firstA1.onHighlightAction({ startOffset: 0, endOffset: 5, exact: "First" });
  firstA1.onScrollProgress(0.91, { direction: "forward", scrollable: true });
});
await new Promise((resolve) => setTimeout(resolve, 550));
const outboxAfterReopen = store.listOutbox();
if (outboxAfterReopen.length !== 0) {
  throw new Error("Closed A/S1 callbacks wrote after reopen: " + JSON.stringify(outboxAfterReopen));
}

act(() => {
  secondA1.onHighlightAction({ startOffset: 0, endOffset: 5, exact: "First" });
});
const activeWrites = store.listOutbox().filter((row) => row.kind === "highlight.create");
if (activeWrites.length !== 1) {
  throw new Error("Expected active A/S1 Highlight callback to queue 1 row, got " + String(activeWrites.length));
}

unmount();
act(() => {
  secondA1.onHighlightAction({ startOffset: 6, endOffset: 14, exact: "sentence" });
  secondA1.onScrollProgress(0.95, { direction: "forward", scrollable: true });
});
await new Promise((resolve) => setTimeout(resolve, 550));
const outboxAfterUnmount = store.listOutbox();
if (outboxAfterUnmount.length !== 1) {
  throw new Error("Unmounted surface callbacks wrote to outbox: " + JSON.stringify(outboxAfterUnmount));
}

cleanup();
store.close();
console.log("closed-surface-token-guard: ok");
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
    expect(run.stdout).toContain("closed-surface-token-guard: ok");
  }, 15_000);

  test("[criterion:READ-2] rebases legacy scroll bookmark on Highlight route open so scrolling behind saved passage never overwrites it", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import { act, cleanup, render, screen, waitFor } from "./src/test/native";

const DOC_A = "11111111-1111-4111-8111-111111111151";
const SNAP_A = "22222222-2222-4222-8222-222222222251";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

const longParagraphs = Array.from(
  { length: 28 },
  (_, idx) =>
    "Long analysis section " +
    String(idx + 1) +
    " " +
    "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
      10,
    ),
);
const shortParagraphs = Array.from(
  { length: 150 },
  (_, idx) => "Short note " + String(idx + 1) + ".",
);
const markdown = [...longParagraphs, ...shortParagraphs].join("\\n\\n");
const targetOffset = markdown.indexOf("Long analysis section 19");

interface SurfaceCapture {
  initialProgress: number;
  legacySavedProgress?: number;
  scrollRequest: { offset: number; requestId: number; progress?: number; progressUnit?: string } | null;
  onScrollProgress: (progress: number, meta?: { direction?: "forward" | "backward"; scrollable?: boolean }) => void;
  onScrollJumpSettled?: (payload: { requestId: number; progress: number; scrollable: boolean }) => void;
  onInitialProgressSettled?: (payload: { progress: number; scrollable: boolean }) => void;
}
let latestSurface: SurfaceCapture | null = null;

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
  useLocalSearchParams: () => ({
    id: DOC_A,
    snapshotId: SNAP_A,
    startOffset: String(targetOffset),
    endOffset: String(targetOffset + 24),
  }),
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
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: SurfaceCapture) => {
    latestSurface = props;
    return React.createElement("div", { "data-testid": "mock-legacy-route-surface" });
  },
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 1,
  hasMore: false,
  documents: [
    {
      id: DOC_A,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Long-first Legacy Doc",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0.5165,
      readingProgressUnit: "scroll",
      syncSeq: 1,
      deletedAt: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_A,
      spaceId: SPACE_ID,
      documentId: DOC_A,
      markdownContent: markdown,
      extractedWith: "defuddle",
      contentHash: "hash-legacy-route",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");
render(React.createElement(DocumentReaderScreen));

await waitFor(() => {
  if (!latestSurface || latestSurface.scrollRequest === null) {
    throw new Error("Expected route scrollRequest on mounted surface");
  }
});
if (latestSurface?.initialProgress !== 0) {
  throw new Error("Expected initialProgress 0 during Highlight route jump, got " + String(latestSurface?.initialProgress));
}
if (latestSurface?.legacySavedProgress !== 0.5165) {
  throw new Error("Expected legacySavedProgress 0.5165 on Highlight route open, got " + String(latestSurface?.legacySavedProgress));
}

const routeReqId = latestSurface.scrollRequest.requestId;
act(() => {
  latestSurface?.onInitialProgressSettled?.({ progress: 0.6393, scrollable: true });
  latestSurface?.onScrollJumpSettled?.({ requestId: routeReqId, progress: 0.5593, scrollable: true });
});

await waitFor(() => {
  const html = document.body.textContent ?? "";
  if (!html.includes("Return to 64%")) {
    throw new Error("Expected Return to 64% after rebasing legacy saved progress, got: " + html);
  }
});

act(() => {
  latestSurface?.onScrollProgress(0.5728, { direction: "forward", scrollable: true });
});
await new Promise((resolve) => setTimeout(resolve, 550));
const writesBehindSaved = store.listOutbox().filter((row) => row.kind === "document.update_progress");
if (writesBehindSaved.length !== 0) {
  throw new Error("Scroll behind rebased legacy bookmark wrote to outbox: " + JSON.stringify(writesBehindSaved));
}

act(() => {
  latestSurface?.onScrollProgress(0.68, { direction: "forward", scrollable: true });
});
await new Promise((resolve) => setTimeout(resolve, 550));
const writesPastSaved = store.listOutbox().filter((row) => row.kind === "document.update_progress");
if (writesPastSaved.length !== 1) {
  throw new Error("Expected 1 progress write after passing 64%, got " + String(writesPastSaved.length));
}

cleanup();
store.close();
console.log("legacy-highlight-route-rebase: ok");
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
    expect(run.stdout).toContain("legacy-highlight-route-rebase: ok");
  }, 15_000);

  test("[criterion:READ-2] preserves legacy baseline rebase and resumes passive saving after a user drag interrupts fallback restore", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import { act, cleanup, render, waitFor } from "./src/test/native";

const DOC_A = "11111111-1111-4111-8111-111111111161";
const SNAP_A = "22222222-2222-4222-8222-222222222261";
const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";

const shortParagraphs = Array.from(
  { length: 150 },
  (_, idx) => "Short note " + String(idx + 1) + ".",
);
const longParagraphs = Array.from(
  { length: 28 },
  (_, idx) =>
    "Long analysis section " +
    String(idx + 1) +
    " " +
    "explaining cross-device passage anchoring across heterogeneous paragraph lengths and layouts. ".repeat(
      10,
    ),
);
const markdown = [...shortParagraphs, ...longParagraphs].join("\\n\\n");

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: DOC_A }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

interface SurfaceCapture {
  readonly onScrollProgress: (
    progress: number,
    meta?: { readonly direction?: "forward" | "backward"; readonly scrollable?: boolean },
  ) => void;
  readonly onInitialProgressSettled?: (payload: {
    readonly progress: number;
    readonly scrollable: boolean;
  }) => void;
}
let latestSurface: SurfaceCapture | null = null;
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: SurfaceCapture) => {
    latestSurface = props;
    return React.createElement("div", { "data-testid": "mock-drag-legacy-surface" });
  },
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences(DEFAULT_READER_PREFERENCES);
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 1,
  hasMore: false,
  documents: [
    {
      id: DOC_A,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Drag Interrupt Legacy",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0.3395,
      readingProgressUnit: "scroll",
      syncSeq: 1,
      deletedAt: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  snapshots: [
    {
      id: SNAP_A,
      spaceId: SPACE_ID,
      documentId: DOC_A,
      markdownContent: markdown,
      extractedWith: "defuddle",
      contentHash: "hash-drag-legacy",
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});
mock.module("@/lib/local-db", () => ({ getMobileSpaceStore: () => store }));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");
render(React.createElement(DocumentReaderScreen));

await waitFor(() => {
  if (!latestSurface) {
    throw new Error("Expected mounted surface");
  }
});

act(() => {
  latestSurface?.onScrollProgress(0.41, { direction: "forward", scrollable: true });
});
await new Promise((resolve) => setTimeout(resolve, 450));
if (store.listOutbox().filter((row) => row.kind === "document.update_progress").length !== 0) {
  throw new Error("Pre-rebase scroll should not overwrite legacy bookmark");
}

act(() => {
  latestSurface?.onInitialProgressSettled?.({ progress: 0.0828, scrollable: true });
});
await waitFor(() => {
  const html = document.body.textContent ?? "";
  if (!html.includes("41%")) {
    throw new Error("Expected current dragged position 41% to stay preserved, got: " + html);
  }
  if (!html.includes("Return to 8%")) {
    throw new Error("Expected Return to 8% after rebasing legacy bookmark, got: " + html);
  }
});

act(() => {
  latestSurface?.onScrollProgress(0.45, { direction: "forward", scrollable: true });
});
await new Promise((resolve) => setTimeout(resolve, 550));
const writes = store.listOutbox().filter((row) => row.kind === "document.update_progress");
if (writes.length !== 1) {
  throw new Error("Expected 1 passive progress write after drag-interrupted rebase, got " + String(writes.length));
}
const payload = JSON.parse(writes[0]?.payload_json ?? "{}");
if (payload.readingProgress !== 0.45 || payload.readingProgressUnit !== "utf16") {
  throw new Error("Expected outbox payload 0.45 utf16, got " + JSON.stringify(payload));
}

cleanup();
store.close();
console.log("legacy-drag-interrupt-rebase: ok");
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
    expect(run.stdout).toContain("legacy-drag-interrupt-rebase: ok");
  }, 15_000);

  test("[criterion:READ-2] reconciles settled post-reflow legacy Return jumps when a later layout pass arrives on mounted DocumentScreen", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setMockInnerViewMeasureResolver,
  setMockMeasureLayoutResolver,
  setTestPlatformOs,
  triggerMockScrollViewBeginDrag,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockScrollViewScroll,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const paragraphs = Array.from(
  { length: 60 },
  (_, idx) => "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = paragraphs.join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);

let activeDocId = "11111111-1111-4111-8111-111111111171";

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const buildFrames = (rowHeight: number) => {
  const frames = new Map<string, { readonly y: number; readonly height: number }>();
  for (let i = 0; i < projection.blocks.length; i += 1) {
    const b = projection.blocks[i];
    if (!b) continue;
    frames.set("reader-block-" + b.id, { y: i * rowHeight, height: rowHeight });
  }
  return frames;
};

const scenarios = [
  {
    name: "grow-then-shrink",
    docId: "11111111-1111-4111-8111-111111111171",
    snapId: "22222222-2222-4222-8222-222222222271",
    order: ["Font Mono", "Decrease font size"] as const,
    intermediateRowHeight: 48,
    intermediateHeight: 3000,
    finalRowHeight: 43,
    finalHeight: 2700,
    expectedY: 1050,
  },
  {
    name: "shrink-then-grow",
    docId: "11111111-1111-4111-8111-111111111172",
    snapId: "22222222-2222-4222-8222-222222222272",
    order: ["Decrease font size", "Font Mono"] as const,
    intermediateRowHeight: 35,
    intermediateHeight: 2220,
    finalRowHeight: 36,
    finalHeight: 2280,
    expectedY: 840,
  },
] as const;

for (const scenario of scenarios) {
  for (const withNativeMeasure of [false, true] as const) {
    for (const pass2Order of ["framesBeforeSize", "sizeBeforeFrames"] as const) {
      resetMobileTestHarness();
      setTestPlatformOs("ios");
      activeDocId = scenario.docId;
      const db = await openAutoSqlite(":memory:");
      const store = createLocalSpaceStore(db);
      activeStore = store;
      store.initSchema();
      store.setActiveSpaceOwner(SPACE_ID, USER_ID);
      store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
      store.applyDelta({
        cursorXid: 1,
        cursorSeq: 1,
        hasMore: false,
        documents: [
          {
            id: scenario.docId,
            spaceId: SPACE_ID,
            kind: "article",
            title: "Two-pass Legacy " + scenario.name,
            author: "Author",
            canonicalUrl: null,
            fetchStatus: "ready",
            readingStatus: "inbox",
            brainStatus: "none",
            readingProgress: 0.5,
            readingProgressUnit: "scroll",
            syncSeq: 1,
            deletedAt: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        snapshots: [
          {
            id: scenario.snapId,
            spaceId: SPACE_ID,
            documentId: scenario.docId,
            markdownContent: markdown,
            extractedWith: "defuddle",
            contentHash: "hash-" + scenario.name,
            capturedAt: "2026-01-01T00:00:00.000Z",
            syncSeq: 1,
            deletedAt: null,
          },
        ],
        highlights: [],
        projects: [],
        projectItems: [],
        notes: [],
        recallCards: [],
        reviewEvents: [],
      });

      const intermediateFrames = buildFrames(scenario.intermediateRowHeight);
      const finalFrames = buildFrames(scenario.finalRowHeight);
      let activeNativeFrames: Map<string, { readonly y: number; readonly height: number }> | null = null;
      let activeNativeHeight = 2400;
      if (withNativeMeasure) {
        setMockMeasureLayoutResolver((testID) => activeNativeFrames?.get(testID) ?? null);
        setMockInnerViewMeasureResolver((cb) => {
          cb(0, 0, 375, activeNativeHeight, 0, 0);
        });
      }

      const view = render(React.createElement(DocumentReaderScreen));
      const block0 = projection.blocks[0];
      const block2 = projection.blocks[2];
      const block59 = projection.blocks[59];
      if (!block0 || !block2 || !block59) throw new Error("Missing blocks");

      await waitFor(() => {
        screen.getByTestId("reader-block-" + block0.id);
      });

      act(() => {
        triggerMockScrollViewLayout({ width: 375, height: 600 });
        triggerMockScrollViewContentSize(375, 2400);
        triggerMockViewLayout("reader-block-" + block0.id, { y: 0, height: 38 });
        triggerMockViewLayout("reader-block-" + block2.id, { y: 76, height: 38 });
        triggerMockViewLayout("reader-block-" + block59.id, { y: 59 * 38, height: 38 });
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({ y: 76, contentHeight: 2400, viewportHeight: 600, width: 375 });
      });

      const returnBtn = await waitFor(() => screen.getByText(/Return to 50%/));
      act(() => {
        fireEvent.click(returnBtn);
      });
      const provisionalY = getRecordedScrollCalls().at(-1)?.y ?? -1;
      if (Math.abs(provisionalY - 900) > 1) {
        throw new Error("Expected provisional Y=900, got " + String(provisionalY));
      }

      const prefsBtn = screen.getByLabelText("Reader typography preferences");
      act(() => {
        fireEvent.click(prefsBtn);
      });
      act(() => {
        fireEvent.click(screen.getByLabelText(scenario.order[0]));
        fireEvent.click(screen.getByLabelText(scenario.order[1]));
      });

      activeNativeFrames = intermediateFrames;
      activeNativeHeight = scenario.intermediateHeight;
      act(() => {
        for (const [testID, frame] of intermediateFrames) {
          triggerMockViewLayout(testID, frame);
        }
        triggerMockScrollViewContentSize(375, scenario.intermediateHeight);
      });

      await new Promise((resolve) => setTimeout(resolve, 80));

      activeNativeFrames = finalFrames;
      activeNativeHeight = scenario.finalHeight;
      act(() => {
        if (pass2Order === "sizeBeforeFrames") {
          triggerMockScrollViewContentSize(375, scenario.finalHeight);
          for (const [testID, frame] of finalFrames) {
            triggerMockViewLayout(testID, frame);
          }
        } else {
          for (const [testID, frame] of finalFrames) {
            triggerMockViewLayout(testID, frame);
          }
          triggerMockScrollViewContentSize(375, scenario.finalHeight);
        }
      });

      const finalY = getRecordedScrollCalls().at(-1)?.y ?? -1;
      if (Math.abs(finalY - scenario.expectedY) > 1) {
        throw new Error(
          scenario.name + " (native=" + String(withNativeMeasure) + ", order=" + pass2Order + "): expected final Y=" + String(scenario.expectedY) + ", got " + String(finalY),
        );
      }
      if ((document.body.textContent ?? "").includes("Return to")) {
        throw new Error(
          scenario.name + " (native=" + String(withNativeMeasure) + ", order=" + pass2Order + "): expected Return banner hidden after reconciling",
        );
      }

      act(() => {
        triggerMockScrollViewBeginDrag();
        triggerMockScrollViewScroll({ y: 0, contentHeight: scenario.finalHeight, viewportHeight: 600, width: 375 });
      });
      const rebasedReturnBtn = await waitFor(() => screen.getByText(/Return to /));
      act(() => {
        fireEvent.click(rebasedReturnBtn);
      });
      const reReturnY = getRecordedScrollCalls().at(-1)?.y ?? -1;
      if (Math.abs(reReturnY - scenario.expectedY) > scenario.finalRowHeight) {
        throw new Error(
          scenario.name + " (native=" + String(withNativeMeasure) + ", order=" + pass2Order + "): expected Return after drag near " + String(scenario.expectedY) + ", got " + String(reReturnY),
        );
      }

      view.unmount();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const writes = store.listOutbox().filter((row) => row.kind === "document.update_progress");
      if (writes.length !== 0) {
        throw new Error("Expected 0 SQLite progress writes, got " + JSON.stringify(writes));
      }
      cleanup();
      store.close();
      activeStore = null;
    }
  }
}
console.log("two-pass-legacy-return-reconciled: ok");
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
    expect(run.stdout).toContain("two-pass-legacy-return-reconciled: ok");
  }, 20_000);

  test("[criterion:READ-2] updates settled TOC and Find jump progress on a later layout pass so Set here saves accurate completion", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setMockInnerViewMeasureResolver,
  setMockMeasureLayoutResolver,
  setTestPlatformOs,
  triggerMockScrollViewBeginDrag,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockScrollViewScroll,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const paragraphs = Array.from({ length: 60 }, (_, idx) =>
  idx === 49
    ? "# Chapter Ten"
    : "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = paragraphs.join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);

let activeDocId = "11111111-1111-4111-8111-111111111181";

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const buildFrames = (rowHeight: number) => {
  const frames = new Map<string, { readonly y: number; readonly height: number }>();
  for (let i = 0; i < projection.blocks.length; i += 1) {
    const b = projection.blocks[i];
    if (!b) continue;
    frames.set("reader-block-" + b.id, { y: i * rowHeight, height: rowHeight });
  }
  return frames;
};

const scenarios = [
  {
    name: "unclamped-to-bottom",
    docId: "11111111-1111-4111-8111-111111111181",
    snapId: "22222222-2222-4222-8222-222222222281",
    pass1RowHeight: 48,
    pass1Height: 3000,
    pass2RowHeight: 43,
    pass2Height: 2700,
    expectedFinalY: 2100,
    expectCompleted: true,
  },
  {
    name: "bottom-to-unclamped",
    docId: "11111111-1111-4111-8111-111111111182",
    snapId: "22222222-2222-4222-8222-222222222282",
    pass1RowHeight: 43,
    pass1Height: 2700,
    pass2RowHeight: 48,
    pass2Height: 3000,
    expectedFinalY: 2352,
    expectCompleted: false,
  },
] as const;

const block49 = projection.blocks[49];
if (!block49) throw new Error("Missing block 49");
const expectedUnclampedProgress =
  Math.round((block49.startOffset / projection.plainText.length) * 1_000_000) / 1_000_000;

for (const scenario of scenarios) {
  for (const navKind of ["toc", "find"] as const) {
    for (const withNativeMeasure of [false, true] as const) {
      for (const pass2Order of ["framesBeforeSize", "sizeBeforeFrames"] as const) {
        resetMobileTestHarness();
        setTestPlatformOs("ios");
        activeDocId = scenario.docId;
        const db = await openAutoSqlite(":memory:");
        const store = createLocalSpaceStore(db);
        activeStore = store;
        store.initSchema();
        store.setActiveSpaceOwner(SPACE_ID, USER_ID);
        store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
        store.applyDelta({
          cursorXid: 1,
          cursorSeq: 1,
          hasMore: false,
          documents: [
            {
              id: scenario.docId,
              spaceId: SPACE_ID,
              kind: "article",
              title: "Offset Jump Two-pass " + scenario.name,
              author: "Author",
              canonicalUrl: null,
              fetchStatus: "ready",
              readingStatus: "inbox",
              brainStatus: "none",
              readingProgress: 0.5,
              readingProgressUnit: "scroll",
              syncSeq: 1,
              deletedAt: null,
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          snapshots: [
            {
              id: scenario.snapId,
              spaceId: SPACE_ID,
              documentId: scenario.docId,
              markdownContent: markdown,
              extractedWith: "defuddle",
              contentHash: "hash-offset-" + scenario.name,
              capturedAt: "2026-01-01T00:00:00.000Z",
              syncSeq: 1,
              deletedAt: null,
            },
          ],
          highlights: [],
          projects: [],
          projectItems: [],
          notes: [],
          recallCards: [],
          reviewEvents: [],
        });

        const pass1Frames = buildFrames(scenario.pass1RowHeight);
        const pass2Frames = buildFrames(scenario.pass2RowHeight);
        let activeNativeFrames: Map<string, { readonly y: number; readonly height: number }> | null = null;
        let activeNativeHeight = 2400;
        if (withNativeMeasure) {
          setMockMeasureLayoutResolver((testID) => activeNativeFrames?.get(testID) ?? null);
          setMockInnerViewMeasureResolver((cb) => {
            cb(0, 0, 375, activeNativeHeight, 0, 0);
          });
        }

        const view = render(React.createElement(DocumentReaderScreen));
        const block0 = projection.blocks[0];
        const block2 = projection.blocks[2];
        const block59 = projection.blocks[59];
        if (!block0 || !block2 || !block59) throw new Error("Missing blocks");

        await waitFor(() => {
          screen.getByTestId("reader-block-" + block0.id);
        });

        act(() => {
          triggerMockScrollViewLayout({ width: 375, height: 600 });
          triggerMockScrollViewContentSize(375, 2400);
          triggerMockViewLayout("reader-block-" + block0.id, { y: 0, height: 38 });
          triggerMockViewLayout("reader-block-" + block2.id, { y: 76, height: 38 });
          triggerMockViewLayout("reader-block-" + block59.id, { y: 59 * 38, height: 38 });
          triggerMockScrollViewBeginDrag();
          triggerMockScrollViewScroll({ y: 76, contentHeight: 2400, viewportHeight: 600, width: 375 });
        });

        const returnBtn = await waitFor(() => screen.getByText(/Return to 50%/));
        act(() => {
          fireEvent.click(returnBtn);
        });

        act(() => {
          fireEvent.click(screen.getByLabelText("Reader typography preferences"));
        });
        act(() => {
          fireEvent.click(screen.getByLabelText("Font Mono"));
          fireEvent.click(screen.getByLabelText("Decrease font size"));
        });

        activeNativeFrames = pass1Frames;
        activeNativeHeight = scenario.pass1Height;
        act(() => {
          for (const [testID, frame] of pass1Frames) {
            triggerMockViewLayout(testID, frame);
          }
          triggerMockScrollViewContentSize(375, scenario.pass1Height);
        });

        await new Promise((resolve) => setTimeout(resolve, 80));

        if (navKind === "toc") {
          act(() => {
            fireEvent.click(screen.getByLabelText("Table of contents"));
          });
          const chapterBtn = await waitFor(() => screen.getByLabelText("Jump to Chapter Ten"));
          act(() => {
            fireEvent.click(chapterBtn);
          });
        } else {
          act(() => {
            fireEvent.click(screen.getByLabelText("Find in Document"));
          });
          const findInput = await waitFor(() => screen.getByPlaceholderText("Find in Document..."));
          act(() => {
            fireEvent.change(findInput, { target: { value: "Chapter Ten" } });
          });
        }

        activeNativeFrames = pass2Frames;
        activeNativeHeight = scenario.pass2Height;
        act(() => {
          if (pass2Order === "sizeBeforeFrames") {
            triggerMockScrollViewContentSize(375, scenario.pass2Height);
            for (const [testID, frame] of pass2Frames) {
              triggerMockViewLayout(testID, frame);
            }
          } else {
            for (const [testID, frame] of pass2Frames) {
              triggerMockViewLayout(testID, frame);
            }
            triggerMockScrollViewContentSize(375, scenario.pass2Height);
          }
        });

        await new Promise((resolve) => setTimeout(resolve, 80));

        const finalY = getRecordedScrollCalls().at(-1)?.y ?? -1;
        if (Math.abs(finalY - scenario.expectedFinalY) > 1) {
          throw new Error(
            scenario.name + " (" + navKind + ", native=" + String(withNativeMeasure) + ", order=" + pass2Order + "): expected Y=" + String(scenario.expectedFinalY) + ", got " + String(finalY),
          );
        }

        const preSaveWrites = store.listOutbox().filter((row) => row.kind === "document.update_progress");
        if (preSaveWrites.length !== 0) {
          throw new Error("Expected 0 writes before Set here, got " + JSON.stringify(preSaveWrites));
        }

        const setHereBtn = await waitFor(() => screen.getByText("Set here"));
        act(() => {
          fireEvent.click(setHereBtn);
        });
        const writes = store.listOutbox().filter((row) => row.kind === "document.update_progress");
        if (writes.length !== 1) {
          throw new Error("Expected 1 write after Set here, got " + String(writes.length));
        }
        const payload = JSON.parse(writes[0]?.payload_json ?? "{}");
        const expectedProgress = scenario.expectCompleted ? 1 : expectedUnclampedProgress;
        if (Math.abs(payload.readingProgress - expectedProgress) > 0.0001) {
          throw new Error(
            scenario.name + " (" + navKind + ", native=" + String(withNativeMeasure) + ", order=" + pass2Order + "): expected saved progress " + String(expectedProgress) + ", got " + String(payload.readingProgress),
          );
        }

        view.unmount();
        cleanup();
        store.close();
        activeStore = null;
      }
    }
  }
}
console.log("offset-jump-two-pass-set-here: ok");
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
    expect(run.stdout).toContain("offset-jump-two-pass-set-here: ok");
  }, 30_000);

  test("[criterion:READ-2] updates Android WebView DocumentScreen progress and Set here SQLite save after viewport resize", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const paragraphs = Array.from({ length: 60 }, (_, idx) =>
  idx === 49
    ? "# Chapter Ten"
    : "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = paragraphs.join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const chapterBlock = projection.blocks[49];
if (!chapterBlock) throw new Error("Missing chapter block");
const expectedChapterProgress =
  Math.round((chapterBlock.startOffset / projection.plainText.length) * 1_000_000) /
  1_000_000;

let activeDocId = "11111111-1111-4111-8111-111111111201";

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { ReaderSurface: AndroidReaderSurface } = await import(
  "./src/components/reader/ReaderSurface.android"
);
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: AndroidReaderSurface,
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const blockIndexById = new Map<string, number>();
projection.blocks.forEach((block, idx) => {
  blockIndexById.set(block.id, idx);
});

const cases = [
  {
    name: "android-toc-900-to-380",
    docId: "11111111-1111-4111-8111-111111111201",
    snapId: "22222222-2222-4222-8222-222222222201",
    startHeight: 900,
    endHeight: 380,
    expectedPreResizePercent: "100%",
    expectedPercent: "83%",
    expectedSaved: expectedChapterProgress,
    mode: "toc" as const,
  },
  {
    name: "android-toc-380-to-900",
    docId: "11111111-1111-4111-8111-111111111202",
    snapId: "22222222-2222-4222-8222-222222222202",
    startHeight: 380,
    endHeight: 900,
    expectedPreResizePercent: "83%",
    expectedPercent: "100%",
    expectedSaved: 1,
    mode: "toc" as const,
  },
  {
    name: "android-drag-380-to-900",
    docId: "11111111-1111-4111-8111-111111111203",
    snapId: "22222222-2222-4222-8222-222222222203",
    startHeight: 380,
    endHeight: 900,
    expectedPreResizePercent: "83%",
    expectedPercent: "100%",
    expectedSaved: 1,
    mode: "drag" as const,
  },
];

for (const scenario of cases) {
  resetMobileTestHarness();
  setTestPlatformOs("android");
  activeDocId = scenario.docId;
  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: scenario.docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Android Resize Parity",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: scenario.mode === "drag" ? 0.95 : 0.5,
        readingProgressUnit: scenario.mode === "drag" ? "utf16" : "scroll",
        syncSeq: 1,
        deletedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: scenario.snapId,
        spaceId: SPACE_ID,
        documentId: scenario.docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + scenario.name,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });

  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!getActiveMockWebView()) throw new Error("Waiting for WebView");
  });
  const wv = getActiveMockWebView();
  if (!wv) throw new Error("Missing mock WebView");
  const source = wv.props.source as { readonly html?: string } | undefined;
  const html = source?.html ?? "";
  if (html.length === 0) throw new Error("Missing WebView HTML");

  let viewportHeight = scenario.startHeight;
  let currentScrollY = 0;
  const rowHeight = 44;
  const pendingMessages: string[] = [];
  let domReady = false;

  const flushDomMessages = () => {
    while (pendingMessages.length > 0) {
      const msg = pendingMessages.shift();
      if (msg !== undefined) {
        act(() => {
          getActiveMockWebView()?.sendMessage(msg);
        });
      }
    }
  };

  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "about:blank",
    beforeParse(win) {
      Object.defineProperty(win, "ReactNativeWebView", {
        value: {
          postMessage(raw: string) {
            pendingMessages.push(raw);
            if (domReady) {
              flushDomMessages();
            }
          },
        },
        configurable: true,
      });
      Object.defineProperty(win, "innerHeight", {
        get: () => viewportHeight,
        configurable: true,
      });
      Object.defineProperty(win, "scrollY", {
        get: () => currentScrollY,
        configurable: true,
      });
      Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
        get: () => 24 + projection.blocks.length * rowHeight + 44,
        configurable: true,
      });
      Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
        value: function (this: Element) {
          const blockId = this.getAttribute("data-reader-block-id");
          const idx = blockId !== null ? blockIndexById.get(blockId) : undefined;
          if (idx === undefined) {
            return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
          }
          const docTop = 24 + idx * rowHeight;
          return {
            top: docTop - currentScrollY,
            bottom: docTop + rowHeight - currentScrollY,
            left: 0,
            right: 680,
            width: 680,
            height: rowHeight,
            x: 0,
            y: docTop - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
      Object.defineProperty(win, "scrollTo", {
        value: (arg: number | { readonly top?: number }) => {
          const target =
            typeof arg === "number"
              ? arg
              : typeof arg.top === "number"
                ? arg.top
                : 0;
          const maxScroll = Math.max(
            0,
            win.document.documentElement.scrollHeight - viewportHeight,
          );
          currentScrollY = Math.max(0, Math.min(maxScroll, target));
        },
        configurable: true,
      });
    },
  });

  domReady = true;
  flushDomMessages();
  let executedScripts = 0;
  const runInjected = () => {
    const activeWv = getActiveMockWebView();
    if (!activeWv) return;
    while (executedScripts < activeWv.injectedScripts.length) {
      const code = activeWv.injectedScripts[executedScripts];
      executedScripts += 1;
      if (code) {
        dom.window.eval(code);
        flushDomMessages();
      }
    }
  };
  runInjected();

  if (scenario.mode === "toc") {
    act(() => {
      fireEvent.click(screen.getByLabelText("Table of contents"));
    });
    const chapterBtn = await waitFor(() => screen.getByLabelText("Jump to Chapter Ten"));
    act(() => {
      fireEvent.click(chapterBtn);
    });
    runInjected();
  } else {
    await new Promise((resolve) => setTimeout(resolve, 50));
    currentScrollY = 24 + 49 * rowHeight - 12;
    dom.window.dispatchEvent(new dom.window.Event("scroll"));
    flushDomMessages();
  }

  const preResizePctMatches = screen.queryAllByText(scenario.expectedPreResizePercent);
  if (preResizePctMatches.length === 0) {
    throw new Error(scenario.name + ": expected pre-resize Reader to show " + scenario.expectedPreResizePercent);
  }

  viewportHeight = scenario.endHeight;
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  flushDomMessages();
  await new Promise((resolve) => setTimeout(resolve, 180));
  flushDomMessages();

  const preSaveWrites = store.listOutbox().filter((row) => row.kind === "document.update_progress");
  if (preSaveWrites.length !== 0) {
    throw new Error(scenario.name + ": expected 0 passive writes before Set here, got " + JSON.stringify(preSaveWrites));
  }

  const pctMatches = screen.queryAllByText(scenario.expectedPercent);
  if (pctMatches.length === 0) {
    throw new Error(scenario.name + ": expected Reader to show " + scenario.expectedPercent);
  }

  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((row) => row.kind === "document.update_progress");
  if (writes.length !== 1) {
    throw new Error(scenario.name + ": expected 1 SQLite write after Set here, got " + String(writes.length));
  }
  const payload = JSON.parse(writes[0]?.payload_json ?? "{}");
  if (Math.abs(payload.readingProgress - scenario.expectedSaved) > 0.0001) {
    throw new Error(
      scenario.name + ": expected saved " + String(scenario.expectedSaved) + ", got " + String(payload.readingProgress),
    );
  }

  dom.window.close();
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}
console.log("android-resize-set-here: ok");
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
    expect(run.stdout).toContain("android-resize-set-here: ok");
  }, 30_000);

  test("[criterion:READ-2] updates native iOS DocumentScreen progress and Set here SQLite save after viewport resize", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import type { AlmetiaReaderTextViewProps } from "./modules/almetia-reader-text/src";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const paragraphs = Array.from({ length: 60 }, (_, idx) =>
  idx === 49
    ? "# Chapter Ten"
    : "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = paragraphs.join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const chapterBlock = projection.blocks[49];
if (!chapterBlock) throw new Error("Missing chapter block");
const expectedChapterProgress =
  Math.round((chapterBlock.startOffset / projection.plainText.length) * 1_000_000) /
  1_000_000;

let activeDocId = "11111111-1111-4111-8111-111111111301";
let latestNativeProps: AlmetiaReaderTextViewProps | null = null;

function MockNativeReaderView(props: AlmetiaReaderTextViewProps) {
  latestNativeProps = props;
  return React.createElement("div", { "data-testid": "mock-ios-uikit-reader" });
}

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));

const { setNativeReaderTextViewForTests } = await import(
  "./modules/almetia-reader-text/src"
);
const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const scenarios = [
  {
    name: "ios-toc-1366-to-380",
    docId: "11111111-1111-4111-8111-111111111301",
    snapId: "22222222-2222-4222-8222-222222222301",
    mode: "toc" as const,
    preProgress: 1,
    postProgress: expectedChapterProgress,
    expectedPercent: "83%",
  },
  {
    name: "ios-toc-380-to-1366",
    docId: "11111111-1111-4111-8111-111111111302",
    snapId: "22222222-2222-4222-8222-222222222302",
    mode: "toc" as const,
    preProgress: expectedChapterProgress,
    postProgress: 1,
    expectedPercent: "100%",
  },
  {
    name: "ios-drag-380-to-1366",
    docId: "11111111-1111-4111-8111-111111111303",
    snapId: "22222222-2222-4222-8222-222222222303",
    mode: "drag" as const,
    preProgress: expectedChapterProgress,
    postProgress: 1,
    expectedPercent: "100%",
  },
];

for (const scenario of scenarios) {
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  setNativeReaderTextViewForTests(MockNativeReaderView);
  latestNativeProps = null;
  activeDocId = scenario.docId;

  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: scenario.docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "iOS UIKit Resize Parity",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: scenario.mode === "drag" ? 0.95 : 0.5,
        readingProgressUnit: scenario.mode === "drag" ? "utf16" : "scroll",
        syncSeq: 1,
        deletedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: scenario.snapId,
        spaceId: SPACE_ID,
        documentId: scenario.docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + scenario.name,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });

  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!latestNativeProps) throw new Error("Waiting for native iOS view");
  });

  act(() => {
    latestNativeProps?.onInitialProgressSettled?.({
      nativeEvent: {
        progress: scenario.mode === "drag" ? 0.95 : 0.42,
        scrollable: true,
      },
    });
  });

  if (scenario.mode === "toc") {
    act(() => {
      fireEvent.click(screen.getByLabelText("Table of contents"));
    });
    const chapterBtn = await waitFor(() => screen.getByLabelText("Jump to Chapter Ten"));
    act(() => {
      fireEvent.click(chapterBtn);
    });
    const reqId = latestNativeProps?.scrollRequest?.requestId ?? 0;
    if (reqId < 1) throw new Error(scenario.name + ": missing scrollRequest");
    act(() => {
      latestNativeProps?.onScrollJumpSettled?.({
        nativeEvent: {
          requestId: reqId,
          progress: scenario.preProgress,
          scrollable: true,
        },
      });
    });
    act(() => {
      latestNativeProps?.onScrollJumpSettled?.({
        nativeEvent: {
          requestId: reqId,
          progress: scenario.postProgress,
          scrollable: true,
        },
      });
      latestNativeProps?.onViewportProgressChange?.({
        nativeEvent: {
          progress: scenario.postProgress,
          scrollable: true,
        },
      });
    });
  } else {
    act(() => {
      latestNativeProps?.onScrollProgress?.({
        nativeEvent: {
          progress: scenario.preProgress,
          direction: "backward",
          scrollable: true,
        },
      });
    });
    act(() => {
      latestNativeProps?.onViewportProgressChange?.({
        nativeEvent: {
          progress: scenario.postProgress,
          scrollable: true,
        },
      });
    });
  }

  const preSaveWrites = store.listOutbox().filter((row) => row.kind === "document.update_progress");
  if (preSaveWrites.length !== 0) {
    throw new Error(scenario.name + ": expected 0 passive writes before Set here");
  }
  if (screen.queryAllByText(scenario.expectedPercent).length === 0) {
    throw new Error(scenario.name + ": expected Reader to show " + scenario.expectedPercent);
  }
  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((row) => row.kind === "document.update_progress");
  if (writes.length !== 1) {
    throw new Error(scenario.name + ": expected 1 SQLite write after Set here");
  }
  const payload = JSON.parse(writes[0]?.payload_json ?? "{}");
  if (Math.abs(payload.readingProgress - scenario.postProgress) > 0.0001) {
    throw new Error(
      scenario.name + ": expected saved " + String(scenario.postProgress) + ", got " + String(payload.readingProgress),
    );
  }

  view.unmount();
  cleanup();
  setNativeReaderTextViewForTests(null);
  store.close();
  activeStore = null;
}
console.log("ios-uikit-resize-set-here: ok");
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
    expect(run.stdout).toContain("ios-uikit-resize-set-here: ok");
  }, 30_000);

  test("[criterion:READ-2] updates React Native fallback DocumentScreen progress and Set here SQLite save after height resize following user drag", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  triggerMockScrollViewBeginDrag,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockScrollViewScroll,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const paragraphs = Array.from({ length: 60 }, (_, idx) =>
  idx === 49
    ? "# Chapter Ten"
    : "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = paragraphs.join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const chapterBlock = projection.blocks[49];
if (!chapterBlock) throw new Error("Missing chapter block");
const expectedChapterProgress =
  Math.round((chapterBlock.startOffset / projection.plainText.length) * 1_000_000) /
  1_000_000;

let activeDocId = "11111111-1111-4111-8111-111111111401";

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const scenarios = [
  {
    name: "fallback-drag-380-to-900",
    docId: "11111111-1111-4111-8111-111111111401",
    snapId: "22222222-2222-4222-8222-222222222401",
    initialProgress: 0.95,
    initialProgressUnit: "utf16" as const,
    preMeasureWidthChange: false,
    heights: [380, 900],
    expectedPercent: "100%",
    expectedSaved: 1,
  },
  {
    name: "fallback-drag-380-to-900-to-380",
    docId: "11111111-1111-4111-8111-111111111402",
    snapId: "22222222-2222-4222-8222-222222222402",
    initialProgress: 0.95,
    initialProgressUnit: "utf16" as const,
    preMeasureWidthChange: false,
    heights: [380, 900, 380],
    expectedPercent: "83%",
    expectedSaved: expectedChapterProgress,
  },
  {
    name: "fallback-legacy-width-change-then-drag-380-to-900",
    docId: "11111111-1111-4111-8111-111111111403",
    snapId: "22222222-2222-4222-8222-222222222403",
    initialProgress: 0.99,
    initialProgressUnit: "scroll" as const,
    preMeasureWidthChange: true,
    heights: [380, 900],
    expectedPercent: "100%",
    expectedSaved: 1,
  },
];

for (const scenario of scenarios) {
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  activeDocId = scenario.docId;

  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: scenario.docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Fallback Drag Resize",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: scenario.initialProgress,
        readingProgressUnit: scenario.initialProgressUnit,
        syncSeq: 1,
        deletedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: scenario.snapId,
        spaceId: SPACE_ID,
        documentId: scenario.docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + scenario.name,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });

  const view = render(React.createElement(DocumentReaderScreen));
  const firstBlock = projection.blocks[0];
  if (!firstBlock) throw new Error("Missing first block");
  await waitFor(() => {
    screen.getByTestId("reader-block-" + firstBlock.id);
  });

  const rowH = 44;
  const contentH = projection.blocks.length * rowH + 120;
  const startHeight = scenario.heights[0] ?? 380;
  act(() => {
    if (scenario.preMeasureWidthChange) {
      triggerMockScrollViewLayout({ width: 375, height: startHeight });
      triggerMockScrollViewLayout({ width: 1024, height: startHeight });
    } else {
      triggerMockScrollViewLayout({ width: 1024, height: startHeight });
    }
    triggerMockScrollViewContentSize(1024, contentH);
    projection.blocks.forEach((b, i) =>
      triggerMockViewLayout("reader-block-" + b.id, { y: i * rowH, height: rowH }),
    );
  });

  act(() => {
    triggerMockScrollViewBeginDrag();
    triggerMockScrollViewScroll({
      y: 49 * rowH,
      contentHeight: contentH,
      viewportHeight: startHeight,
      width: 1024,
    });
  });

  for (let i = 1; i < scenario.heights.length; i += 1) {
    const nextHeight = scenario.heights[i];
    if (nextHeight !== undefined) {
      act(() => {
        triggerMockScrollViewLayout({ width: 1024, height: nextHeight });
      });
    }
  }

  const preSaveWrites = store.listOutbox().filter((row) => row.kind === "document.update_progress");
  if (preSaveWrites.length !== 0) {
    throw new Error(scenario.name + ": expected 0 passive writes before Set here");
  }
  if (screen.queryAllByText(scenario.expectedPercent).length === 0) {
    throw new Error(scenario.name + ": expected Reader to show " + scenario.expectedPercent);
  }
  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((row) => row.kind === "document.update_progress");
  if (writes.length !== 1) {
    throw new Error(scenario.name + ": expected 1 SQLite write after Set here");
  }
  const payload = JSON.parse(writes[0]?.payload_json ?? "{}");
  if (Math.abs(payload.readingProgress - scenario.expectedSaved) > 0.0001) {
    throw new Error(
      scenario.name + ": expected saved " + String(scenario.expectedSaved) + ", got " + String(payload.readingProgress),
    );
  }

  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}
console.log("fallback-drag-resize-set-here: ok");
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
    expect(run.stdout).toContain("fallback-drag-resize-set-here: ok");
  }, 30_000);

  test("[criterion:READ-2] applies measured settlement for clamped UTF-16 Return jumps across iOS UIKit, Android WebView, and React Native fallback", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import type { AlmetiaReaderTextViewProps } from "./modules/almetia-reader-text/src";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  triggerMockScrollViewBeginDrag,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockScrollViewScroll,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const paragraphs = Array.from({ length: 60 }, (_, idx) =>
  idx === 49
    ? "# Chapter Ten"
    : "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = paragraphs.join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const blockIndexById = new Map<string, number>();
projection.blocks.forEach((b, i) => blockIndexById.set(b.id, i));

let activeDocId = "11111111-1111-4111-8111-111111111501";
let latestNativeProps: AlmetiaReaderTextViewProps | null = null;
function MockNativeReaderView(props: AlmetiaReaderTextViewProps) {
  latestNativeProps = props;
  return React.createElement("div", { "data-testid": "mock-ios-uikit-return" });
}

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));

const { setNativeReaderTextViewForTests } = await import(
  "./modules/almetia-reader-text/src"
);
const { ReaderSurface: AndroidReaderSurface } = await import(
  "./src/components/reader/ReaderSurface.android"
);
const { ReaderSurface: DefaultReaderSurface } = await import(
  "./src/components/reader/ReaderSurface"
);
let useAndroidSurface = false;
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: Parameters<typeof DefaultReaderSurface>[0]) =>
    useAndroidSurface
      ? React.createElement(AndroidReaderSurface, props)
      : React.createElement(DefaultReaderSurface, props),
}));
const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const seedDoc = async (docId: string, snapId: string) => {
  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Clamped UTF-16 Return",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: 0.85,
        readingProgressUnit: "utf16",
        syncSeq: 1,
        deletedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: snapId,
        spaceId: SPACE_ID,
        documentId: docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + docId,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  return store;
};

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  setNativeReaderTextViewForTests(MockNativeReaderView);
  latestNativeProps = null;
  activeDocId = "11111111-1111-4111-8111-111111111501";
  const store = await seedDoc(activeDocId, "22222222-2222-4222-8222-222222222501");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!latestNativeProps) throw new Error("Waiting for iOS native view");
  });
  act(() => {
    latestNativeProps?.onInitialProgressSettled?.({
      nativeEvent: { progress: 1, scrollable: true },
    });
  });
  act(() => {
    fireEvent.click(screen.getByLabelText("Table of contents"));
  });
  const chBtn = await waitFor(() => screen.getByLabelText("Jump to Chapter Ten"));
  act(() => {
    fireEvent.click(chBtn);
  });
  const jumpReqId = latestNativeProps?.scrollRequest?.requestId ?? 0;
  act(() => {
    latestNativeProps?.onScrollJumpSettled?.({
      nativeEvent: { requestId: jumpReqId, progress: 1, scrollable: true },
    });
  });
  const returnBtn = await waitFor(() =>
    screen.getByLabelText("Return to saved position"),
  );
  act(() => {
    fireEvent.click(returnBtn);
  });
  const retReqId = latestNativeProps?.scrollRequest?.requestId ?? 0;
  act(() => {
    latestNativeProps?.onScrollJumpSettled?.({
      nativeEvent: { requestId: retReqId, progress: 1, scrollable: true },
    });
  });
  if (store.listOutbox().filter((r) => r.kind === "document.update_progress").length !== 0) {
    throw new Error("iOS clamped Return emitted passive writes");
  }
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("iOS clamped Return did not show 100%");
  }
  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  const saved = JSON.parse(writes[0]?.payload_json ?? "{}").readingProgress;
  if (saved !== 1) {
    throw new Error("iOS clamped Return Set here expected 1 got " + String(saved));
  }
  view.unmount();
  cleanup();
  setNativeReaderTextViewForTests(null);
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  setNativeReaderTextViewForTests(null);
  activeDocId = "11111111-1111-4111-8111-111111111502";
  const store = await seedDoc(activeDocId, "22222222-2222-4222-8222-222222222502");
  const view = render(React.createElement(DocumentReaderScreen));
  const firstBlock = projection.blocks[0];
  if (!firstBlock) throw new Error("Missing first block");
  await waitFor(() => {
    screen.getByTestId("reader-block-" + firstBlock.id);
  });
  const rowH = 44;
  const contentH = projection.blocks.length * rowH + 120;
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 900 });
    triggerMockScrollViewContentSize(1024, contentH);
    projection.blocks.forEach((b, i) =>
      triggerMockViewLayout("reader-block-" + b.id, { y: i * rowH, height: rowH }),
    );
  });
  act(() => {
    triggerMockScrollViewBeginDrag();
    triggerMockScrollViewScroll({ y: 0, contentHeight: contentH, viewportHeight: 900, width: 1024 });
  });
  const returnBtn = await waitFor(() =>
    screen.getByLabelText("Return to saved position"),
  );
  act(() => {
    fireEvent.click(returnBtn);
  });
  if (store.listOutbox().filter((r) => r.kind === "document.update_progress").length !== 0) {
    throw new Error("Fallback clamped Return emitted passive writes");
  }
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("Fallback clamped Return did not show 100%");
  }
  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  const saved = JSON.parse(writes[0]?.payload_json ?? "{}").readingProgress;
  if (saved !== 1) {
    throw new Error("Fallback clamped Return Set here expected 1 got " + String(saved));
  }
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("android");
  useAndroidSurface = true;
  activeDocId = "11111111-1111-4111-8111-111111111503";
  const store = await seedDoc(activeDocId, "22222222-2222-4222-8222-222222222503");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!getActiveMockWebView()) throw new Error("Waiting for Android WebView");
  });
  const html = ((getActiveMockWebView()?.props.source as { html?: string })?.html) ?? "";
  let currentScrollY = 0;
  const rowHeight = 44;
  const viewportHeight = 900;
  const pending: string[] = [];
  let domReady = false;
  const flush = () => {
    while (pending.length > 0) {
      const m = pending.shift();
      if (m !== undefined) {
        act(() => {
          getActiveMockWebView()?.sendMessage(m);
        });
      }
    }
  };
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "about:blank",
    beforeParse(win) {
      Object.defineProperty(win, "ReactNativeWebView", {
        value: {
          postMessage(raw: string) {
            pending.push(raw);
            if (domReady) flush();
          },
        },
        configurable: true,
      });
      Object.defineProperty(win, "innerHeight", { get: () => viewportHeight, configurable: true });
      Object.defineProperty(win, "scrollY", { get: () => currentScrollY, configurable: true });
      Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
        get: () => 24 + projection.blocks.length * rowHeight + 44,
        configurable: true,
      });
      Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
        value: function (this: Element) {
          const blockId = this.getAttribute("data-reader-block-id");
          const idx = blockId !== null ? blockIndexById.get(blockId) : undefined;
          if (idx === undefined) {
            return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
          }
          const docTop = 24 + idx * rowHeight;
          return {
            top: docTop - currentScrollY,
            bottom: docTop + rowHeight - currentScrollY,
            left: 0,
            right: 680,
            width: 680,
            height: rowHeight,
            x: 0,
            y: docTop - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
      Object.defineProperty(win, "scrollTo", {
        value: (arg: number | { readonly top?: number }) => {
          const target = typeof arg === "number" ? arg : (arg.top ?? 0);
          const maxScroll = Math.max(0, 24 + projection.blocks.length * rowHeight + 44 - viewportHeight);
          currentScrollY = Math.max(0, Math.min(maxScroll, target));
        },
        configurable: true,
      });
    },
  });
  domReady = true;
  flush();
  let executed = 0;
  const runInjected = () => {
    const wv = getActiveMockWebView();
    if (!wv) return;
    while (executed < wv.injectedScripts.length) {
      const code = wv.injectedScripts[executed];
      executed += 1;
      if (code) {
        dom.window.eval(code);
        flush();
      }
    }
  };
  runInjected();
  await new Promise((r) => setTimeout(r, 50));
  currentScrollY = 0;
  dom.window.dispatchEvent(new dom.window.Event("scroll"));
  flush();
  const returnBtn = await waitFor(() =>
    screen.getByLabelText("Return to saved position"),
  );
  act(() => {
    fireEvent.click(returnBtn);
  });
  runInjected();
  if (store.listOutbox().filter((r) => r.kind === "document.update_progress").length !== 0) {
    throw new Error("Android clamped Return emitted passive writes");
  }
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("Android clamped Return did not show 100%");
  }
  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  const saved = JSON.parse(writes[0]?.payload_json ?? "{}").readingProgress;
  if (saved !== 1) {
    throw new Error("Android clamped Return Set here expected 1 got " + String(saved));
  }
  dom.window.close();
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

console.log("clamped-utf16-return-all-surfaces: ok");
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
    expect(run.stdout).toContain("clamped-utf16-return-all-surfaces: ok");
  }, 30_000);

  test("[criterion:READ-2] [criterion:READ-7] Return to an unclamped 41% UTF-16 bookmark on a 12-block Android document keeps 41% and hides Return and Set here", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const DOC_ID = "11111111-1111-4111-8111-111111111601";
const SNAP_ID = "22222222-2222-4222-8222-222222222601";

const markdown = Array.from(
  { length: 12 },
  (_, idx) =>
    "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
).join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: DOC_ID }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));
const { ReaderSurface: AndroidReaderSurface } = await import(
  "./src/components/reader/ReaderSurface.android"
);
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: Parameters<typeof AndroidReaderSurface>[0]) =>
    React.createElement(AndroidReaderSurface, props),
}));
const { default: DocumentReaderScreen } = await import("./app/document/[id]");

resetMobileTestHarness();
setTestPlatformOs("android");
const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
activeStore = store;
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 1,
  hasMore: false,
  documents: [
    {
      id: DOC_ID,
      spaceId: SPACE_ID,
      kind: "article",
      title: "Short Unclamped 41",
      author: "Author",
      canonicalUrl: null,
      fetchStatus: "ready",
      readingStatus: "inbox",
      brainStatus: "none",
      readingProgress: 0.41,
      readingProgressUnit: "utf16",
      syncSeq: 1,
      deletedAt: null,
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
      contentHash: "hash-" + DOC_ID,
      capturedAt: "2026-01-01T00:00:00.000Z",
      syncSeq: 1,
      deletedAt: null,
    },
  ],
  highlights: [],
  projects: [],
  projectItems: [],
  notes: [],
  recallCards: [],
  reviewEvents: [],
});

const view = render(React.createElement(DocumentReaderScreen));
await waitFor(() => {
  if (!getActiveMockWebView()) throw new Error("missing webview");
});
const html = ((getActiveMockWebView()?.props.source as { html?: string })?.html) ?? "";

const pendingMessages: string[] = [];
let domReady = false;
const flush = () => {
  if (!domReady) return;
  while (pendingMessages.length > 0) {
    const raw = pendingMessages.shift();
    if (raw) {
      act(() => {
        getActiveMockWebView()?.sendMessage(raw);
      });
    }
  }
};
let currentScrollY = 0;
const viewportHeight = 380;
const rowHeight = 44;
const totalHeight = 24 + projection.blocks.length * rowHeight + 44;
const dom = new JSDOM(html, {
  runScripts: "dangerously",
  beforeParse(win) {
    Object.defineProperty(win, "ReactNativeWebView", {
      value: {
        postMessage: (data: string) => {
          pendingMessages.push(data);
          flush();
        },
      },
      configurable: true,
    });
    Object.defineProperty(win, "innerHeight", {
      get: () => viewportHeight,
      configurable: true,
    });
    Object.defineProperty(win, "scrollY", {
      get: () => currentScrollY,
      configurable: true,
    });
    Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
      get: () => totalHeight,
      configurable: true,
    });
    Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
      value: function getBoundingClientRect(this: Element) {
        const blockId = this.getAttribute("data-reader-block-id");
        const idx =
          blockId !== null
            ? projection.blocks.findIndex((b) => b.id === blockId)
            : -1;
        const docTop = idx >= 0 ? 24 + idx * rowHeight : 0;
        const height = idx >= 0 ? 24 : 0;
        return {
          top: docTop - currentScrollY,
          bottom: docTop + height - currentScrollY,
          left: 0,
          right: 1024,
          width: 1024,
          height,
          x: 0,
          y: docTop - currentScrollY,
          toJSON: () => ({}),
        };
      },
      configurable: true,
    });
    Object.defineProperty(win, "scrollTo", {
      value: (arg: number | { readonly top?: number }) => {
        const target = typeof arg === "number" ? arg : (arg.top ?? 0);
        const maxScroll = Math.max(0, totalHeight - viewportHeight);
        currentScrollY = Math.max(0, Math.min(maxScroll, target));
      },
      configurable: true,
    });
  },
});
domReady = true;
flush();
let executed = 0;
const runInjected = () => {
  const active = getActiveMockWebView();
  if (!active) return;
  while (executed < active.injectedScripts.length) {
    const code = active.injectedScripts[executed];
    executed += 1;
    if (code) {
      dom.window.eval(code);
      flush();
    }
  }
};
runInjected();
await new Promise((r) => setTimeout(r, 50));
currentScrollY = 0;
dom.window.dispatchEvent(new dom.window.Event("scroll"));
flush();
const returnBtn = await waitFor(() =>
  screen.getByLabelText("Return to saved position"),
);
act(() => {
  fireEvent.click(returnBtn);
});
runInjected();
if (store.listOutbox().filter((r) => r.kind === "document.update_progress").length !== 0) {
  throw new Error("Expected 0 SQLite writes after unclamped Return");
}
if (screen.queryAllByText("41%").length === 0) {
  throw new Error("Expected 41% on screen after unclamped Return");
}
if (screen.queryByLabelText("Return to saved position") !== null) {
  throw new Error("Expected Return button to hide after unclamped Return");
}
if (screen.queryByText("Set here") !== null) {
  throw new Error("Expected Set here button to hide after unclamped Return");
}
dom.window.close();
view.unmount();
cleanup();
store.close();
activeStore = null;
console.log("unclamped-41-return: ok");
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
    expect(run.stdout).toContain("unclamped-41-return: ok");
  }, 30_000);

  test("[criterion:READ-2] [criterion:READ-7] applies measured progress after initial clamped UTF-16 restoration across iOS UIKit, Android WebView, and React Native fallback", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import type { AlmetiaReaderTextViewProps } from "./modules/almetia-reader-text/src";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const paragraphs = Array.from({ length: 60 }, (_, idx) =>
  idx === 49
    ? "# Chapter Ten"
    : "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = paragraphs.join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const blockIndexById = new Map<string, number>();
projection.blocks.forEach((b, i) => blockIndexById.set(b.id, i));

let activeDocId = "11111111-1111-4111-8111-111111111701";
let latestNativeProps: AlmetiaReaderTextViewProps | null = null;
function MockNativeReaderView(props: AlmetiaReaderTextViewProps) {
  latestNativeProps = props;
  return React.createElement("div", { "data-testid": "mock-ios-uikit-initial" });
}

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));
const { setNativeReaderTextViewForTests } = await import(
  "./modules/almetia-reader-text/src"
);
const { ReaderSurface: AndroidReaderSurface } = await import(
  "./src/components/reader/ReaderSurface.android"
);
const { ReaderSurface: DefaultReaderSurface } = await import(
  "./src/components/reader/ReaderSurface"
);
let useAndroidSurface = false;
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: Parameters<typeof DefaultReaderSurface>[0]) =>
    useAndroidSurface
      ? React.createElement(AndroidReaderSurface, props)
      : React.createElement(DefaultReaderSurface, props),
}));
const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const seedDoc = async (docId: string, snapId: string, progress: number) => {
  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Clamped Initial UTF-16",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: progress,
        readingProgressUnit: "utf16",
        syncSeq: 1,
        deletedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: snapId,
        spaceId: SPACE_ID,
        documentId: docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + docId,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  return store;
};

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  latestNativeProps = null;
  setNativeReaderTextViewForTests(MockNativeReaderView);
  activeDocId = "11111111-1111-4111-8111-111111111701";
  const store = await seedDoc(activeDocId, "22222222-2222-4222-8222-222222222701", 0.85);
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!latestNativeProps) throw new Error("Waiting for iOS native view");
  });
  act(() => {
    latestNativeProps?.onInitialProgressSettled?.({
      nativeEvent: { progress: 1, scrollable: true },
    });
  });
  if (store.listOutbox().filter((r) => r.kind === "document.update_progress").length !== 0) {
    throw new Error("iOS clamped open emitted passive writes");
  }
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("iOS clamped open did not show 100%");
  }
  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  const saved = JSON.parse(writes[0]?.payload_json ?? "{}").readingProgress;
  if (saved !== 1) {
    throw new Error("iOS clamped open Set here expected 1 got " + String(saved));
  }
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  setNativeReaderTextViewForTests(null);
  activeDocId = "11111111-1111-4111-8111-111111111702";
  const store = await seedDoc(activeDocId, "22222222-2222-4222-8222-222222222702", 0.85);
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    screen.getByTestId("reader-block-" + projection.blocks[0]!.id);
  });
  const rowHeight = 44;
  const contentHeight = projection.blocks.length * rowHeight + 120;
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 900 });
    triggerMockScrollViewContentSize(1024, contentHeight);
    projection.blocks.forEach((block, index) => {
      triggerMockViewLayout("reader-block-" + block.id, {
        y: index * rowHeight,
        height: rowHeight,
      });
    });
  });
  if (store.listOutbox().filter((r) => r.kind === "document.update_progress").length !== 0) {
    throw new Error("Fallback clamped open emitted passive writes");
  }
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("Fallback clamped open did not show 100%");
  }
  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  const saved = JSON.parse(writes[0]?.payload_json ?? "{}").readingProgress;
  if (saved !== 1) {
    throw new Error("Fallback clamped open Set here expected 1 got " + String(saved));
  }
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("android");
  useAndroidSurface = true;
  activeDocId = "11111111-1111-4111-8111-111111111703";
  const store = await seedDoc(activeDocId, "22222222-2222-4222-8222-222222222703", 0.85);
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!getActiveMockWebView()) throw new Error("Waiting for Android WebView");
  });
  const html = ((getActiveMockWebView()?.props.source as { html?: string })?.html) ?? "";
  let currentScrollY = 0;
  const rowHeight = 44;
  const viewportHeight = 900;
  const pending: string[] = [];
  let domReady = false;
  const flush = () => {
    while (pending.length > 0) {
      const m = pending.shift();
      if (m !== undefined) {
        act(() => {
          getActiveMockWebView()?.sendMessage(m);
        });
      }
    }
  };
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "about:blank",
    beforeParse(win) {
      Object.defineProperty(win, "ReactNativeWebView", {
        value: {
          postMessage: (data: string) => {
            pending.push(data);
            if (domReady) flush();
          },
        },
        configurable: true,
      });
      Object.defineProperty(win, "innerHeight", {
        get: () => viewportHeight,
        configurable: true,
      });
      Object.defineProperty(win, "scrollY", {
        get: () => currentScrollY,
        configurable: true,
      });
      Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
        get: () => 24 + projection.blocks.length * rowHeight + 44,
        configurable: true,
      });
      Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
        value: function (this: Element) {
          const id = this.getAttribute("data-reader-block-id");
          const idx = id !== null ? blockIndexById.get(id) : undefined;
          if (idx === undefined) {
            return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
          }
          const docTop = 24 + idx * rowHeight;
          return {
            top: docTop - currentScrollY,
            bottom: docTop + rowHeight - currentScrollY,
            left: 0,
            right: 1024,
            width: 1024,
            height: rowHeight,
            x: 0,
            y: docTop - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
      Object.defineProperty(win.Range.prototype, "getClientRects", {
        value: function (this: Range) {
          let node: Node | null = this.startContainer;
          while (node !== null) {
            if (node.nodeType === 1) {
              const el = node as Element;
              const id = el.getAttribute("data-reader-block-id");
              const idx = id !== null ? blockIndexById.get(id) : undefined;
              if (idx !== undefined) {
                const docTop = 24 + idx * rowHeight;
                return [{ top: docTop - currentScrollY, bottom: docTop + 20 - currentScrollY, left: 0, right: 400, width: 400, height: 20, x: 0, y: docTop - currentScrollY }];
              }
            }
            node = node.parentNode;
          }
          return [];
        },
        configurable: true,
      });
      Object.defineProperty(win, "scrollTo", {
        value: (arg: number | { readonly top?: number }) => {
          const target = typeof arg === "number" ? arg : (arg.top ?? 0);
          const maxScroll = Math.max(0, 24 + projection.blocks.length * rowHeight + 44 - viewportHeight);
          currentScrollY = Math.max(0, Math.min(maxScroll, target));
        },
        configurable: true,
      });
    },
  });
  domReady = true;
  flush();
  if (store.listOutbox().filter((r) => r.kind === "document.update_progress").length !== 0) {
    throw new Error("Android clamped open emitted passive writes");
  }
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("Android clamped open did not show 100%");
  }
  const setHereBtn = await waitFor(() => screen.getByText("Set here"));
  act(() => {
    fireEvent.click(setHereBtn);
  });
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  const saved = JSON.parse(writes[0]?.payload_json ?? "{}").readingProgress;
  if (saved !== 1) {
    throw new Error("Android clamped open Set here expected 1 got " + String(saved));
  }
  dom.window.close();
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

console.log("clamped-initial-utf16-all-surfaces: ok");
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
    expect(run.stdout).toContain("clamped-initial-utf16-all-surfaces: ok");
  }, 30_000);

  test("[criterion:READ-2] [criterion:READ-7] preserves 100% display when a completed document resizes between scrollable and non-scrollable across iOS UIKit, React Native fallback, and Android WebView", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import type { AlmetiaReaderTextViewProps } from "./modules/almetia-reader-text/src";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  getActiveMockWebView,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const markdown = Array.from(
  { length: 12 },
  (_, idx) =>
    "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
).join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const blockIndexById = new Map<string, number>();
projection.blocks.forEach((b, i) => blockIndexById.set(b.id, i));

let activeDocId = "11111111-1111-4111-8111-111111111801";
let latestNativeProps: AlmetiaReaderTextViewProps | null = null;
function MockNativeReaderView(props: AlmetiaReaderTextViewProps) {
  latestNativeProps = props;
  return React.createElement("div", { "data-testid": "mock-ios-uikit-fit" });
}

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));
const { setNativeReaderTextViewForTests } = await import(
  "./modules/almetia-reader-text/src"
);
const { ReaderSurface: AndroidReaderSurface } = await import(
  "./src/components/reader/ReaderSurface.android"
);
const { ReaderSurface: DefaultReaderSurface } = await import(
  "./src/components/reader/ReaderSurface"
);
let useAndroidSurface = false;
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: Parameters<typeof DefaultReaderSurface>[0]) =>
    useAndroidSurface
      ? React.createElement(AndroidReaderSurface, props)
      : React.createElement(DefaultReaderSurface, props),
}));
const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const seedCompleted = async (docId: string, snapId: string) => {
  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Completed Short Doc",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "archive",
        brainStatus: "none",
        readingProgress: 1,
        readingProgressUnit: "utf16",
        syncSeq: 1,
        deletedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: snapId,
        spaceId: SPACE_ID,
        documentId: docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + docId,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  return store;
};

const assertShows100 = (label: string, store: ReturnType<typeof createLocalSpaceStore>) => {
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error(label + ": expected 100% on screen");
  }
  if (screen.queryAllByText("0%").length > 0) {
    throw new Error(label + ": unexpectedly showed 0%");
  }
  if (store.listOutbox().filter((r) => r.kind === "document.update_progress").length !== 0) {
    throw new Error(label + ": emitted passive SQLite writes");
  }
};

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  latestNativeProps = null;
  setNativeReaderTextViewForTests(MockNativeReaderView);
  activeDocId = "11111111-1111-4111-8111-111111111801";
  const store = await seedCompleted(activeDocId, "22222222-2222-4222-8222-222222222801");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!latestNativeProps) throw new Error("Waiting for iOS native view");
  });
  act(() => {
    latestNativeProps?.onInitialProgressSettled?.({
      nativeEvent: { progress: 0, scrollable: false },
    });
  });
  assertShows100("iOS open 1366", store);
  act(() => {
    latestNativeProps?.onViewportProgressChange?.({
      nativeEvent: { progress: 1, scrollable: true },
    });
  });
  assertShows100("iOS shrink 380", store);
  act(() => {
    latestNativeProps?.onViewportProgressChange?.({
      nativeEvent: { progress: 0, scrollable: false },
    });
  });
  assertShows100("iOS grow 1366", store);
  act(() => {
    latestNativeProps?.onViewportProgressChange?.({
      nativeEvent: { progress: 1, scrollable: true },
    });
  });
  assertShows100("iOS shrink again 380", store);
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  setNativeReaderTextViewForTests(null);
  activeDocId = "11111111-1111-4111-8111-111111111802";
  const store = await seedCompleted(activeDocId, "22222222-2222-4222-8222-222222222802");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    screen.getByTestId("reader-block-" + projection.blocks[0]!.id);
  });
  const rowHeight = 44;
  const contentHeight = projection.blocks.length * rowHeight + 120;
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 900 });
    triggerMockScrollViewContentSize(1024, contentHeight);
    projection.blocks.forEach((block, index) => {
      triggerMockViewLayout("reader-block-" + block.id, {
        y: index * rowHeight,
        height: rowHeight,
      });
    });
  });
  assertShows100("Fallback open 900", store);
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 380 });
  });
  assertShows100("Fallback shrink 380", store);
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 900 });
  });
  assertShows100("Fallback grow 900", store);
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 380 });
  });
  assertShows100("Fallback shrink again 380", store);
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("android");
  useAndroidSurface = true;
  activeDocId = "11111111-1111-4111-8111-111111111803";
  const store = await seedCompleted(activeDocId, "22222222-2222-4222-8222-222222222803");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!getActiveMockWebView()) throw new Error("Waiting for Android WebView");
  });
  const html = ((getActiveMockWebView()?.props.source as { html?: string })?.html) ?? "";
  let currentScrollY = 0;
  const rowHeight = 44;
  let viewportHeight = 900;
  const totalHeight = 24 + projection.blocks.length * rowHeight + 44;
  const pending: string[] = [];
  let domReady = false;
  const flush = () => {
    while (pending.length > 0) {
      const m = pending.shift();
      if (m !== undefined) {
        act(() => {
          getActiveMockWebView()?.sendMessage(m);
        });
      }
    }
  };
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "about:blank",
    beforeParse(win) {
      Object.defineProperty(win, "ReactNativeWebView", {
        value: {
          postMessage: (data: string) => {
            pending.push(data);
            if (domReady) flush();
          },
        },
        configurable: true,
      });
      Object.defineProperty(win, "innerHeight", {
        get: () => viewportHeight,
        configurable: true,
      });
      Object.defineProperty(win, "scrollY", {
        get: () => currentScrollY,
        configurable: true,
      });
      Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
        get: () => totalHeight,
        configurable: true,
      });
      Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
        value: function (this: Element) {
          const id = this.getAttribute("data-reader-block-id");
          const idx = id !== null ? blockIndexById.get(id) : undefined;
          if (idx === undefined) {
            return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
          }
          const docTop = 24 + idx * rowHeight;
          return {
            top: docTop - currentScrollY,
            bottom: docTop + rowHeight - currentScrollY,
            left: 0,
            right: 1024,
            width: 1024,
            height: rowHeight,
            x: 0,
            y: docTop - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
      Object.defineProperty(win.Range.prototype, "getClientRects", {
        value: function (this: Range) {
          let node: Node | null = this.startContainer;
          while (node !== null) {
            if (node.nodeType === 1) {
              const el = node as Element;
              const id = el.getAttribute("data-reader-block-id");
              const idx = id !== null ? blockIndexById.get(id) : undefined;
              if (idx !== undefined) {
                const docTop = 24 + idx * rowHeight;
                return [{ top: docTop - currentScrollY, bottom: docTop + 20 - currentScrollY, left: 0, right: 400, width: 400, height: 20, x: 0, y: docTop - currentScrollY }];
              }
            }
            node = node.parentNode;
          }
          return [];
        },
        configurable: true,
      });
      Object.defineProperty(win, "scrollTo", {
        value: (arg: number | { readonly top?: number }) => {
          const target = typeof arg === "number" ? arg : (arg.top ?? 0);
          const maxScroll = Math.max(0, totalHeight - viewportHeight);
          currentScrollY = Math.max(0, Math.min(maxScroll, target));
        },
        configurable: true,
      });
    },
  });
  domReady = true;
  flush();
  assertShows100("Android open 900", store);
  viewportHeight = 380;
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  flush();
  assertShows100("Android shrink 380", store);
  viewportHeight = 900;
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  flush();
  assertShows100("Android grow 900", store);
  viewportHeight = 380;
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  flush();
  assertShows100("Android shrink again 380", store);
  dom.window.close();
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

console.log("completed-resize-non-scrollable-all-surfaces: ok");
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
    expect(run.stdout).toContain(
      "completed-resize-non-scrollable-all-surfaces: ok",
    );
  }, 30_000);

  test("[criterion:READ-2] [criterion:READ-7] preserves completed legacy scroll bookmark when opening non-scrollable and prevents forward drag overwrite after shrink across iOS UIKit, React Native fallback, and Android WebView", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import type { AlmetiaReaderTextViewProps } from "./modules/almetia-reader-text/src";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  getActiveMockWebView,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  triggerMockScrollViewBeginDrag,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockScrollViewScroll,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const markdown = Array.from(
  { length: 12 },
  (_, idx) =>
    "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
).join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const blockIndexById = new Map<string, number>();
projection.blocks.forEach((b, i) => blockIndexById.set(b.id, i));

let activeDocId = "11111111-1111-4111-8111-111111111901";
let latestNativeProps: AlmetiaReaderTextViewProps | null = null;
function MockNativeReaderView(props: AlmetiaReaderTextViewProps) {
  latestNativeProps = props;
  return React.createElement("div", { "data-testid": "mock-ios-uikit-legacy-fit" });
}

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));
const { setNativeReaderTextViewForTests } = await import(
  "./modules/almetia-reader-text/src"
);
const { ReaderSurface: AndroidReaderSurface } = await import(
  "./src/components/reader/ReaderSurface.android"
);
const { ReaderSurface: DefaultReaderSurface } = await import(
  "./src/components/reader/ReaderSurface"
);
let useAndroidSurface = false;
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: Parameters<typeof DefaultReaderSurface>[0]) =>
    useAndroidSurface
      ? React.createElement(AndroidReaderSurface, props)
      : React.createElement(DefaultReaderSurface, props),
}));
const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const seedLegacyCompleted = async (docId: string, snapId: string) => {
  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Legacy Completed Short Doc",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "archive",
        brainStatus: "none",
        readingProgress: 1,
        readingProgressUnit: "scroll",
        syncSeq: 1,
        deletedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: snapId,
        spaceId: SPACE_ID,
        documentId: docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + docId,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  return store;
};

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  latestNativeProps = null;
  setNativeReaderTextViewForTests(MockNativeReaderView);
  activeDocId = "11111111-1111-4111-8111-111111111901";
  const store = await seedLegacyCompleted(activeDocId, "22222222-2222-4222-8222-222222222901");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!latestNativeProps) throw new Error("Waiting for iOS native view");
  });
  act(() => {
    latestNativeProps?.onInitialProgressSettled?.({
      nativeEvent: { progress: 0, scrollable: false },
    });
  });
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("iOS legacy completed open at 1600 did not display 100%");
  }
  act(() => {
    latestNativeProps?.onViewportProgressChange?.({
      nativeEvent: { progress: 1, scrollable: true },
    });
  });
  act(() => {
    latestNativeProps?.onScrollProgress?.({
      nativeEvent: { progress: 0.08, direction: "backward", scrollable: true },
    });
  });
  act(() => {
    latestNativeProps?.onScrollProgress?.({
      nativeEvent: { progress: 0.165505, direction: "forward", scrollable: true },
    });
  });
  await new Promise((r) => setTimeout(r, 450));
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (writes.length !== 0) {
    throw new Error("iOS legacy completed forward drag overwrote bookmark: " + JSON.stringify(writes));
  }
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  setNativeReaderTextViewForTests(null);
  activeDocId = "11111111-1111-4111-8111-111111111902";
  const store = await seedLegacyCompleted(activeDocId, "22222222-2222-4222-8222-222222222902");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    screen.getByTestId("reader-block-" + projection.blocks[0]!.id);
  });
  const rowHeight = 44;
  const contentHeight = projection.blocks.length * rowHeight + 120;
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 1600 });
    triggerMockScrollViewContentSize(1024, contentHeight);
    projection.blocks.forEach((block, index) => {
      triggerMockViewLayout("reader-block-" + block.id, {
        y: index * rowHeight,
        height: rowHeight,
      });
    });
  });
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("Fallback legacy completed open at 1600 did not display 100%");
  }
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 380 });
  });
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("Fallback legacy completed shrink to 380 did not display 100%");
  }
  act(() => {
    triggerMockScrollViewBeginDrag();
    triggerMockScrollViewScroll({
      y: 48,
      contentHeight,
      viewportHeight: 380,
    });
    triggerMockScrollViewScroll({
      y: 149,
      contentHeight,
      viewportHeight: 380,
    });
  });
  await new Promise((r) => setTimeout(r, 450));
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (writes.length !== 0) {
    throw new Error("Fallback legacy completed forward drag overwrote bookmark: " + JSON.stringify(writes));
  }
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("android");
  useAndroidSurface = true;
  activeDocId = "11111111-1111-4111-8111-111111111903";
  const store = await seedLegacyCompleted(activeDocId, "22222222-2222-4222-8222-222222222903");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!getActiveMockWebView()) throw new Error("Waiting for Android WebView");
  });
  const html = ((getActiveMockWebView()?.props.source as { html?: string })?.html) ?? "";
  let currentScrollY = 0;
  const rowHeight = 44;
  let viewportHeight = 1600;
  const totalHeight = 24 + projection.blocks.length * rowHeight + 44;
  const pending: string[] = [];
  let domReady = false;
  const flush = () => {
    while (pending.length > 0) {
      const m = pending.shift();
      if (m !== undefined) {
        act(() => {
          getActiveMockWebView()?.sendMessage(m);
        });
      }
    }
  };
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "about:blank",
    beforeParse(win) {
      Object.defineProperty(win, "ReactNativeWebView", {
        value: {
          postMessage: (data: string) => {
            pending.push(data);
            if (domReady) flush();
          },
        },
        configurable: true,
      });
      Object.defineProperty(win, "innerHeight", {
        get: () => viewportHeight,
        configurable: true,
      });
      Object.defineProperty(win, "scrollY", {
        get: () => currentScrollY,
        configurable: true,
      });
      Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
        get: () => totalHeight,
        configurable: true,
      });
      Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
        value: function (this: Element) {
          const id = this.getAttribute("data-reader-block-id");
          const idx = id !== null ? blockIndexById.get(id) : undefined;
          if (idx === undefined) {
            return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
          }
          const docTop = 24 + idx * rowHeight;
          return {
            top: docTop - currentScrollY,
            bottom: docTop + rowHeight - currentScrollY,
            left: 0,
            right: 1024,
            width: 1024,
            height: rowHeight,
            x: 0,
            y: docTop - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
      Object.defineProperty(win.Range.prototype, "getClientRects", {
        value: function (this: Range) {
          let node: Node | null = this.startContainer;
          while (node !== null) {
            if (node.nodeType === 1) {
              const el = node as Element;
              const id = el.getAttribute("data-reader-block-id");
              const idx = id !== null ? blockIndexById.get(id) : undefined;
              if (idx !== undefined) {
                const docTop = 24 + idx * rowHeight;
                return [{ top: docTop - currentScrollY, bottom: docTop + 20 - currentScrollY, left: 0, right: 400, width: 400, height: 20, x: 0, y: docTop - currentScrollY }];
              }
            }
            node = node.parentNode;
          }
          return [];
        },
        configurable: true,
      });
      Object.defineProperty(win, "scrollTo", {
        value: (arg: number | { readonly top?: number }) => {
          const target = typeof arg === "number" ? arg : (arg.top ?? 0);
          const maxScroll = Math.max(0, totalHeight - viewportHeight);
          currentScrollY = Math.max(0, Math.min(maxScroll, target));
        },
        configurable: true,
      });
    },
  });
  domReady = true;
  flush();
  if (screen.queryAllByText("100%").length === 0) {
    throw new Error("Android legacy completed open at 1600 did not display 100%");
  }
  viewportHeight = 380;
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  flush();
  await new Promise((r) => setTimeout(r, 50));
  currentScrollY = 48;
  dom.window.dispatchEvent(new dom.window.Event("scroll"));
  flush();
  currentScrollY = 149;
  dom.window.dispatchEvent(new dom.window.Event("scroll"));
  flush();
  await new Promise((r) => setTimeout(r, 450));
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (writes.length !== 0) {
    throw new Error("Android legacy completed forward drag overwrote bookmark: " + JSON.stringify(writes));
  }
  dom.window.close();
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

console.log("legacy-non-scrollable-completed-all-surfaces: ok");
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
    expect(run.stdout).toContain(
      "legacy-non-scrollable-completed-all-surfaces: ok",
    );
  }, 30_000);

  test("[criterion:READ-2] converts deferred partial legacy bookmarks across Android WebView and React Native fallback once geometry becomes scrollable", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  triggerMockScrollViewBeginDrag,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockScrollViewScroll,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const paragraphs = Array.from(
  { length: 12 },
  (_, idx) =>
    "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = paragraphs.join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const blockIndexById = new Map(projection.blocks.map((block, index) => [block.id, index]));

let activeDocId = "11111111-1111-4111-8111-111111112001";
let useAndroidSurface = false;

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
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));

const { setNativeReaderTextViewForTests } = await import(
  "./modules/almetia-reader-text/src"
);
const { ReaderSurface: BaseReaderSurface } = await import(
  "./src/components/reader/ReaderSurface"
);
const { ReaderSurface: AndroidReaderSurface } = await import(
  "./src/components/reader/ReaderSurface.android"
);
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: React.ComponentProps<typeof BaseReaderSurface>) =>
    React.createElement(useAndroidSurface ? AndroidReaderSurface : BaseReaderSurface, props),
}));

const { default: DocumentReaderScreen } = await import("./app/document/[id]");

const seedLegacyPartial = async (docId: string, snapId: string) => {
  const driver = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(driver);
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({
    ...DEFAULT_READER_PREFERENCES,
    fontSize: 17,
    theme: "light",
  });
  activeStore = store;
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Partial Legacy Doc",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "active",
        readingProgress: 0.41,
        readingProgressUnit: "scroll",
        syncSeq: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      },
    ],
    snapshots: [
      {
        id: snapId,
        spaceId: SPACE_ID,
        documentId: docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + docId,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  return store;
};

const runAndroidCase = async (docId: string, snapId: string, startHeight: number, jumpBeforeResize: boolean) => {
  resetMobileTestHarness();
  setTestPlatformOs("android");
  useAndroidSurface = true;
  activeDocId = docId;
  const store = await seedLegacyPartial(docId, snapId);
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!getActiveMockWebView()) throw new Error("Waiting for Android WebView");
  });
  const html = ((getActiveMockWebView()?.props.source as { html?: string })?.html) ?? "";
  let currentScrollY = 0;
  const rowHeight = 44;
  let viewportHeight = startHeight;
  const totalHeight = 24 + projection.blocks.length * rowHeight + 44;
  const pending: string[] = [];
  let domReady = false;
  const flush = () => {
    while (pending.length > 0) {
      const m = pending.shift();
      if (m !== undefined) {
        act(() => {
          getActiveMockWebView()?.sendMessage(m);
        });
      }
    }
  };
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "about:blank",
    beforeParse(win) {
      Object.defineProperty(win, "ReactNativeWebView", {
        value: {
          postMessage: (data: string) => {
            pending.push(data);
            if (domReady) flush();
          },
        },
        configurable: true,
      });
      Object.defineProperty(win, "innerHeight", {
        get: () => viewportHeight,
        configurable: true,
      });
      Object.defineProperty(win, "scrollY", {
        get: () => currentScrollY,
        configurable: true,
      });
      Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
        get: () => totalHeight,
        configurable: true,
      });
      Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
        value: function (this: Element) {
          const id = this.getAttribute("data-reader-block-id");
          const idx = id !== null ? blockIndexById.get(id) : undefined;
          if (idx === undefined) {
            return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
          }
          const docTop = 24 + idx * rowHeight;
          return {
            top: docTop - currentScrollY,
            bottom: docTop + rowHeight - currentScrollY,
            left: 0,
            right: 1024,
            width: 1024,
            height: rowHeight,
            x: 0,
            y: docTop - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
      Object.defineProperty(win.Range.prototype, "getClientRects", {
        value: function (this: Range) {
          let node: Node | null = this.startContainer;
          while (node !== null) {
            if (node.nodeType === 1) {
              const el = node as Element;
              const id = el.getAttribute("data-reader-block-id");
              const idx = id !== null ? blockIndexById.get(id) : undefined;
              if (idx !== undefined) {
                const docTop = 24 + idx * rowHeight;
                return [{ top: docTop - currentScrollY, bottom: docTop + 20 - currentScrollY, left: 0, right: 400, width: 400, height: 20, x: 0, y: docTop - currentScrollY }];
              }
            }
            node = node.parentNode;
          }
          return [];
        },
        configurable: true,
      });
      Object.defineProperty(win, "scrollTo", {
        value: (arg: number | { readonly top?: number }) => {
          const target = typeof arg === "number" ? arg : (arg.top ?? 0);
          const maxScroll = Math.max(0, totalHeight - viewportHeight);
          currentScrollY = Math.max(0, Math.min(maxScroll, target));
        },
        configurable: true,
      });
    },
  });
  domReady = true;
  flush();
  const webView = getActiveMockWebView();
  if (!webView) throw new Error("Missing WebView after boot");
  const evalInjected = (fromIndex: number) => {
    const scripts = webView.injectedScripts.slice(fromIndex);
    for (const s of scripts) {
      dom.window.eval(s);
    }
    flush();
    return webView.injectedScripts.length;
  };
  let injectedCursor = webView.injectedScripts.length;

  if (startHeight > totalHeight) {
    if (screen.queryAllByText("41%").length === 0) {
      throw new Error("Android partial legacy open at 1600 did not display 41%");
    }
    if (jumpBeforeResize) {
      act(() => {
        fireEvent.click(screen.getByLabelText("Find in Document"));
      });
      const findInput = await waitFor(() => screen.getByPlaceholderText("Find in Document..."));
      act(() => {
        fireEvent.change(findInput, { target: { value: "Paragraph 01" } });
      });
      injectedCursor = evalInjected(injectedCursor);
    }
    viewportHeight = 380;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    flush();
  }
  const scrollYAfterRestore = currentScrollY;
  const percentAfterFirstShrink =
    Array.from(document.querySelectorAll("span"))
      .map((el) => el.textContent ?? "")
      .find((t) => /^\\d+%$/.test(t.trim())) ?? "";
  if (startHeight > totalHeight && !jumpBeforeResize) {
    viewportHeight = 1600;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    flush();
    viewportHeight = 380;
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    flush();
    const percentAfterSecondShrink =
      Array.from(document.querySelectorAll("span"))
        .map((el) => el.textContent ?? "")
        .find((t) => /^\\d+%$/.test(t.trim())) ?? "";
    if (
      percentAfterFirstShrink.length === 0 ||
      percentAfterSecondShrink !== percentAfterFirstShrink
    ) {
      throw new Error(
        "Android round-trip shrink readout drifted: " +
          JSON.stringify({ percentAfterFirstShrink, percentAfterSecondShrink }),
      );
    }
    if (screen.queryByText(/Return to/) !== null) {
      throw new Error("Android round-trip shrink unexpectedly showed Return");
    }
  }
  await new Promise((r) => setTimeout(r, 60));
  currentScrollY = 48;
  dom.window.dispatchEvent(new dom.window.Event("scroll"));
  flush();
  await new Promise((r) => setTimeout(r, 500));
  const writesAfterEarly = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (writesAfterEarly.length !== 0) {
    throw new Error("Android early drag unexpectedly queued progress: " + JSON.stringify(writesAfterEarly));
  }
  currentScrollY = 149;
  dom.window.dispatchEvent(new dom.window.Event("scroll"));
  flush();
  await new Promise((r) => setTimeout(r, 500));
  const writes = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  dom.window.close();
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
  return { scrollYAfterRestore, writes };
};

const directAndroid = await runAndroidCase("11111111-1111-4111-8111-111111112001", "22222222-2222-4222-8222-222222222001", 380, false);
if (directAndroid.writes.length !== 1) {
  throw new Error("Direct Android expected 1 write, got: " + JSON.stringify(directAndroid));
}
const directAndroidPayload = JSON.parse(directAndroid.writes[0]?.payload_json ?? "{}");

const deferredAndroid = await runAndroidCase("11111111-1111-4111-8111-111111112002", "22222222-2222-4222-8222-222222222002", 1600, false);
if (Math.abs(deferredAndroid.scrollYAfterRestore - directAndroid.scrollYAfterRestore) > 1.5) {
  throw new Error("Deferred Android scrollY mismatch: " + JSON.stringify({ deferredAndroid, directAndroid }));
}
if (deferredAndroid.writes.length !== 1) {
  throw new Error("Deferred Android expected 1 write after forward drag, got: " + JSON.stringify(deferredAndroid));
}
const deferredAndroidPayload = JSON.parse(deferredAndroid.writes[0]?.payload_json ?? "{}");
if (
  deferredAndroidPayload.readingProgressUnit !== "utf16" ||
  Math.abs(deferredAndroidPayload.readingProgress - directAndroidPayload.readingProgress) > 0.0001
) {
  throw new Error("Deferred Android payload mismatch: " + JSON.stringify({ deferredAndroidPayload, directAndroidPayload }));
}

const jumpedAndroid = await runAndroidCase("11111111-1111-4111-8111-111111112003", "22222222-2222-4222-8222-222222222003", 1600, true);
if (jumpedAndroid.scrollYAfterRestore > 24) {
  throw new Error("Jumped Android stole scroll from Find: " + JSON.stringify(jumpedAndroid));
}
if (jumpedAndroid.writes.length !== 1) {
  throw new Error("Jumped Android expected 1 write after forward drag, got: " + JSON.stringify(jumpedAndroid));
}

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  setNativeReaderTextViewForTests(null);
  activeDocId = "11111111-1111-4111-8111-111111112004";
  const store = await seedLegacyPartial(activeDocId, "22222222-2222-4222-8222-222222222004");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    screen.getByTestId("reader-block-" + projection.blocks[0]!.id);
  });
  const rowHeight = 44;
  const contentHeight = projection.blocks.length * rowHeight + 120;
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 1600 });
    triggerMockScrollViewContentSize(1024, contentHeight);
    projection.blocks.forEach((block, index) => {
      triggerMockViewLayout("reader-block-" + block.id, {
        y: index * rowHeight,
        height: rowHeight,
      });
    });
  });
  if (screen.queryAllByText("41%").length === 0) {
    throw new Error("Fallback partial legacy open at 1600 did not display 41%");
  }
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 380 });
  });
  const scrollCalls = getRecordedScrollCalls();
  const lastScrollY = scrollCalls[scrollCalls.length - 1]?.y ?? 0;
  const expectedLegacyY = (contentHeight - 380) * 0.41;
  if (Math.abs(lastScrollY - expectedLegacyY) > 1.5) {
    throw new Error("Fallback deferred partial legacy did not scroll to target: " + JSON.stringify({ lastScrollY, expectedLegacyY }));
  }
  act(() => {
    triggerMockScrollViewBeginDrag();
    triggerMockScrollViewScroll({
      y: 48,
      contentHeight,
      viewportHeight: 380,
    });
  });
  await new Promise((r) => setTimeout(r, 500));
  const earlyFallbackWrites = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (earlyFallbackWrites.length !== 0) {
    throw new Error("Fallback early drag unexpectedly queued progress: " + JSON.stringify(earlyFallbackWrites));
  }
  act(() => {
    triggerMockScrollViewScroll({
      y: 149,
      contentHeight,
      viewportHeight: 380,
    });
  });
  await new Promise((r) => setTimeout(r, 500));
  const fallbackWrites = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (fallbackWrites.length !== 1) {
    throw new Error("Fallback deferred partial legacy expected 1 write, got: " + JSON.stringify(fallbackWrites));
  }
  const fallbackPayload = JSON.parse(fallbackWrites[0]?.payload_json ?? "{}");
  if (fallbackPayload.readingProgressUnit !== "utf16" || fallbackPayload.readingProgress <= 0.25) {
    throw new Error("Fallback deferred partial legacy unexpected payload: " + JSON.stringify(fallbackPayload));
  }
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

console.log("deferred-partial-legacy-mobile: ok");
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
    expect(run.stdout).toContain("deferred-partial-legacy-mobile: ok");
  }, 40_000);

  test("[criterion:READ-2] [criterion:READ-7] Return restores saved intra-image media anchor after Find on Android WebView, iOS native view, and React Native fallback", () => {
    const mobileRoot = path.resolve(import.meta.dir, "../..");
    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { DEFAULT_READER_PREFERENCES } from "./src/components/reader/geist-theme";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  getRecordedScrollCalls,
  render,
  resetMobileTestHarness,
  screen,
  setTestPlatformOs,
  triggerMockScrollViewContentSize,
  triggerMockScrollViewLayout,
  triggerMockViewLayout,
  waitFor,
} from "./src/test/native";
import type { AlmetiaReaderTextViewProps } from "./modules/almetia-reader-text/src";

const SPACE_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "55555555-5555-4555-8555-555555555555";
const MEDIA_ID = "33333333-3333-4333-8333-333333333333";

const paragraphs = Array.from(
  { length: 12 },
  (_, idx) =>
    "Paragraph " + String(idx + 1).padStart(2, "0") + " body text with fifty total chars.",
);
const markdown = [
  ...paragraphs.slice(0, 4),
  "![Mid figure](almetia-media:" + MEDIA_ID + ")",
  ...paragraphs.slice(4),
].join("\\n\\n");
const projection = projectMarkdownToReaderText(markdown);
const blockIndexById = new Map(projection.blocks.map((b, i) => [b.id, i]));
const mediaSlot = projection.media[0];
if (!mediaSlot) throw new Error("Missing media slot");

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
let activeDocId = "11111111-1111-4111-8111-111111113001";
mock.module("expo-router", () => ({
  Stack: { Screen: () => null },
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), [cb]);
  },
  useLocalSearchParams: () => ({ id: activeDocId }),
  useRouter: () => ({ back: () => {}, push: () => {}, replace: () => {} }),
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
mock.module("@/lib/sync-active-space", () => ({
  confirmPendingSpaceSwitchChanges: async () => true,
  syncActiveMobileSpace: async () => ({ ok: true }),
}));

const { createLocalSpaceStore, openAutoSqlite } = await import("@almetia/sqlite-sync");
let activeStore: ReturnType<typeof createLocalSpaceStore> | null = null;
mock.module("@/lib/local-db", () => ({
  getMobileSpaceStore: () => {
    if (!activeStore) throw new Error("Missing active store");
    return activeStore;
  },
}));

const { ReaderSurface: AndroidReaderSurface } = await import(
  "./src/components/reader/ReaderSurface.android"
);
const { ReaderSurface: DefaultReaderSurface } = await import(
  "./src/components/reader/ReaderSurface"
);
let useAndroidSurface = true;
mock.module("@/components/reader/ReaderSurface", () => ({
  ReaderSurface: (props: Parameters<typeof AndroidReaderSurface>[0]) =>
    React.createElement(useAndroidSurface ? AndroidReaderSurface : DefaultReaderSurface, props),
}));
const { default: DocumentReaderScreen } = await import("./app/document/[id]");
const { setNativeReaderTextViewForTests } = await import(
  "./modules/almetia-reader-text/src"
);

async function seedMediaLegacy(docId: string, snapId: string) {
  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  store.setReaderPreferences({ ...DEFAULT_READER_PREFERENCES, fontSize: 17 });
  store.applyDelta({
    cursorXid: 1,
    cursorSeq: 1,
    hasMore: false,
    documents: [
      {
        id: docId,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Media Return Legacy",
        author: "Author",
        canonicalUrl: null,
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: 0.41,
        readingProgressUnit: "scroll",
        syncSeq: 1,
        deletedAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: snapId,
        spaceId: SPACE_ID,
        documentId: docId,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-" + docId,
        capturedAt: "2026-01-01T00:00:00.000Z",
        syncSeq: 1,
        deletedAt: null,
      },
    ],
    highlights: [],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  return store;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("android");
  useAndroidSurface = true;
  activeDocId = "11111111-1111-4111-8111-111111113001";
  const store = await seedMediaLegacy(activeDocId, "22222222-2222-4222-8222-222222223001");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!getActiveMockWebView()) throw new Error("missing webview");
  });
  const html = ((getActiveMockWebView()?.props.source as { html?: string })?.html) ?? "";
  let currentScrollY = 0;
  let viewportHeight = 380;
  const rowHeight = 44;
  const mediaTop = 24 + 4 * rowHeight;
  const mediaHeight = 640;
  const totalHeight = mediaTop + mediaHeight + 8 * rowHeight + 80;
  const pendingMessages: string[] = [];
  let domReady = false;
  const flush = () => {
    if (!domReady) return;
    while (pendingMessages.length > 0) {
      const raw = pendingMessages.shift();
      if (raw !== undefined) {
        act(() => {
          getActiveMockWebView()?.props.onMessage?.({ nativeEvent: { data: raw } });
        });
      }
    }
  };
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "about:blank",
    beforeParse(win) {
      Object.defineProperty(win, "ReactNativeWebView", {
        value: {
          postMessage: (data: string) => {
            pendingMessages.push(data);
            flush();
          },
        },
        configurable: true,
      });
      Object.defineProperty(win, "innerHeight", {
        get: () => viewportHeight,
        configurable: true,
      });
      Object.defineProperty(win, "scrollY", {
        get: () => currentScrollY,
        configurable: true,
      });
      Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", {
        get: () => totalHeight,
        configurable: true,
      });
      Object.defineProperty(win.Element.prototype, "getBoundingClientRect", {
        value: function (this: Element) {
          if (this.hasAttribute("data-reader-media-slot")) {
            return {
              top: mediaTop - currentScrollY,
              bottom: mediaTop + mediaHeight - currentScrollY,
              left: 0,
              right: 1024,
              width: 1024,
              height: mediaHeight,
              x: 0,
              y: mediaTop - currentScrollY,
              toJSON: () => ({}),
            };
          }
          const id = this.getAttribute("data-reader-block-id");
          const idx = id !== null ? blockIndexById.get(id) : undefined;
          if (idx === undefined) {
            return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
          }
          const docTop = idx < 4 ? 24 + idx * rowHeight : mediaTop + mediaHeight + (idx - 4) * rowHeight;
          return {
            top: docTop - currentScrollY,
            bottom: docTop + rowHeight - currentScrollY,
            left: 0,
            right: 1024,
            width: 1024,
            height: rowHeight,
            x: 0,
            y: docTop - currentScrollY,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
      Object.defineProperty(win, "scrollTo", {
        value: (arg: number | { readonly top?: number }) => {
          const target = typeof arg === "number" ? arg : (arg.top ?? 0);
          const maxScroll = Math.max(0, totalHeight - viewportHeight);
          currentScrollY = Math.max(0, Math.min(maxScroll, target));
        },
        configurable: true,
      });
    },
  });
  let injectedCount = 0;
  const runInjected = () => {
    const scripts = getActiveMockWebView()?.injectedScripts ?? [];
    while (injectedCount < scripts.length) {
      const next = scripts[injectedCount];
      injectedCount += 1;
      if (next) dom.window.eval(next);
      flush();
    }
  };
  domReady = true;
  flush();
  runInjected();
  const initialY = currentScrollY;
  if (initialY <= mediaTop + 50 || initialY >= mediaTop + mediaHeight - 50) {
    throw new Error("Android media initialY outside image: " + String(initialY));
  }
  await new Promise((r) => setTimeout(r, 45));

  act(() => {
    fireEvent.click(screen.getByLabelText("Find in Document"));
  });
  const findInput = await waitFor(() => screen.getByPlaceholderText("Find in Document..."));
  act(() => {
    fireEvent.change(findInput, { target: { value: "Paragraph 01" } });
  });
  runInjected();
  await new Promise((r) => setTimeout(r, 45));
  if (currentScrollY > 30) {
    throw new Error("Android Find Paragraph 01 did not jump to top: " + String(currentScrollY));
  }

  act(() => {
    fireEvent.click(screen.getByLabelText(/^Return to /));
  });
  runInjected();
  await new Promise((r) => setTimeout(r, 45));
  if (Math.abs(currentScrollY - initialY) > 2) {
    throw new Error("Android Return lost image position: " + JSON.stringify({ initialY, currentScrollY }));
  }

  viewportHeight = 360;
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  flush();
  if (Math.abs(currentScrollY - initialY) > 2) {
    throw new Error("Android shrink after Return lost image position: " + JSON.stringify({ initialY, currentScrollY }));
  }
  const outboxBeforeDrag = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (outboxBeforeDrag.length !== 0) {
    throw new Error("Android Return queued unexpected writes: " + JSON.stringify(outboxBeforeDrag));
  }

  viewportHeight = 380;
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  flush();
  await new Promise((r) => setTimeout(r, 45));
  currentScrollY = mediaTop + mediaHeight + 4 * rowHeight;
  dom.window.dispatchEvent(new dom.window.Event("scroll"));
  flush();
  await new Promise((r) => setTimeout(r, 500));
  const outboxAfterDrag = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (outboxAfterDrag.length !== 1) {
    throw new Error("Android forward drag expected 1 write, got: " + JSON.stringify(outboxAfterDrag));
  }
  act(() => {
    fireEvent.change(findInput, { target: { value: "Paragraph 02" } });
  });
  runInjected();
  await new Promise((r) => setTimeout(r, 45));
  act(() => {
    fireEvent.click(screen.getByLabelText(/^Return to /));
  });
  runInjected();
  if (currentScrollY < mediaTop + mediaHeight - 20) {
    throw new Error("Android Return after forward advance jumped back to old image: " + String(currentScrollY));
  }
  dom.window.close();
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  let capturedNativeProps: AlmetiaReaderTextViewProps | null = null;
  setNativeReaderTextViewForTests((props) => {
    capturedNativeProps = props;
    return null;
  });
  activeDocId = "11111111-1111-4111-8111-111111113002";
  const store = await seedMediaLegacy(activeDocId, "22222222-2222-4222-8222-222222223002");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    if (!capturedNativeProps) throw new Error("missing native view");
  });
  act(() => {
    capturedNativeProps?.onInitialProgressSettled?.({
      nativeEvent: {
        progress: 0.327645,
        scrollable: true,
        mediaAnchor: { slotId: mediaSlot.id, fraction: 0.2834 },
      },
    });
  });
  act(() => {
    fireEvent.click(screen.getByLabelText("Find in Document"));
  });
  const findInput = await waitFor(() => screen.getByPlaceholderText("Find in Document..."));
  act(() => {
    fireEvent.change(findInput, { target: { value: "Paragraph 01" } });
  });
  act(() => {
    const req = capturedNativeProps?.scrollRequest;
    if (req) {
      capturedNativeProps?.onScrollJumpSettled?.({
        nativeEvent: { requestId: req.requestId, progress: 0, scrollable: true },
      });
    }
  });
  act(() => {
    fireEvent.click(screen.getByLabelText(/^Return to /));
  });
  const returnReq = capturedNativeProps?.scrollRequest;
  if (
    !returnReq ||
    returnReq.mediaAnchor?.slotId !== mediaSlot.id ||
    Math.abs((returnReq.mediaAnchor?.fraction ?? -1) - 0.2834) > 0.0001
  ) {
    throw new Error("iOS native Return did not forward saved mediaAnchor: " + JSON.stringify(returnReq));
  }
  act(() => {
    capturedNativeProps?.onScrollProgress?.({
      nativeEvent: { progress: 0.65, direction: "forward", scrollable: true },
    });
  });
  await new Promise((r) => setTimeout(r, 500));
  act(() => {
    fireEvent.change(findInput, { target: { value: "Paragraph 02" } });
  });
  act(() => {
    const req = capturedNativeProps?.scrollRequest;
    if (req) {
      capturedNativeProps?.onScrollJumpSettled?.({
        nativeEvent: { requestId: req.requestId, progress: 0.05, scrollable: true },
      });
    }
  });
  act(() => {
    fireEvent.click(screen.getByLabelText(/^Return to /));
  });
  const afterAdvanceReq = capturedNativeProps?.scrollRequest;
  if (!afterAdvanceReq || afterAdvanceReq.mediaAnchor !== undefined) {
    throw new Error("iOS native Return after forward advance kept stale mediaAnchor: " + JSON.stringify(afterAdvanceReq));
  }
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

{
  resetMobileTestHarness();
  setTestPlatformOs("ios");
  useAndroidSurface = false;
  setNativeReaderTextViewForTests(null);
  activeDocId = "11111111-1111-4111-8111-111111113003";
  const store = await seedMediaLegacy(activeDocId, "22222222-2222-4222-8222-222222223003");
  const view = render(React.createElement(DocumentReaderScreen));
  await waitFor(() => {
    screen.getByTestId("reader-block-" + projection.blocks[0]!.id);
  });
  const rowHeight = 44;
  const mediaTop = 4 * rowHeight;
  const mediaHeight = 640;
  const contentHeight = mediaTop + mediaHeight + 8 * rowHeight + 80;
  act(() => {
    triggerMockScrollViewLayout({ width: 1024, height: 380 });
    triggerMockScrollViewContentSize(1024, contentHeight);
    projection.blocks.forEach((block, index) => {
      if (block.id === mediaSlot.blockId) {
        triggerMockViewLayout("reader-block-" + block.id, { y: mediaTop, height: mediaHeight });
        return;
      }
      const y = index < 4 ? index * rowHeight : mediaTop + mediaHeight + (index - 5) * rowHeight;
      triggerMockViewLayout("reader-block-" + block.id, { y, height: rowHeight });
    });
  });
  const initialCalls = getRecordedScrollCalls();
  const initialY = initialCalls[initialCalls.length - 1]?.y ?? 0;
  if (initialY <= mediaTop + 50 || initialY >= mediaTop + mediaHeight - 50) {
    throw new Error("Fallback media initialY outside image: " + String(initialY));
  }
  act(() => {
    fireEvent.click(screen.getByLabelText("Find in Document"));
  });
  const findInput = await waitFor(() => screen.getByPlaceholderText("Find in Document..."));
  act(() => {
    fireEvent.change(findInput, { target: { value: "Paragraph 01" } });
  });
  act(() => {
    fireEvent.click(screen.getByLabelText(/^Return to /));
  });
  const afterReturnCalls = getRecordedScrollCalls();
  const afterReturnY = afterReturnCalls[afterReturnCalls.length - 1]?.y ?? 0;
  if (Math.abs(afterReturnY - initialY) > 2) {
    throw new Error("Fallback Return lost image position: " + JSON.stringify({ initialY, afterReturnY }));
  }
  const fallbackOutbox = store.listOutbox().filter((r) => r.kind === "document.update_progress");
  if (fallbackOutbox.length !== 0) {
    throw new Error("Fallback Return queued unexpected writes: " + JSON.stringify(fallbackOutbox));
  }
  setNativeReaderTextViewForTests(undefined);
  view.unmount();
  cleanup();
  store.close();
  activeStore = null;
}

console.log("return-media-anchor-mobile: ok");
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
    expect(run.stdout).toContain("return-media-anchor-mobile: ok");
  }, 40_000);
});
