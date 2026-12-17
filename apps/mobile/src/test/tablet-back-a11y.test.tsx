import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { createInitialDualProgressState } from "@almetia/schemas";
import {
  createLocalSpaceStore,
  flushOutbox,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import { useState } from "react";
import { z } from "zod";
import {
  BACK_LAYER_PRIORITY,
  type BackLayerKind,
  type BackLayerRegistration,
  dispatchBackLayer,
} from "../lib/back-layer";
import {
  notifyMobileSpaceViewChange,
  resetMobileSpaceVerificationState,
} from "../lib/mobile-space-view";
import { resetMobileSessionUser } from "../lib/sync-lifecycle";
import {
  createTabletShellState,
  reconcileTabletShellState,
  resolveActiveMobileTabFromPathname,
  resolveTabletLayout,
} from "../lib/tablet-layout";
import {
  act,
  cleanup,
  fireEvent,
  getLastTabsTabBarStyle,
  getRecordedAccessibilityFocusTags,
  getRecordedAnnouncements,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockPathname,
  setMockRouteParams,
  setMockScreenFocused,
  setTestPlatformOs,
  setTestReduceMotion,
  setTestWindowDimensions,
  triggerMockHardwareBackPress,
  waitFor,
} from "./native";

const MOBILE_ROOT = path.resolve(import.meta.dir, "../..");
const USER_ID = "user-s3-nav-1";
const SPACE_ID = "11111111-1111-4111-8111-111111111111";
const DOC_ID = "22222222-2222-4222-8222-222222222222";
const SNAP_ID = "33333333-3333-4333-8333-333333333333";
const HL_A = "44444444-4444-4444-8444-444444444441";
const HL_B = "44444444-4444-4444-8444-444444444442";

installMobileAppTestMocks();

const { findNodeHandle } = await import("react-native");

let currentStore: ReturnType<typeof createLocalSpaceStore> | null = null;

const { MobileThemeProvider } = await import("../theme/theme-context");
const { TabletShell } = await import("../components/TabletShell");
const { NativeContextMenu } = await import("../ui/native/controls");
const { ReaderPreferencesSheet } =
  await import("../components/reader/ReaderPreferencesSheet");
const { ReaderFindBar } = await import("../components/reader/ReaderFindBar");
const { ReaderDualProgressBar } =
  await import("../components/reader/ReaderDualProgressBar");
const { ReaderTocDrawer } =
  await import("../components/reader/ReaderTocDrawer");
const { DEFAULT_READER_PREFERENCES, GEIST_MOBILE_PALETTES } =
  await import("../components/reader/geist-theme");
const { default: TabsLayout } = await import("../../app/(tabs)/_layout");
const { default: MobileHighlightsScreen } =
  await import("../../app/highlights");
const { default: MobileLoginScreen } = await import("../../app/login");

async function seedHighlightsStore() {
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  const db = await openAutoSqlite(":memory:");
  const store = createLocalSpaceStore(db);
  store.initSchema();
  store.setActiveSpaceOwner(SPACE_ID, USER_ID);
  const now = "2026-12-18T12:00:00.000Z";
  const markdown = [
    "# Systems Thinking",
    "",
    "Feedback loops stabilize adaptive reading environments across form factors.",
    "",
    "## Accessibility",
    "",
    "Clear roles, focus return, and reduced motion keep every Reader control dependable.",
  ].join("\n");

  store.applyDelta({
    cursorXid: 10,
    cursorSeq: 10,
    hasMore: false,
    documents: [
      {
        id: DOC_ID,
        spaceId: SPACE_ID,
        kind: "article",
        title: "Adaptive Reading Systems",
        author: "M. Reader",
        canonicalUrl: "https://example.com/adaptive-reading",
        fetchStatus: "ready",
        readingStatus: "inbox",
        brainStatus: "none",
        readingProgress: 0.25,
        readingProgressUnit: "utf16",
        syncSeq: 1,
        deletedAt: null,
        updatedAt: now,
      },
    ],
    snapshots: [
      {
        id: SNAP_ID,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        markdownContent: markdown,
        extractedWith: "defuddle",
        contentHash: "hash-snap-nav",
        capturedAt: now,
        syncSeq: 2,
        deletedAt: null,
      },
    ],
    highlights: [
      {
        id: HL_A,
        spaceId: SPACE_ID,
        documentId: DOC_ID,
        text: "Feedback loops stabilize adaptive reading environments across form factors.",
        note: "Key thesis",
        color: "amber",
        locationStart: "offset:18",
        contentHash: "hash-hl-a",
        anchor: {
          snapshotId: SNAP_ID,
          startOffset: 18,
          endOffset: 92,
          exact:
            "Feedback loops stabilize adaptive reading environments across form factors.",
          prefix: "Systems Thinking\n\n",
          suffix: "\n\nAccessibility",
        },
        syncSeq: 3,
        deletedAt: null,
        updatedAt: now,
      },
      {
        id: HL_B,
        spaceId: SPACE_ID,
        documentId: null,
        text: "Clear roles and focus return keep controls dependable.",
        note: "Standalone quote",
        color: "sage",
        locationStart: null,
        contentHash: "hash-hl-b",
        anchor: null,
        syncSeq: 4,
        deletedAt: null,
        updatedAt: now,
      },
    ],
    projects: [],
    projectItems: [],
    notes: [],
    recallCards: [],
    reviewEvents: [],
  });
  currentStore = store;
  setMockMobileSpaceStore(store);
  setMockMobileAuthState({
    session: {
      access_token: "token-s3-nav",
      user: { id: USER_ID, app_metadata: { provider: "apple" } },
    },
    userEmail: "reader@example.com",
    configured: true,
    loading: false,
  });
  return store;
}

beforeEach(() => {
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
});

afterEach(() => {
  cleanup();
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  resetMobileSessionUser();
  if (currentStore !== null) {
    currentStore.close();
    currentStore = null;
  }
});

describe("S3 Tablet breakpoints, Android BackHandler stack, Reduce Motion, and Accessibility", () => {
  test("[criterion:NAV-1] [prop:reading-s3-tablet-back] resolves phone, compact tablet, and wide tablet breakpoints across 767 to 1025 px without losing selection", () => {
    const widths = [767, 768, 769, 1023, 1024, 1025] as const;
    const expectedModes = [
      "phone",
      "tablet_compact",
      "tablet_compact",
      "tablet_compact",
      "tablet_wide",
      "tablet_wide",
    ] as const;

    let state = createTabletShellState({
      width: 767,
      activeTab: "library",
      selectedItemId: HL_A,
    });

    for (let i = 0; i < widths.length; i += 1) {
      const width = widths[i];
      const expectedMode = expectedModes[i];
      if (width === undefined || expectedMode === undefined) continue;
      const layout = resolveTabletLayout(width);
      expect(layout.mode).toBe(expectedMode);
      expect(layout.showBottomTabs).toBe(expectedMode === "phone");
      expect(layout.splitDetail).toBe(expectedMode === "tablet_wide");

      state = reconcileTabletShellState(state, width);
      expect(state.layout.mode).toBe(expectedMode);
      expect(state.selectedItemId).toBe(HL_A);
      expect(state.activeTab).toBe("library");
    }

    const compactOpen = createTabletShellState({
      width: 800,
      activeTab: "more",
      selectedItemId: HL_B,
      overlaySidebarOpen: true,
    });
    expect(compactOpen.overlaySidebarOpen).toBe(true);
    const widened = reconcileTabletShellState(compactOpen, 1024);
    expect(widened.overlaySidebarOpen).toBe(false);
    expect(widened.selectedItemId).toBe(HL_B);
    expect(resolveActiveMobileTabFromPathname("/highlights")).toBe("more");
    expect(resolveActiveMobileTabFromPathname("/review")).toBe("review");
  });

  test("[criterion:NAV-1] [control:reading-s3-tablet-ui] preserves selected Highlight across live width transitions (767, 768, 769, 1023, 1024, 1025 px) and toggles Tabs bottom bar", async () => {
    await seedHighlightsStore();
    setMockRouteParams({});
    setTestWindowDimensions({ width: 767, height: 900 });

    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    const selectBtn = screen.getByLabelText(
      "Select Highlight Feedback loops stabilize adaptiv",
    );
    fireEvent.click(selectBtn);
    expect(selectBtn.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByTestId("tablet-detail-pane")).toBeNull();

    for (const width of [768, 769, 1023, 1024, 1025, 767] as const) {
      act(() => {
        setTestWindowDimensions({ width, height: 900 });
      });
      const currentSelect = screen.getByLabelText(
        "Select Highlight Feedback loops stabilize adaptiv",
      );
      expect(currentSelect.getAttribute("aria-selected")).toBe("true");
      if (width >= 1024) {
        expect(screen.getByTestId("tablet-split-pane")).toBeDefined();
        expect(screen.getByTestId("tablet-detail-pane")).toBeDefined();
        expect(screen.getByText("Highlight detail")).toBeDefined();
      } else {
        expect(screen.queryByTestId("tablet-detail-pane")).toBeNull();
      }
    }

    cleanup();
    setMockPathname("/library");
    setTestWindowDimensions({ width: 767, height: 900 });
    render(
      <MobileThemeProvider>
        <TabsLayout />
      </MobileThemeProvider>,
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("mock-tabs").getAttribute("data-tabbar-display"),
      ).toBe("flex");
    });
    expect(screen.queryByTestId("tablet-sidebar-persistent")).toBeNull();

    act(() => {
      setTestWindowDimensions({ width: 768, height: 900 });
    });
    expect(
      screen.getByTestId("mock-tabs").getAttribute("data-tabbar-display"),
    ).toBe("none");
    expect(screen.getByTestId("tablet-compact-bar")).toBeDefined();

    act(() => {
      setTestWindowDimensions({ width: 1024, height: 900 });
    });
    expect(
      screen.getByTestId("mock-tabs").getAttribute("data-tabbar-display"),
    ).toBe("none");
    expect(screen.getByTestId("tablet-sidebar-persistent")).toBeDefined();
    expect(getLastTabsTabBarStyle()?.display).toBe("none");
  });

  test("[criterion:NAV-2] [prop:reading-s3-tablet-back] dismisses modal, selection, reader_panel, overlay_sidebar, detail, router, and system in strict order with focus return", () => {
    const activeSet = new Set<BackLayerKind>(BACK_LAYER_PRIORITY);
    const dismissedOrder: string[] = [];
    const focusReturnedOrder: string[] = [];

    const shuffledOrder: readonly BackLayerKind[] = [
      "system",
      "detail",
      "reader_panel",
      "router",
      "modal",
      "overlay_sidebar",
      "selection",
    ];

    const buildLayers = (): readonly BackLayerRegistration[] =>
      shuffledOrder.map((kind) => ({
        kind,
        active: activeSet.has(kind),
        id: `layer-${kind}`,
        dismiss: () => {
          activeSet.delete(kind);
          dismissedOrder.push(kind);
        },
        returnFocus: () => {
          focusReturnedOrder.push(kind);
        },
      }));

    const expectedHandled = [
      "modal",
      "selection",
      "reader_panel",
      "overlay_sidebar",
      "detail",
      "router",
    ] as const;

    for (const expected of expectedHandled) {
      const result = dispatchBackLayer(buildLayers());
      expect(result).toEqual({
        handled: true,
        dismissedLayer: expected,
        id: `layer-${expected}`,
      });
    }

    const finalResult = dispatchBackLayer(buildLayers());
    expect(finalResult).toEqual({
      handled: false,
      dismissedLayer: "system",
    });
    expect(dismissedOrder).toEqual([...expectedHandled]);
    expect(focusReturnedOrder).toEqual([...expectedHandled]);
  });

  test("[criterion:NAV-2] [control:reading-s3-back-ui] handles Android Back on mounted TabletShell overlay sidebar and isolated Reader layers (modal, selection, panel, router, system) with focus return", async () => {
    setTestPlatformOs("android");
    setTestWindowDimensions({ width: 820, height: 1024 });

    render(
      <MobileThemeProvider>
        <TabletShell activeTab="today" activePath="/" onNavigate={() => {}}>
          <div data-testid="shell-child">Child content</div>
        </TabletShell>
      </MobileThemeProvider>,
    );

    fireEvent.click(screen.getByLabelText("Open navigation sidebar"));
    await waitFor(() => {
      expect(screen.getByTestId("tablet-sidebar-overlay")).toBeDefined();
    });

    let handled = false;
    act(() => {
      handled = triggerMockHardwareBackPress();
    });
    expect(handled).toBe(true);
    expect(screen.queryByTestId("tablet-sidebar-overlay")).toBeNull();
    expect(getRecordedAccessibilityFocusTags().length).toBeGreaterThanOrEqual(
      1,
    );
    expect(getRecordedAnnouncements()).toContain("Navigation closed");

    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  getRecordedAccessibilityFocusTags,
  getRecordedAnnouncements,
  getRecordedRouterBackCount,
  installMobileAppTestMocks,
  render,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouteParams,
  setMockRouterCanGoBack,
  setTestPlatformOs,
  triggerMockHardwareBackPress,
  waitFor,
} from "./src/test/native";

installMobileAppTestMocks();

mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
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

const { MobileThemeProvider } = await import("./src/theme/theme-context");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id]");

const USER_ID = "${USER_ID}";
const SPACE_ID = "${SPACE_ID}";
const DOC_ID = "${DOC_ID}";
const SNAP_ID = "${SNAP_ID}";
const HL_A = "${HL_A}";

setTestPlatformOs("android");
setMockRouteParams({ id: DOC_ID });
setMockRouterCanGoBack(true);
setMockMobileAuthState({
  session: { access_token: "token-s3", user: { id: USER_ID, app_metadata: {} } },
  userEmail: "reader@example.com",
  configured: true,
  loading: false,
});

const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
const now = "2026-12-18T12:00:00.000Z";
const markdown = "# Heading\\n\\nFeedback loops stabilize adaptive reading environments.\\n\\n## Next\\n\\nMore prose.";
const projected = projectMarkdownToReaderText(markdown);
const selExact = "Feedback loops";
const selStart = projected.plainText.indexOf(selExact);
const selEnd = selStart + selExact.length;
const hlExact = "Feedback loops stabilize adaptive reading environments.";
const hlStart = projected.plainText.indexOf(hlExact);
const hlEnd = hlStart + hlExact.length;
store.applyDelta({
  cursorXid: 1,
  cursorSeq: 3,
  hasMore: false,
  documents: [{
    id: DOC_ID, spaceId: SPACE_ID, kind: "article", title: "Adaptive Reader",
    author: "M. Reader", canonicalUrl: "https://example.com/a", fetchStatus: "ready",
    readingStatus: "inbox", brainStatus: "none", readingProgress: 0.2,
    readingProgressUnit: "utf16", activeSnapshotId: SNAP_ID, syncSeq: 1,
    deletedAt: null, createdAt: now, updatedAt: now,
  }],
  snapshots: [{
    id: SNAP_ID, spaceId: SPACE_ID, documentId: DOC_ID, markdownContent: markdown,
    extractedWith: "defuddle", contentHash: "h-snap", capturedAt: now, syncSeq: 2,
    deletedAt: null, createdAt: now, updatedAt: now,
  }],
  highlights: [{
    id: HL_A, spaceId: SPACE_ID, documentId: DOC_ID,
    text: hlExact,
    note: "Thesis", color: "amber", origin: "mobile_reader", locationStart: "offset:" + hlStart,
    contentHash: "h-hl", anchor: {
      snapshotId: SNAP_ID, startOffset: hlStart, endOffset: hlEnd,
      exact: hlExact,
      prefix: "Heading\\n\\n", suffix: "\\n\\nNext",
    },
    syncSeq: 3, deletedAt: null, createdAt: now, updatedAt: now,
  }],
  projects: [], projectItems: [], notes: [], recallCards: [], reviewEvents: [],
});
setMockMobileSpaceStore(store);

render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));

