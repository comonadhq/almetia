import { useFocusEffect } from "expo-router";
import {
  type ComponentRef,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  BackHandler,
  findNodeHandle,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import {
  type BackLayerRegistration,
  bindHardwareBackLayers,
  returnAccessibilityFocus,
} from "@/lib/back-layer";
import { MOBILE_TAB_DESCRIPTORS, type MobileTab } from "@/lib/navigation";
import {
  resolveTabletLayout,
  resolveTabRouteHref,
  type TabletLayoutMode,
} from "@/lib/tablet-layout";
import {
  resolveModalAnimationType,
  useReducedMotion,
} from "@/lib/use-reduced-motion";
import { useMobileTheme } from "@/theme/theme-context";

export function useAndroidBackLayers(
  getLayers: () => readonly BackLayerRegistration[],
): void {
  const getLayersRef = useRef(getLayers);
  useEffect(() => {
    getLayersRef.current = getLayers;
  }, [getLayers]);

  useFocusEffect(
    useCallback(() => {
      return bindHardwareBackLayers({
        platformOs: Platform.OS,
        addEventListener: (eventName, handler) =>
          BackHandler.addEventListener(eventName, handler),
        getLayers: () => getLayersRef.current(),
      });
    }, []),
  );
}

export type FocusableNativeNode =
  number | ComponentRef<typeof View> | ComponentRef<typeof Pressable> | null;

export function focusAccessibilityNode(
  node: FocusableNativeNode,
  announcement?: string,
): boolean {
  return returnAccessibilityFocus({
    node,
    findNodeHandle: () => findNodeHandle(node),
    setAccessibilityFocus: (tag) => {
      AccessibilityInfo.setAccessibilityFocus(tag);
    },
    announce: (message) => {
      AccessibilityInfo.announceForAccessibility(message);
    },
    announcement,
  });
}

export interface TabletNavTarget {
  readonly id: string;
  readonly title: string;
  readonly href:
    | "/"
    | "/inbox"
    | "/library"
    | "/review"
    | "/more"
    | "/highlights"
    | "/projects"
    | "/search"
    | "/settings";
}

const SECONDARY_NAV_TARGETS: readonly TabletNavTarget[] = [
  { id: "highlights", title: "Highlights", href: "/highlights" },
  { id: "projects", title: "Projects", href: "/projects" },
  { id: "search", title: "Search", href: "/search" },
  { id: "settings", title: "Settings", href: "/settings" },
];

export interface TabletShellProps {
  readonly activeTab: MobileTab;
  readonly activePath?: string | undefined;
  readonly onNavigate: (href: TabletNavTarget["href"]) => void;
  readonly headerAction?: ReactNode;
  readonly children: ReactNode;
}

export function TabletShell(props: TabletShellProps) {
  const { activeTab, activePath, onNavigate, headerAction, children } = props;
  const { width } = useWindowDimensions();
  const { tokens } = useMobileTheme();
  const reduceMotion = useReducedMotion();
  const layout: TabletLayoutMode = resolveTabletLayout(width);

  const [overlayOpen, setOverlayOpen] = useState(false);
  const [prevSidebarMode, setPrevSidebarMode] = useState(layout.sidebar);
  if (prevSidebarMode !== layout.sidebar) {
    setPrevSidebarMode(layout.sidebar);
    if (layout.sidebar !== "overlay" && overlayOpen) {
      setOverlayOpen(false);
    }
  }
  const triggerRef = useRef<ComponentRef<typeof Pressable> | null>(null);

  const isOverlayVisible = layout.sidebar === "overlay" && overlayOpen;

  const closeOverlay = useCallback(() => {
    setOverlayOpen(false);
    focusAccessibilityNode(triggerRef.current, "Navigation closed");
  }, []);

  useAndroidBackLayers(() => [
    {
      kind: "overlay_sidebar",
      active: isOverlayVisible,
      id: "tablet-overlay-sidebar",
      dismiss: () => setOverlayOpen(false),
      returnFocus: () => {
        focusAccessibilityNode(triggerRef.current, "Navigation closed");
      },
    },
  ]);

  const handleSelectNav = useCallback(
    (href: TabletNavTarget["href"]) => {
      onNavigate(href);
      if (layout.sidebar === "overlay") {
        setOverlayOpen(false);
        focusAccessibilityNode(triggerRef.current);
      }
    },
    [layout.sidebar, onNavigate],
  );

  const renderSidebarLinks = (testId: string, label: string) => (
    <View
      testID={testId}
      accessibilityLabel={label}
      style={[
        styles.sidebar,
        {
          width: layout.sidebarWidth || 260,
          backgroundColor: tokens.colors.surface,
          borderRightColor: tokens.colors.border,
        },
      ]}
    >
      <View style={styles.sidebarHeader}>
        <Text
          accessibilityRole="header"
          style={[styles.brandTitle, { color: tokens.colors.text }]}
        >
          Almetia
        </Text>
        {layout.sidebar === "overlay" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close navigation sidebar"
            onPress={closeOverlay}
            style={[
              styles.closeChip,
              {
                borderColor: tokens.colors.border,
                backgroundColor: tokens.colors.surfaceRaised,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text style={[styles.closeText, { color: tokens.colors.text }]}>
              Close
            </Text>
          </Pressable>
        ) : null}
      </View>

      <ScrollView contentContainerStyle={styles.navGroup}>
        {MOBILE_TAB_DESCRIPTORS.map((tab) => {
          const href = resolveTabRouteHref(tab.id);
          const selected =
            activeTab === tab.id &&
            !SECONDARY_NAV_TARGETS.some((item) => item.href === activePath);
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="button"
              accessibilityLabel={`Navigate to ${tab.title}`}
              accessibilityState={{ selected }}
              onPress={() => handleSelectNav(href)}
              style={[
                styles.navItem,
                {
                  borderRadius: tokens.radii.small,
                  backgroundColor: selected
                    ? tokens.colors.accent
                    : "transparent",
                },
              ]}
            >
              <Text
                style={[
                  styles.navItemText,
                  {
                    color: selected
                      ? tokens.colors.onAccent
                      : tokens.colors.text,
                  },
                ]}
              >
                {tab.title}
              </Text>
            </Pressable>
          );
        })}

        <View
          style={[
            styles.navDivider,
            { backgroundColor: tokens.colors.separator },
          ]}
        />

        {SECONDARY_NAV_TARGETS.map((item) => {
          const selected = activePath === item.href;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityLabel={`Navigate to ${item.title}`}
              accessibilityState={{ selected }}
              onPress={() => handleSelectNav(item.href)}
              style={[
                styles.navItem,
                {
                  borderRadius: tokens.radii.small,
                  backgroundColor: selected
                    ? tokens.colors.accent
                    : "transparent",
                },
              ]}
            >
              <Text
                style={[
                  styles.navItemText,
                  {
                    color: selected
                      ? tokens.colors.onAccent
                      : tokens.colors.textMuted,
                  },
                ]}
              >
                {item.title}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );

  return (
    <View
      testID="tablet-shell"
      accessibilityLabel={`Layout ${layout.mode}`}
      style={[styles.shell, { backgroundColor: tokens.colors.background }]}
    >
      {layout.sidebar === "persistent"
        ? renderSidebarLinks("tablet-sidebar-persistent", "Primary navigation")
        : null}

      <View style={styles.contentPane}>
        {layout.showSidebarToggle ? (
          <View
            testID="tablet-compact-bar"
            style={[
              styles.compactBar,
              {
                backgroundColor: tokens.colors.surface,
                borderBottomColor: tokens.colors.border,
              },
            ]}
          >
            <Pressable
              ref={triggerRef}
              accessibilityRole="button"
              accessibilityLabel="Open navigation sidebar"
              accessibilityState={{ expanded: isOverlayVisible }}
              onPress={() => setOverlayOpen(true)}
              style={[
                styles.menuTrigger,
                {
                  borderColor: tokens.colors.border,
                  backgroundColor: tokens.colors.surfaceRaised,
                  borderRadius: tokens.radii.small,
                },
              ]}
            >
              <Text
                style={[styles.menuTriggerText, { color: tokens.colors.text }]}
              >
                Menu
              </Text>
            </Pressable>
            {headerAction ?? null}
          </View>
        ) : null}
        {children}
      </View>

      <Modal
        transparent
        visible={isOverlayVisible}
        animationType={resolveModalAnimationType(reduceMotion)}
        onRequestClose={closeOverlay}
      >
        <View
          style={[styles.overlayRoot, { backgroundColor: tokens.colors.scrim }]}
        >
          {renderSidebarLinks("tablet-sidebar-overlay", "Navigation drawer")}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss navigation sidebar"
            onPress={closeOverlay}
            style={styles.overlayBackdrop}
          />
        </View>
      </Modal>
    </View>
  );
}

export interface TabletListDetailPaneProps {
  readonly list: ReactNode;
  readonly detail: ReactNode | null;
  readonly selectedId: string | null;
  readonly emptyDetailMessage?: string | undefined;
  readonly onClearSelection?: (() => void) | undefined;
  readonly onReturnDetailFocus?: (() => void) | undefined;
}

export function TabletListDetailPane(props: TabletListDetailPaneProps) {
  const {
    list,
    detail,
    selectedId,
    emptyDetailMessage = "Select an item to inspect its details.",
    onClearSelection,
    onReturnDetailFocus,
  } = props;
  const { width } = useWindowDimensions();
  const { tokens } = useMobileTheme();
  const layout = resolveTabletLayout(width);

  useAndroidBackLayers(() => [
    {
      kind: "detail",
      active:
        layout.splitDetail &&
        selectedId !== null &&
        onClearSelection !== undefined,
      id: selectedId ?? "detail-pane",
      dismiss: () => {
        onClearSelection?.();
      },
      ...(onReturnDetailFocus !== undefined
        ? { returnFocus: onReturnDetailFocus }
        : {}),
    },
  ]);

  return (
    <View
      testID={layout.splitDetail ? "tablet-split-pane" : "single-column-pane"}
      style={[
        styles.paneContainer,
        layout.splitDetail ? styles.paneSplitRow : styles.paneSingleColumn,
      ]}
    >
      <View
        style={
          layout.splitDetail ? styles.listColumnSplit : styles.listColumnFull
        }
      >
        {list}
      </View>
      {layout.splitDetail ? (
        <View
          testID="tablet-detail-pane"
          accessibilityLabel="Selected item detail"
          style={[
            styles.detailColumn,
            {
              backgroundColor: tokens.colors.surface,
              borderLeftColor: tokens.colors.border,
            },
          ]}
        >
          {detail !== null ? (
            detail
          ) : (
            <View style={styles.emptyDetail}>
              <Text
                style={[
                  styles.emptyDetailText,
                  { color: tokens.colors.textMuted },
                ]}
              >
                {emptyDetailMessage}
              </Text>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  shell: {
    flex: 1,
    flexDirection: "row",
  },
  contentPane: {
    flex: 1,
  },
  sidebar: {
    borderRightWidth: 1,
    paddingTop: 14,
    paddingHorizontal: 12,
    paddingBottom: 18,
    gap: 12,
  },
  sidebarHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 6,
  },
  brandTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  closeChip: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  closeText: {
    fontSize: 12,
    fontWeight: "600",
  },
  navGroup: {
    gap: 4,
  },
  navItem: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 40,
    justifyContent: "center",
  },
  navItemText: {
    fontSize: 14,
    fontWeight: "600",
  },
  navDivider: {
    height: 1,
    marginVertical: 8,
  },
  compactBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  menuTrigger: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
    minHeight: 36,
    justifyContent: "center",
  },
  menuTriggerText: {
    fontSize: 13,
    fontWeight: "600",
  },
  overlayRoot: {
    flex: 1,
    flexDirection: "row",
  },
  overlayBackdrop: {
    flex: 1,
  },
  paneContainer: {
    flex: 1,
  },
  paneSingleColumn: {
    flexDirection: "column",
  },
  paneSplitRow: {
    flexDirection: "row",
  },
  listColumnFull: {
    flex: 1,
  },
  listColumnSplit: {
    flex: 1,
    maxWidth: 420,
  },
  detailColumn: {
    flex: 1,
    borderLeftWidth: 1,
    padding: 18,
  },
  emptyDetail: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  emptyDetailText: {
    fontSize: 14,
    textAlign: "center",
  },
});
