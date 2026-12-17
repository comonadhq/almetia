import type { MobileTab } from "./navigation";

export const TABLET_COMPACT_MIN_WIDTH = 768;
export const TABLET_WIDE_MIN_WIDTH = 1024;

export type TabletLayoutMode =
  | {
      readonly mode: "phone";
      readonly width: number;
      readonly sidebar: "none";
      readonly showBottomTabs: true;
      readonly splitDetail: false;
      readonly sidebarWidth: 0;
      readonly showSidebarToggle: false;
    }
  | {
      readonly mode: "tablet_compact";
      readonly width: number;
      readonly sidebar: "overlay";
      readonly showBottomTabs: false;
      readonly splitDetail: false;
      readonly sidebarWidth: 280;
      readonly showSidebarToggle: true;
    }
  | {
      readonly mode: "tablet_wide";
      readonly width: number;
      readonly sidebar: "persistent";
      readonly showBottomTabs: false;
      readonly splitDetail: true;
      readonly sidebarWidth: 260;
      readonly showSidebarToggle: false;
    };

export interface TabletShellState {
  readonly layout: TabletLayoutMode;
  readonly activeTab: MobileTab;
  readonly selectedItemId: string | null;
  readonly overlaySidebarOpen: boolean;
}

export function resolveTabletLayout(width: number): TabletLayoutMode {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 0;
  if (safeWidth >= TABLET_WIDE_MIN_WIDTH) {
    return {
      mode: "tablet_wide",
      width: safeWidth,
      sidebar: "persistent",
      showBottomTabs: false,
      splitDetail: true,
      sidebarWidth: 260,
      showSidebarToggle: false,
    };
  }
  if (safeWidth >= TABLET_COMPACT_MIN_WIDTH) {
    return {
      mode: "tablet_compact",
      width: safeWidth,
      sidebar: "overlay",
      showBottomTabs: false,
      splitDetail: false,
      sidebarWidth: 280,
      showSidebarToggle: true,
    };
  }
  return {
    mode: "phone",
    width: safeWidth,
    sidebar: "none",
    showBottomTabs: true,
    splitDetail: false,
    sidebarWidth: 0,
    showSidebarToggle: false,
  };
}

export function createTabletShellState(params: {
  readonly width: number;
  readonly activeTab?: MobileTab | undefined;
  readonly selectedItemId?: string | null | undefined;
  readonly overlaySidebarOpen?: boolean | undefined;
}): TabletShellState {
  const layout = resolveTabletLayout(params.width);
  return {
    layout,
    activeTab: params.activeTab ?? "today",
    selectedItemId: params.selectedItemId ?? null,
    overlaySidebarOpen:
      layout.sidebar === "overlay"
        ? (params.overlaySidebarOpen ?? false)
        : false,
  };
}

export function reconcileTabletShellState(
  previous: TabletShellState,
  nextWidth: number,
): TabletShellState {
  const layout = resolveTabletLayout(nextWidth);
  return {
    layout,
    activeTab: previous.activeTab,
    selectedItemId: previous.selectedItemId,
    overlaySidebarOpen:
      layout.sidebar === "overlay" ? previous.overlaySidebarOpen : false,
  };
}

export function resolveActiveMobileTabFromPathname(
  pathname: string,
): MobileTab {
  const normalized = pathname.trim().toLowerCase().replace(/\/+$/, "") || "/";
  if (normalized === "/inbox" || normalized.startsWith("/inbox/")) {
    return "inbox";
  }
  if (normalized === "/library" || normalized.startsWith("/library/")) {
    return "library";
  }
  if (
    normalized === "/review" ||
    normalized.startsWith("/review/") ||
    normalized === "/recall"
  ) {
    return "review";
  }
  if (
    normalized === "/more" ||
    normalized.startsWith("/more/") ||
    normalized === "/highlights" ||
    normalized === "/projects" ||
    normalized.startsWith("/projects/") ||
    normalized === "/notes" ||
    normalized.startsWith("/notes/") ||
    normalized === "/search" ||
    normalized === "/settings"
  ) {
    return "more";
  }
  return "today";
}

export function resolveTabRouteHref(
  tab: MobileTab,
): "/" | "/inbox" | "/library" | "/review" | "/more" {
  switch (tab) {
    case "today":
      return "/";
    case "inbox":
      return "/inbox";
    case "library":
      return "/library";
    case "review":
      return "/review";
    case "more":
      return "/more";
    default: {
      const exhaustive: never = tab;
      return exhaustive;
    }
  }
}