function readWebViewInfo() {
  const wv = getActiveMockWebView();
  if (wv === null) throw new Error("Missing Android WebView");
  const html = typeof wv.props.source === "object" && wv.props.source !== null && "html" in wv.props.source ? String(wv.props.source.html) : "";
  const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
  const documentKey = html.match(/"documentKey":"([^"]*)"/)?.[1] ?? "";
  return { wv, nonce, documentKey };
}

await waitFor(() => {
  const info = readWebViewInfo();
  if (info.nonce.length === 0 || info.documentKey.length === 0) {
    throw new Error("Waiting for Android WebView HTML");
  }
});

// Open Highlights drawer, open Actions menu modal, AND activate text selection
fireEvent.click(screen.getByLabelText("Document Highlights"));
fireEvent.click(screen.getByLabelText("Highlight actions for Feedback loops stabilize adaptiv"));
const info1 = readWebViewInfo();
act(() => {
  info1.wv.sendMessage(JSON.stringify({
    type: "selection",
    nonce: info1.nonce,
    documentKey: info1.documentKey,
    startOffset: selStart,
    endOffset: selEnd,
    exact: selExact,
  }));
});

if (screen.queryByRole("dialog") === null) throw new Error("Expected actions dialog open");
if (screen.queryByLabelText("Save Highlight") === null) throw new Error("Expected selection sheet open");

