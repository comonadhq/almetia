export const MOBILE_TABS = [
  "today",
  "inbox",
  "library",
  "review",
  "more",
] as const;

export type MobileTab = (typeof MOBILE_TABS)[number];

export interface MobileTabDescriptor {
  readonly id: MobileTab;
  readonly routeName: "index" | "inbox" | "library" | "review" | "more";
  readonly title: string;
}

export const MOBILE_TAB_DESCRIPTORS: readonly MobileTabDescriptor[] = [
  { id: "today", routeName: "index", title: "Today" },
  { id: "inbox", routeName: "inbox", title: "Inbox" },
  { id: "library", routeName: "library", title: "Library" },
  { id: "review", routeName: "review", title: "Review" },
  { id: "more", routeName: "more", title: "More" },
];

export function rewriteMobileIncomingPath(
  rawPath: string,
  shareExtensionKey?: string,
): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  if (
    shareExtensionKey !== undefined &&
    shareExtensionKey.length > 0 &&
    trimmed.includes(`dataUrl=${shareExtensionKey}`)
  ) {
    return "/share";
  }

  let pathname = trimmed;
  let search = "";
  let hash = "";

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const rawPathname = parsed.pathname.replace(/\/+$/, "");
      pathname =
        host === "recall" || host === "review" || host === "brain"
          ? `/${host}${rawPathname}`
          : rawPathname || "/";
      search = parsed.search;
      hash = parsed.hash;
    } catch {
      return trimmed;
    }
  } else {
    const hashIdx = trimmed.indexOf("#");
    const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
    hash = hashIdx === -1 ? "" : trimmed.slice(hashIdx);
    const queryIdx = beforeHash.indexOf("?");
    pathname = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
    search = queryIdx === -1 ? "" : beforeHash.slice(queryIdx);
  }

  const normalizedPath = pathname.toLowerCase().replace(/\/+$/, "") || "/";
  if (normalizedPath === "/recall" || normalizedPath === "/(tabs)/recall") {
    return `/review${search}${hash}`;
  }
  if (normalizedPath === "/brain") {
    return `/notes${search}${hash}`;
  }
  return trimmed;
}