// 1. Back dismisses modal first, keeping selection and Highlights drawer open
let handled = false;
act(() => { handled = triggerMockHardwareBackPress(); });
if (!handled) throw new Error("Back #1 should dismiss modal");
if (screen.queryByRole("dialog") !== null) throw new Error("Modal must be closed after Back #1");
if (screen.queryByLabelText("Save Highlight") === null) throw new Error("Selection must stay open after Back #1");

// 2. Back dismisses selection second, keeping Highlights drawer open
act(() => { handled = triggerMockHardwareBackPress(); });
if (!handled) throw new Error("Back #2 should dismiss selection");
if (screen.queryByLabelText("Save Highlight") !== null) throw new Error("Selection must close after Back #2");
if (screen.queryByLabelText("Close Highlights list") === null) throw new Error("Highlights drawer must stay open after Back #2");

// 3. Back dismisses reader_panel third and returns focus
act(() => { handled = triggerMockHardwareBackPress(); });
if (!handled) throw new Error("Back #3 should dismiss reader_panel");
if (screen.queryByLabelText("Close Highlights list") !== null) throw new Error("Highlights drawer must close after Back #3");
if (!getRecordedAnnouncements().includes("Highlights panel closed")) throw new Error("Missing panel close announcement");
if (getRecordedAccessibilityFocusTags().length < 2) throw new Error("Expected focus restoration tags");

// Toggle quiet chrome via background tap and verify announcements
const info2 = readWebViewInfo();
act(() => {
  info2.wv.sendMessage(JSON.stringify({
    type: "background_tap",
    nonce: info2.nonce,
    documentKey: info2.documentKey,
    x: 120,
    y: 220,
  }));
});
await waitFor(() => {
  if (!getRecordedAnnouncements().includes("Reader controls hidden")) {
    throw new Error("Expected quiet chrome hidden announcement");
  }
});
const info3 = readWebViewInfo();
act(() => {
  info3.wv.sendMessage(JSON.stringify({
    type: "background_tap",
    nonce: info3.nonce,
    documentKey: info3.documentKey,
    x: 120,
    y: 220,
  }));
});
await waitFor(() => {
  if (!getRecordedAnnouncements().includes("Reader controls visible")) {
    throw new Error("Expected quiet chrome visible announcement");
  }
});

// 4. Back invokes router.back()
act(() => { handled = triggerMockHardwareBackPress(); });
if (!handled || getRecordedRouterBackCount() !== 1) throw new Error("Back #4 must invoke router.back()");

// 5. With no router history left, Back yields false to system
setMockRouterCanGoBack(false);
act(() => { handled = triggerMockHardwareBackPress(); });
if (handled) throw new Error("Back #5 must return false to Android system");

cleanup();
store.close();
console.log("reader-back-stack: ok");
`;

    const proc = Bun.spawn(["bun", "-e", script], {
      cwd: MOBILE_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, stderr || stdout).toBe(0);
    expect(stdout).toContain("reader-back-stack: ok");
  });

  test("[criterion:UX-2] [control:reading-s3-a11y-motion] gates modal animation on Reduce Motion, exposes accessibility roles, and avoids clipping heights at 2x text scale", async () => {
    setTestWindowDimensions({ width: 390, height: 844, fontScale: 2 });
    setTestReduceMotion(false);

    function MotionProbe() {
      const [prefs, setPrefs] = useState(DEFAULT_READER_PREFERENCES);
      return (
        <MobileThemeProvider>
          <NativeContextMenu
            label="Menu"
            actions={[{ id: "copy", title: "Copy item" }]}
            onAction={() => {}}
          />
          <ReaderPreferencesSheet
            preferences={prefs}
            palette={GEIST_MOBILE_PALETTES.light}
            onChange={setPrefs}
            onClose={() => {}}
          />
          <ReaderFindBar
            query="loops"
            matchCount={2}
            activeIndex={0}
            palette={GEIST_MOBILE_PALETTES.light}
            onChangeQuery={() => {}}
            onPrev={() => {}}
            onNext={() => {}}
            onClose={() => {}}
          />
          <ReaderDualProgressBar
            state={createInitialDualProgressState(0.45, true)}
            chromeVisible={true}
            explicitError={false}
            palette={GEIST_MOBILE_PALETTES.light}
            onReturnToSaved={() => {}}
            onSetSavedHere={() => {}}
          />
          <ReaderTocDrawer
            items={[
              {
                id: "h1",
                level: 1,
                text: "Systems Thinking",
                startOffset: 0,
                endOffset: 16,
              },
            ]}
            palette={GEIST_MOBILE_PALETTES.light}
            onSelectItem={() => {}}
            onClose={() => {}}
          />
          <MobileLoginScreen />
        </MobileThemeProvider>
      );
    }

    render(<MotionProbe />);

    fireEvent.click(screen.getByLabelText("Menu"));
    expect(screen.getByRole("dialog").getAttribute("data-animation-type")).toBe(
      "fade",
    );

    act(() => {
      setTestReduceMotion(true);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("dialog").getAttribute("data-animation-type"),
      ).toBe("none");
    });

    expect(screen.getByLabelText("Font Serif").getAttribute("role")).toBe(
      "button",
    );
    expect(
      screen.getByLabelText("Decrease font size").getAttribute("role"),
    ).toBe("button");
    expect(screen.getByLabelText("Previous match").getAttribute("role")).toBe(
      "button",
    );
    expect(screen.getByLabelText("Next match").getAttribute("role")).toBe(
      "button",
    );
    expect(screen.getByLabelText("Reading progress").getAttribute("role")).toBe(
      "progressbar",
    );
    expect(screen.getByLabelText("Sync Space now").getAttribute("role")).toBe(
      "button",
    );
    expect(screen.getByLabelText("Sign out").getAttribute("role")).toBe(
      "button",
    );

    const findInput = screen.getByLabelText("Find in Document");
    expect(findInput.getAttribute("data-min-height")).toBe("38");
    expect(findInput.getAttribute("data-height")).toBeNull();
  });

  test("opening Highlight A by route link then selecting B selects B alone across all six widths and Android Back clears both", async () => {
    await seedHighlightsStore();
    setTestPlatformOs("android");
    setMockRouteParams({ highlightId: HL_A });
    setTestWindowDimensions({ width: 1024, height: 900 });

    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    const labelA = "Select Highlight Feedback loops stabilize adaptiv";
    const labelB = "Select Highlight Clear roles and focus return kee";

    expect(screen.getByLabelText(labelA).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.getByLabelText(labelB).getAttribute("aria-selected")).toBe(
      "false",
    );

    fireEvent.click(screen.getByLabelText(labelB));

    for (const width of [767, 768, 769, 1023, 1024, 1025] as const) {
      act(() => {
        setTestWindowDimensions({ width, height: 900 });
      });
      expect(screen.getByLabelText(labelA).getAttribute("aria-selected")).toBe(
        "false",
      );
      expect(screen.getByLabelText(labelB).getAttribute("aria-selected")).toBe(
        "true",
      );
    }

    let handled = false;
    act(() => {
      handled = triggerMockHardwareBackPress();
    });
    expect(handled).toBe(true);
    expect(screen.getByLabelText(labelA).getAttribute("aria-selected")).toBe(
      "false",
    );
    expect(screen.getByLabelText(labelB).getAttribute("aria-selected")).toBe(
      "false",
    );
    expect(screen.queryByText("Highlight detail")).toBeNull();
  });

  test("keeps TabletShell overlay sidebar closed after resizing from 768 px to 1024 px and back to 768 px", async () => {
    setTestWindowDimensions({ width: 768, height: 1024 });

    render(
      <MobileThemeProvider>
        <TabletShell activeTab="today" activePath="/" onNavigate={() => {}}>
          <div data-testid="shell-child">Child content</div>
        </TabletShell>
      </MobileThemeProvider>,
    );

    fireEvent.click(screen.getByLabelText("Open navigation sidebar"));
    await waitFor(() => {
      expect(screen.getByTestId("tablet-sidebar-overlay")).toBeDefined();
    });

    act(() => {
      setTestWindowDimensions({ width: 1024, height: 1024 });
    });
    expect(screen.queryByTestId("tablet-sidebar-overlay")).toBeNull();
    expect(screen.getByTestId("tablet-sidebar-persistent")).toBeDefined();

    act(() => {
      setTestWindowDimensions({ width: 768, height: 1024 });
    });
    expect(screen.queryByTestId("tablet-sidebar-overlay")).toBeNull();
    expect(screen.queryByTestId("tablet-sidebar-persistent")).toBeNull();
  });

  test("preserves selection and unsaved note when a Standalone Highlight draft syncs to its server ID", async () => {
    await seedHighlightsStore();
    const store = currentStore;
    if (store === null) throw new Error("Expected seeded store");
    const draftOpId = "88888888-8888-4888-8888-888888888818";
    const serverStandaloneId = "33333333-3333-4333-8333-333333333388";
    store.enqueueSyncOp(
      {
        clientOpId: draftOpId,
        kind: "highlight.standalone.create",
        text: "Offline draft passage waiting for sync.",
        provenance: "unverified",
        attributedWork: "Field Notes",
      },
      {
        spaceId: SPACE_ID,
        createdAtIso: "2026-12-18T12:00:00.000Z",
        pendingHighlightId: draftOpId,
      },
    );

    setMockRouteParams({});
    setTestWindowDimensions({ width: 1024, height: 900 });
    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    const draftRowLabel = "Select Highlight Offline draft passage waiting fo";
    fireEvent.click(screen.getByLabelText(draftRowLabel));
    expect(
      screen.getByLabelText(draftRowLabel).getAttribute("aria-selected"),
    ).toBe("true");

    const actionButtons = screen.getAllByLabelText(
      "Highlight actions for Offline draft passage waiting fo",
    );
    const listActionBtn = actionButtons[0];
    if (listActionBtn === undefined) throw new Error("Expected action button");
    fireEvent.click(listActionBtn);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "Unsaved draft note" } },
    );

    const flushRes = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "tok",
      nowIso: "2026-12-18T12:01:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: draftOpId,
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: serverStandaloneId,
                serverRecord: {
                  id: serverStandaloneId,
                  documentId: null,
                  text: "Offline draft passage waiting for sync.",
                  note: null,
                  color: "yellow",
                  provenance: "unverified",
                  attributedWork: "Field Notes",
                  syncSeq: 50,
                  syncXid: 150,
                  updatedAt: "2026-12-18T12:01:00.000Z",
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(flushRes.flushedCount).toBe(1);

    act(() => {
      notifyMobileSpaceViewChange();
    });

    expect(
      screen.getByLabelText(draftRowLabel).getAttribute("aria-selected"),
    ).toBe("true");
    expect(screen.getByText("Highlight detail")).toBeDefined();
    const rawEditor = screen.getByLabelText(
      "Highlight note editor raw Markdown",
    );
    expect("value" in rawEditor ? rawEditor.value : null).toBe(
      "Unsaved draft note",
    );

    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.standalone.update"),
      ).toBe(true);
    });
    const queuedUpdate = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .find((row) => row.kind === "highlight.standalone.update");
    expect(JSON.parse(queuedUpdate?.payload_json ?? "{}")).toMatchObject({
      id: serverStandaloneId,
      note: "Unsaved draft note",
      baseSyncSeq: 50,
    });
  });

  test("retains unsaved detail-pane Highlight edit across 1024 to 1023 to 1024 px resize", async () => {
    await seedHighlightsStore();
    const store = currentStore;
    if (store === null) throw new Error("Expected seeded store");
    setMockRouteParams({});
    setTestWindowDimensions({ width: 1024, height: 900 });

    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Select Highlight Feedback loops stabilize adaptiv",
      ),
    );
    const detailPane = screen.getByTestId("tablet-detail-pane");
    const detailActionsBtn = detailPane.querySelector(
      '[aria-label="Highlight actions for Feedback loops stabilize adaptiv"]',
    );
    if (detailActionsBtn === null) {
      throw new Error("Expected detail pane Actions button");
    }
    fireEvent.click(detailActionsBtn);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Set Highlight color Green"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "Unsaved detail pane note" } },
    );

    act(() => {
      setTestWindowDimensions({ width: 1023, height: 900 });
    });
    expect(screen.queryByTestId("tablet-detail-pane")).toBeNull();

    act(() => {
      setTestWindowDimensions({ width: 1024, height: 900 });
    });
    expect(screen.getByTestId("tablet-detail-pane")).toBeDefined();

    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    const restoredInput = screen.getByLabelText(
      "Highlight note editor raw Markdown",
    );
    expect("value" in restoredInput ? restoredInput.value : null).toBe(
      "Unsaved detail pane note",
    );

    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.update"),
      ).toBe(true);
    });
    const queuedEdit = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .find((row) => row.kind === "highlight.update");
    expect(JSON.parse(queuedEdit?.payload_json ?? "{}")).toMatchObject({
      id: HL_A,
      note: "Unsaved detail pane note",
      color: "green",
    });
  });

  test("returns accessibility focus to detail button on first Back and to the selected Highlight row on second Back at 1024 px", async () => {
    await seedHighlightsStore();
    setTestPlatformOs("android");
    setMockRouteParams({});
    setTestWindowDimensions({ width: 1024, height: 900 });

    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    const rowBtn = screen.getByLabelText(
      "Select Highlight Feedback loops stabilize adaptiv",
    );
    const rowTag = findNodeHandle(rowBtn);
    expect(rowTag).not.toBeNull();

    fireEvent.click(rowBtn);
    const detailPane = screen.getByTestId("tablet-detail-pane");
    const detailActionsBtn = detailPane.querySelector(
      '[aria-label="Highlight actions for Feedback loops stabilize adaptiv"]',
    );
    if (detailActionsBtn === null) {
      throw new Error("Expected detail pane Actions button");
    }
    const detailTag = findNodeHandle(detailActionsBtn);
    expect(detailTag).not.toBeNull();
    expect(detailTag).not.toBe(rowTag);

    fireEvent.click(detailActionsBtn);
    const countBeforeBack1 = getRecordedAccessibilityFocusTags().length;

    let handled1 = false;
    act(() => {
      handled1 = triggerMockHardwareBackPress();
    });
    expect(handled1).toBe(true);
    expect(getRecordedAccessibilityFocusTags().length).toBeGreaterThan(
      countBeforeBack1,
    );
    expect(getRecordedAccessibilityFocusTags().at(-1)).toBe(detailTag);

    const countBeforeBack2 = getRecordedAccessibilityFocusTags().length;
    let handled2 = false;
    act(() => {
      handled2 = triggerMockHardwareBackPress();
    });
    expect(handled2).toBe(true);
    expect(screen.queryByText("Highlight detail")).toBeNull();
    expect(getRecordedAccessibilityFocusTags().length).toBeGreaterThan(
      countBeforeBack2,
    );
    expect(getRecordedAccessibilityFocusTags().at(-1)).toBe(rowTag);
  });

  test("preserves opened base revision in inline Standalone Highlight note editor across a mid-edit remote pull", async () => {
    await seedHighlightsStore();
    const store = currentStore;
    if (store === null) throw new Error("Expected seeded store");
    const standaloneId = "77777777-7777-4777-8777-777777777702";
    store.applyDelta({
      cursorSeq: 20,
      cursorXid: 20,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: standaloneId,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Standalone passage for inline editor test.",
          note: "Initial inline note",
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Notebook",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-standalone-inline",
          syncSeq: 20,
          syncXid: 20,
          updatedAt: "2026-12-18T12:00:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });

    setMockRouteParams({});
    setTestWindowDimensions({ width: 412, height: 900 });
    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    const editButtons = screen.getAllByText("Edit note");
    const targetEditBtn = editButtons[editButtons.length - 1];
    if (targetEditBtn === undefined) {
      throw new Error("Expected Edit note button");
    }
    fireEvent.click(targetEditBtn);
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Edit Highlight note raw Markdown"),
      { target: { value: "Conflicting local inline note" } },
    );

    store.applyDelta({
      cursorSeq: 21,
      cursorXid: 21,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: standaloneId,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Standalone passage for inline editor test.",
          note: "Remote newer note",
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Notebook",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-standalone-inline",
          syncSeq: 21,
          syncXid: 21,
          updatedAt: "2026-12-18T12:05:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });
    act(() => {
      notifyMobileSpaceViewChange();
    });

    fireEvent.click(screen.getByText("Save Note"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.standalone.update"),
      ).toBe(true);
    });
    const queued = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .find((row) => row.kind === "highlight.standalone.update");
    expect(JSON.parse(queued?.payload_json ?? "{}")).toMatchObject({
      id: standaloneId,
      note: "Conflicting local inline note",
      baseSyncSeq: 20,
      baseUpdatedAt: "2026-12-18T12:00:00.000Z",
    });

    const editButtonsAfter = screen.getAllByText("Edit note");
    const targetEditBtnAfter = editButtonsAfter[editButtonsAfter.length - 1];
    if (targetEditBtnAfter === undefined) {
      throw new Error("Expected Edit note button after save");
    }
    fireEvent.click(targetEditBtnAfter);
    fireEvent.click(screen.getByText("Save Note"));
    expect(
      store
        .listOutbox({ spaceId: SPACE_ID, status: "queued" })
        .filter((row) => row.kind === "highlight.standalone.update"),
    ).toHaveLength(1);
  });

  test("preserves draft creation base revision when a draft Highlight syncs and receives a remote note edit while Edit modal stays open", async () => {
    await seedHighlightsStore();
    const store = currentStore;
    if (store === null) throw new Error("Expected seeded store");
    const standaloneDraftOpId = "99999999-9999-4999-8999-999999999911";
    const standaloneServerId = "99999999-9999-4999-8999-999999999912";

    store.enqueueSyncOp(
      {
        clientOpId: standaloneDraftOpId,
        kind: "highlight.standalone.create",
        text: "Draft standalone quote for race check.",
        color: "yellow",
        provenance: "unverified",
        attributedWork: "Race Notes",
      },
      {
        spaceId: SPACE_ID,
        createdAtIso: "2026-12-18T12:00:00.000Z",
        pendingHighlightId: standaloneDraftOpId,
      },
    );

    setMockRouteParams({});
    setTestWindowDimensions({ width: 1024, height: 900 });
    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    // 1. Standalone draft edited from list row, synced, then remotely edited before Save
    const listStandaloneBtn = screen.getAllByLabelText(
      "Highlight actions for Draft standalone quote for race",
    )[0];
    if (listStandaloneBtn === undefined) {
      throw new Error("Expected standalone draft action button");
    }
    fireEvent.click(listStandaloneBtn);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "Local draft edit" } },
    );

    const flushRes = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "tok",
      nowIso: "2026-12-18T12:01:00.000Z",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                clientOpId: standaloneDraftOpId,
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                entityId: standaloneServerId,
                serverRecord: {
                  id: standaloneServerId,
                  documentId: null,
                  text: "Draft standalone quote for race check.",
                  note: null,
                  color: "yellow",
                  provenance: "unverified",
                  attributedWork: "Race Notes",
                  syncSeq: 50,
                  syncXid: 150,
                  updatedAt: "2026-12-18T12:01:00.000Z",
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(flushRes.flushedCount).toBe(1);

    store.applyDelta({
      cursorSeq: 61,
      cursorXid: 161,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: standaloneServerId,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Draft standalone quote for race check.",
          note: "Remote newer standalone note",
          color: "yellow",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Race Notes",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-standalone-race",
          syncSeq: 51,
          syncXid: 151,
          updatedAt: "2026-12-18T12:02:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });
    act(() => {
      notifyMobileSpaceViewChange();
    });

    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.standalone.update"),
      ).toBe(true);
    });
    const standaloneUpdate = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .find((row) => row.kind === "highlight.standalone.update");
    expect(JSON.parse(standaloneUpdate?.payload_json ?? "{}")).toMatchObject({
      id: standaloneServerId,
      note: "Local draft edit",
      baseSyncSeq: 50,
      baseUpdatedAt: "2026-12-18T12:01:00.000Z",
    });

    // 2. Document draft edited in detail pane, resized, synced, then remotely edited before Save
    const docDraftOp2 = "99999999-9999-4999-8999-999999999941";
    const docServerId2 = "99999999-9999-4999-8999-999999999942";
    store.enqueueSyncOp(
      {
        clientOpId: docDraftOp2,
        kind: "highlight.create",
        documentId: DOC_ID,
        text: "Second document draft for detail race.",
        note: "Initial doc draft two",
        color: "amber",
        locationStart: "140",
      },
      {
        spaceId: SPACE_ID,
        createdAtIso: "2026-12-18T12:03:00.000Z",
        pendingHighlightId: docDraftOp2,
      },
    );
    act(() => {
      notifyMobileSpaceViewChange();
    });

    fireEvent.click(
      screen.getByLabelText(
        "Select Highlight Second document draft for detail",
      ),
    );
    const detailPane = screen.getByTestId("tablet-detail-pane");
    const detailBtn = detailPane.querySelector(
      '[aria-label="Highlight actions for Second document draft for detail"]',
    );
    if (detailBtn === null) {
      throw new Error("Expected detail Actions button for document draft");
    }
    fireEvent.click(detailBtn);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "Local detail draft edit" } },
    );

    const flushRes2 = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "tok",
      nowIso: "2026-12-18T12:03:10.000Z",
      fetchFn: async (_input, init) => {
        const body = z
          .object({
            ops: z
              .array(z.object({ clientOpId: z.string(), kind: z.string() }))
              .optional(),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        const results = (body.ops ?? []).map((op) =>
          op.clientOpId === docDraftOp2
            ? {
                clientOpId: docDraftOp2,
                kind: "highlight.create",
                status: "applied",
                replayed: false,
                entityId: docServerId2,
                serverRecord: {
                  id: docServerId2,
                  documentId: DOC_ID,
                  text: "Second document draft for detail race.",
                  note: "Initial doc draft two",
                  color: "amber",
                  locationStart: "140",
                  syncSeq: 65,
                  syncXid: 165,
                  updatedAt: "2026-12-18T12:03:10.000Z",
                },
              }
            : {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "conflict",
                replayed: false,
                reason: "stale_base",
                message: "stale",
              },
        );
        return new Response(JSON.stringify({ results }), { status: 200 });
      },
    });
    expect(flushRes2.flushedCount).toBe(1);

    store.applyDelta({
      cursorSeq: 66,
      cursorXid: 166,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: docServerId2,
          spaceId: SPACE_ID,
          documentId: DOC_ID,
          text: "Second document draft for detail race.",
          note: "Remote newer doc note",
          color: "amber",
          locationStart: "140",
          provenance: null,
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-doc-race-2",
          syncSeq: 66,
          syncXid: 166,
          updatedAt: "2026-12-18T12:03:20.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });
    act(() => {
      notifyMobileSpaceViewChange();
    });

    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.update"),
      ).toBe(true);
    });
    const docUpdate = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .find((row) => row.kind === "highlight.update");
    expect(JSON.parse(docUpdate?.payload_json ?? "{}")).toMatchObject({
      id: docServerId2,
      note: "Local detail draft edit",
      baseSyncSeq: 65,
      baseUpdatedAt: "2026-12-18T12:03:10.000Z",
    });

    // 3. Deduplicated draft whose server row already held a different note refuses overwrite
    const dedupDraftOp2 = "99999999-9999-4999-8999-999999999951";
    const dedupServerId2 = "99999999-9999-4999-8999-999999999952";
    store.enqueueSyncOp(
      {
        clientOpId: dedupDraftOp2,
        kind: "highlight.standalone.create",
        text: "Third deduplicated draft for race check.",
        color: "yellow",
        provenance: "unverified",
        attributedWork: "Dedup Notes Two",
      },
      {
        spaceId: SPACE_ID,
        createdAtIso: "2026-12-18T12:04:00.000Z",
        pendingHighlightId: dedupDraftOp2,
      },
    );
    act(() => {
      notifyMobileSpaceViewChange();
    });

    const dedupActionBtn = screen.getAllByLabelText(
      "Highlight actions for Third deduplicated draft for rac",
    )[0];
    if (dedupActionBtn === undefined) {
      throw new Error("Expected dedup action button");
    }
    fireEvent.click(dedupActionBtn);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "Should not overwrite pre-existing note" } },
    );

    const flushRes3 = await flushOutbox({
      store,
      spaceId: SPACE_ID,
      apiBaseUrl: "http://api.local",
      authToken: "tok",
      nowIso: "2026-12-18T12:04:10.000Z",
      fetchFn: async (_input, init) => {
        const body = z
          .object({
            ops: z
              .array(z.object({ clientOpId: z.string(), kind: z.string() }))
              .optional(),
          })
          .parse(JSON.parse(String(init?.body ?? "{}")));
        const results = (body.ops ?? []).map((op) =>
          op.clientOpId === dedupDraftOp2
            ? {
                clientOpId: dedupDraftOp2,
                kind: "highlight.standalone.create",
                status: "applied",
                replayed: false,
                deduplicated: true,
                entityId: dedupServerId2,
                serverRecord: {
                  id: dedupServerId2,
                  documentId: null,
                  text: "Third deduplicated draft for race check.",
                  note: "Existing server note that must survive",
                  color: "yellow",
                  provenance: "unverified",
                  attributedWork: "Dedup Notes Two",
                  syncSeq: 75,
                  syncXid: 175,
                  updatedAt: "2026-12-18T12:04:10.000Z",
                },
              }
            : {
                clientOpId: op.clientOpId,
                kind: op.kind,
                status: "conflict",
                replayed: false,
                reason: "stale_base",
                message: "stale",
              },
        );
        return new Response(JSON.stringify({ results }), { status: 200 });
      },
    });
    expect(flushRes3.flushedCount).toBe(1);
    act(() => {
      notifyMobileSpaceViewChange();
    });

    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        screen.getByText(
          "Highlight changed on another device. Reopen Edit to review the latest note.",
        ),
      ).toBeDefined();
    });
    expect(
      store
        .listOutbox({ spaceId: SPACE_ID, status: "queued" })
        .some(
          (row) =>
            row.kind === "highlight.standalone.update" &&
            row.payload_json.includes(dedupServerId2),
        ),
    ).toBe(false);
  });

  test("preserves earliest pending note base revision when reopening an edit after a hidden remote pull in both inline and detail editors", async () => {
    await seedHighlightsStore();
    const store = currentStore;
    if (store === null) throw new Error("Expected seeded store");
    const standaloneId = "77777777-7777-4777-8777-777777777788";
    store.applyDelta({
      cursorSeq: 30,
      cursorXid: 30,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: standaloneId,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Pending overlay standalone passage.",
          note: "Original standalone note",
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Overlay Notes",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-overlay-standalone",
          syncSeq: 30,
          syncXid: 30,
          updatedAt: "2026-12-18T12:10:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });

    setMockRouteParams({});
    setTestWindowDimensions({ width: 1024, height: 900 });
    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    // 1. Standalone inline editor: save first edit (seq 30), pull remote (seq 31), reopen & save second edit
    const editButtons = screen.getAllByText("Edit note");
    const targetInlineBtn = editButtons[0];
    if (targetInlineBtn === undefined) {
      throw new Error("Expected inline Edit note button");
    }
    fireEvent.click(targetInlineBtn);
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Edit Highlight note raw Markdown"),
      { target: { value: "First local pending edit" } },
    );
    fireEvent.click(screen.getByText("Save Note"));

    store.applyDelta({
      cursorSeq: 31,
      cursorXid: 31,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: standaloneId,
          spaceId: SPACE_ID,
          documentId: null,
          text: "Pending overlay standalone passage.",
          note: "Remote hidden by optimistic note",
          color: "amber",
          locationStart: null,
          provenance: "unverified",
          attributedTo: null,
          attributedWork: "Overlay Notes",
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-overlay-standalone",
          syncSeq: 31,
          syncXid: 31,
          updatedAt: "2026-12-18T12:11:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });
    act(() => {
      notifyMobileSpaceViewChange();
    });

    const editButtons2 = screen.getAllByText("Edit note");
    const targetInlineBtn2 = editButtons2[0];
    if (targetInlineBtn2 === undefined) {
      throw new Error("Expected second inline Edit note button");
    }
    fireEvent.click(targetInlineBtn2);
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Edit Highlight note raw Markdown"),
      { target: { value: "Second local pending edit" } },
    );
    fireEvent.click(screen.getByText("Save Note"));

    const standaloneUpdates = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .filter((row) => row.kind === "highlight.standalone.update")
      .map((row) => JSON.parse(row.payload_json));
    expect(standaloneUpdates).toHaveLength(2);
    expect(standaloneUpdates[0]).toMatchObject({
      id: standaloneId,
      note: "First local pending edit",
      baseSyncSeq: 30,
      baseUpdatedAt: "2026-12-18T12:10:00.000Z",
    });
    expect(standaloneUpdates[1]).toMatchObject({
      id: standaloneId,
      note: "Second local pending edit",
      baseSyncSeq: 30,
      baseUpdatedAt: "2026-12-18T12:10:00.000Z",
    });

    // 2. Document Highlight detail pane menu: save first edit (seq 2), pull remote (seq 32), reopen & save second edit
    fireEvent.click(
      screen.getByLabelText(
        "Select Highlight Feedback loops stabilize adaptiv",
      ),
    );
    const detailPane = screen.getByTestId("tablet-detail-pane");
    const detailBtn1 = detailPane.querySelector(
      '[aria-label="Highlight actions for Feedback loops stabilize adaptiv"]',
    );
    if (detailBtn1 === null) {
      throw new Error("Expected detail Actions button");
    }
    fireEvent.click(detailBtn1);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "First detail pending edit" } },
    );
    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .some((row) => row.kind === "highlight.update"),
      ).toBe(true);
    });

    store.applyDelta({
      cursorSeq: 32,
      cursorXid: 32,
      hasMore: false,
      documents: [],
      snapshots: [],
      highlights: [
        {
          id: HL_A,
          spaceId: SPACE_ID,
          documentId: DOC_ID,
          text: "Feedback loops stabilize adaptive reading environments across form factors.",
          note: "Remote detail note hidden by optimistic edit",
          color: "amber",
          locationStart: "10",
          provenance: null,
          attributedTo: null,
          attributedWork: null,
          attributedUrl: null,
          attributedLocator: null,
          convertedFromDocumentId: null,
          anchor: null,
          contentHash: "h-a",
          syncSeq: 32,
          syncXid: 32,
          updatedAt: "2026-12-18T12:12:00.000Z",
          deletedAt: null,
        },
      ],
      projects: [],
      projectItems: [],
      notes: [],
      recallCards: [],
    });
    act(() => {
      notifyMobileSpaceViewChange();
    });

    const detailBtn2 = screen
      .getByTestId("tablet-detail-pane")
      .querySelector(
        '[aria-label="Highlight actions for Feedback loops stabilize adaptiv"]',
      );
    if (detailBtn2 === null) {
      throw new Error("Expected detail Actions button after pull");
    }
    fireEvent.click(detailBtn2);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "Second detail pending edit" } },
    );
    fireEvent.click(screen.getByLabelText("Save Highlight edit"));
    await waitFor(() => {
      expect(
        store
          .listOutbox({ spaceId: SPACE_ID, status: "queued" })
          .filter((row) => row.kind === "highlight.update"),
      ).toHaveLength(2);
    });

    const docUpdates = store
      .listOutbox({ spaceId: SPACE_ID, status: "queued" })
      .filter((row) => row.kind === "highlight.update")
      .map((row) => JSON.parse(row.payload_json));
    expect(docUpdates[0]).toMatchObject({
      id: HL_A,
      note: "First detail pending edit",
      baseSyncSeq: 3,
      baseUpdatedAt: "2026-12-18T12:00:00.000Z",
    });
    expect(docUpdates[1]).toMatchObject({
      id: HL_A,
      note: "Second detail pending edit",
      baseSyncSeq: 3,
      baseUpdatedAt: "2026-12-18T12:00:00.000Z",
    });
  });

  test("unregisters Android hardware Back handlers while the screen is unfocused so pushed routes do not discard Reader selections or notes", async () => {
    setTestPlatformOs("android");
    setTestWindowDimensions({ width: 820, height: 1024 });

    render(
      <MobileThemeProvider>
        <TabletShell activeTab="today" activePath="/" onNavigate={() => {}}>
          <div data-testid="shell-child">Child content</div>
        </TabletShell>
      </MobileThemeProvider>,
    );

    fireEvent.click(screen.getByLabelText("Open navigation sidebar"));
    await waitFor(() => {
      expect(screen.getByTestId("tablet-sidebar-overlay")).toBeDefined();
    });

    act(() => {
      setMockScreenFocused(false);
    });
    let handledWhileBlurred = true;
    act(() => {
      handledWhileBlurred = triggerMockHardwareBackPress();
    });
    expect(handledWhileBlurred).toBe(false);
    expect(screen.getByTestId("tablet-sidebar-overlay")).toBeDefined();

    act(() => {
      setMockScreenFocused(true);
    });
    let handledAfterRefocus = false;
    act(() => {
      handledAfterRefocus = triggerMockHardwareBackPress();
    });
    expect(handledAfterRefocus).toBe(true);
    expect(screen.queryByTestId("tablet-sidebar-overlay")).toBeNull();

    const script = `
import { mock } from "bun:test";
import * as React from "react";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import { createLocalSpaceStore, openAutoSqlite } from "@almetia/sqlite-sync";
import {
  act,
  cleanup,
  fireEvent,
  getActiveMockWebView,
  installMobileAppTestMocks,
  render,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockRouteParams,
  setMockRouterCanGoBack,
  setMockScreenFocused,
  setTestPlatformOs,
  triggerMockHardwareBackPress,
  waitFor,
} from "./src/test/native";

installMobileAppTestMocks();

mock.module("@/lib/mobile-media-fs", () => ({
  createExpoMediaFileBackend: () => ({
    mediaFilePath: () => "file:///tmp/cache/m.png",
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

const { MobileThemeProvider } = await import("./src/theme/theme-context");
const { default: MobileDocumentReaderScreen } = await import("./app/document/[id]");

const USER_ID = "${USER_ID}";
const SPACE_ID = "${SPACE_ID}";
const DOC_ID = "${DOC_ID}";
const SNAP_ID = "${SNAP_ID}";

setTestPlatformOs("android");
setMockRouteParams({ id: DOC_ID });
setMockRouterCanGoBack(true);
setMockMobileAuthState({
  session: { access_token: "token-s3", user: { id: USER_ID, app_metadata: {} } },
  userEmail: "reader@example.com",
  configured: true,
  loading: false,
});

const db = await openAutoSqlite(":memory:");
const store = createLocalSpaceStore(db);
store.initSchema();
store.setActiveSpaceOwner(SPACE_ID, USER_ID);
const now = "2026-12-18T12:00:00.000Z";
const markdown = "# Heading\\n\\nFeedback loops stabilize adaptive reading environments across form factors.\\n\\nNext paragraph.";
const projected = projectMarkdownToReaderText(markdown);
const selExact = "Next paragraph.";
const selStart = projected.plainText.indexOf(selExact);
const selEnd = selStart + selExact.length;
store.applyDelta({
  cursorXid: 10, cursorSeq: 10, hasMore: false,
  documents: [{
    id: DOC_ID, spaceId: SPACE_ID, kind: "article", title: "Adaptive Reading Systems",
    author: "M. Reader", canonicalUrl: "https://example.com/adaptive-reading",
    fetchStatus: "ready", readingStatus: "inbox", brainStatus: "none",
    readingProgress: 0.25, readingProgressUnit: "utf16", syncSeq: 1,
    deletedAt: null, createdAt: now, updatedAt: now,
  }],
  snapshots: [{
    id: SNAP_ID, spaceId: SPACE_ID, documentId: DOC_ID, markdownContent: markdown,
    extractedWith: "defuddle", contentHash: "h-snap", capturedAt: now, syncSeq: 2,
    deletedAt: null, createdAt: now, updatedAt: now,
  }],
  highlights: [], projects: [], projectItems: [], notes: [], recallCards: [], reviewEvents: [],
});
setMockMobileSpaceStore(store);

render(React.createElement(MobileThemeProvider, null, React.createElement(MobileDocumentReaderScreen)));

function readWebViewInfo() {
  const wv = getActiveMockWebView();
  if (wv === null) throw new Error("Missing Android WebView");
  const html = typeof wv.props.source === "object" && wv.props.source !== null && "html" in wv.props.source ? String(wv.props.source.html) : "";
  const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
  const documentKey = html.match(/"documentKey":"([^"]*)"/)?.[1] ?? "";
  return { wv, nonce, documentKey };
}

await waitFor(() => {
  const info = readWebViewInfo();
  if (info.nonce.length === 0 || info.documentKey.length === 0) {
    throw new Error("Waiting for Android WebView HTML");
  }
});

const info = readWebViewInfo();
act(() => {
  info.wv.sendMessage(JSON.stringify({
    type: "selection",
    nonce: info.nonce,
    documentKey: info.documentKey,
    startOffset: selStart,
    endOffset: selEnd,
    exact: selExact,
  }));
});

fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
fireEvent.change(screen.getByLabelText("Highlight note editor raw Markdown"), {
  target: { value: "Unsaved reader draft note" },
});

act(() => {
  setMockScreenFocused(false);
});
let handledBlurred = true;
act(() => {
  handledBlurred = triggerMockHardwareBackPress();
});
if (handledBlurred) throw new Error("Blurred Reader must not handle Back");
if (screen.queryByLabelText("Save Highlight") === null) {
  throw new Error("Blurred Reader must preserve active selection");
}
const rawInput = screen.getByLabelText("Highlight note editor raw Markdown");
if (!("value" in rawInput) || rawInput.value !== "Unsaved reader draft note") {
  throw new Error("Blurred Reader must preserve unsaved noteDraft");
}

act(() => {
  setMockScreenFocused(true);
});
let handledFocused = false;
act(() => {
  handledFocused = triggerMockHardwareBackPress();
});
if (!handledFocused) throw new Error("Refocused Reader must handle Back");
if (screen.queryByLabelText("Save Highlight") !== null) {
  throw new Error("Refocused Reader must dismiss selection on Back");
}

cleanup();
store.close();
console.log("READER_BACK_FOCUS_OK");
`;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: MOBILE_ROOT,
      env: process.env,
    });
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect({ exitCode: proc.exitCode, stdout, stderr }).toEqual({
      exitCode: 0,
      stdout: expect.stringContaining("READER_BACK_FOCUS_OK"),
      stderr: expect.any(String),
    });
  });

  test("does not consume Android Back or discard a hidden detail-pane Highlight draft after resizing below 1024 px", async () => {
    await seedHighlightsStore();
    setTestPlatformOs("android");
    setMockRouteParams({});
    setTestWindowDimensions({ width: 1024, height: 900 });

    render(
      <MobileThemeProvider>
        <MobileHighlightsScreen />
      </MobileThemeProvider>,
    );

    fireEvent.click(
      screen.getByLabelText(
        "Select Highlight Feedback loops stabilize adaptiv",
      ),
    );
    const detailPane = screen.getByTestId("tablet-detail-pane");
    const detailActionsBtn = detailPane.querySelector(
      '[aria-label="Highlight actions for Feedback loops stabilize adaptiv"]',
    );
    if (detailActionsBtn === null) {
      throw new Error("Expected detail pane Actions button");
    }
    fireEvent.click(detailActionsBtn);
    fireEvent.click(screen.getByLabelText("Edit note & color"));
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    fireEvent.change(
      screen.getByLabelText("Highlight note editor raw Markdown"),
      { target: { value: "Unsaved detail note across resize Back" } },
    );

    act(() => {
      setTestWindowDimensions({ width: 1023, height: 900 });
    });
    expect(screen.queryByTestId("tablet-detail-pane")).toBeNull();

    let handledAt1023 = true;
    act(() => {
      handledAt1023 = triggerMockHardwareBackPress();
    });
    expect(handledAt1023).toBe(false);

    act(() => {
      setTestWindowDimensions({ width: 1024, height: 900 });
    });
    expect(screen.getByTestId("tablet-detail-pane")).toBeDefined();
    fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
    const restoredInput = screen.getByLabelText(
      "Highlight note editor raw Markdown",
    );
    expect("value" in restoredInput ? restoredInput.value : null).toBe(
      "Unsaved detail note across resize Back",
    );
  });

  test("releases HighlightActionsMenu and NativeContextMenu Android Back handlers while unfocused and preserves modal-over-detail priority on refocus", async () => {
    await seedHighlightsStore();
    setTestPlatformOs("android");
    setMockRouteParams({});
    setTestWindowDimensions({ width: 1024, height: 900 });

    let navGoBackCalls = 0;
    const { BackHandler } = await import("react-native");
    const navSub = BackHandler.addEventListener("hardwareBackPress", () => {
      navGoBackCalls += 1;
      return true;
    });
    try {
      render(
        <MobileThemeProvider>
          <MobileHighlightsScreen />
        </MobileThemeProvider>,
      );

      fireEvent.click(
        screen.getByLabelText(
          "Select Highlight Feedback loops stabilize adaptiv",
        ),
      );
      const detailPane = screen.getByTestId("tablet-detail-pane");
      const detailActionsBtn = detailPane.querySelector(
        '[aria-label="Highlight actions for Feedback loops stabilize adaptiv"]',
      );
      if (detailActionsBtn === null) {
        throw new Error("Expected detail pane Actions button");
      }
      fireEvent.click(detailActionsBtn);
      fireEvent.click(screen.getByLabelText("Edit note & color"));
      fireEvent.click(screen.getByLabelText("Switch to raw Markdown"));
      fireEvent.change(
        screen.getByLabelText("Highlight note editor raw Markdown"),
        { target: { value: "Draft across focus blur" } },
      );

      act(() => {
        setMockScreenFocused(false);
      });
      act(() => {
        triggerMockHardwareBackPress();
      });
      expect(navGoBackCalls).toBe(1);
      expect(screen.queryByLabelText("Save Highlight edit")).not.toBeNull();

      act(() => {
        setMockScreenFocused(true);
      });
      const inputAfterRefocus = screen.getByLabelText(
        "Highlight note editor raw Markdown",
      );
      expect(
        "value" in inputAfterRefocus ? inputAfterRefocus.value : null,
      ).toBe("Draft across focus blur");

      act(() => {
        triggerMockHardwareBackPress();
      });
      expect(navGoBackCalls).toBe(1);
      expect(screen.queryByLabelText("Save Highlight edit")).toBeNull();
      expect(screen.queryByText("Highlight detail")).not.toBeNull();

      cleanup();
      navGoBackCalls = 0;
      render(
        <MobileThemeProvider>
          <NativeContextMenu
            label="Menu trigger"
            actions={[{ id: "act", title: "Run action" }]}
            onAction={() => {}}
          />
        </MobileThemeProvider>,
      );
      fireEvent.click(screen.getByLabelText("Menu trigger"));
      expect(screen.getByLabelText("Run action")).toBeDefined();
      act(() => {
        setMockScreenFocused(false);
      });
      act(() => {
        triggerMockHardwareBackPress();
      });
      expect(navGoBackCalls).toBe(1);
      expect(screen.queryByLabelText("Run action")).not.toBeNull();
    } finally {
      navSub.remove();
    }
  });
});
