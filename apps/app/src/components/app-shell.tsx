"use client";

import type { LibrarySearchHit } from "@almetia/schemas";
import {
  AlmetiaMark,
  type AsyncOptionsContext,
  type AsyncOptionsStatus,
  Badge,
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemIcon,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  CommandStatus,
  cn,
  colorScheme,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
  type HotkeyCatalog,
  listShortcutHelp,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Separator,
  ShortcutHelpDialog,
  type ShortcutHelpSection,
  type SidebarState,
  type ThemeChoice,
  ThemeSwitch,
  Toaster,
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
  toggleSidebarRail,
  useHotkeys,
  usePreference,
  useAsyncOptions,
  useShortcutHint,
  writeSidebarCookie,
} from "@almetia/ui";
import {
  BookText,
  FileText,
  FolderKanban,
  Highlighter,
  Inbox,
  Keyboard,
  Library,
  Link2,
  LogOut,
  Menu as MenuIcon,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Rss,
  Search,
  Settings,
  Sparkles,
  Sun,
  Sunrise,
  Upload,
  User,
  X,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  createContext,
  Fragment,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { ReaderReturnProvider, useReaderReturn } from "./reader/reader-return";
import { PortalOwnerContext } from "./portal-session";
import { createApiClient, searchLibrary } from "@/lib/api";
import {
  signOutAccount,
  subscribeOfflineAuthSignOutCleanup,
} from "@/lib/auth/sign-in";
import {
  LIBRARY_KIND_LABEL,
  libraryHitHref,
  libraryHitTitle,
  libraryRowKey,
  SearchSnippet,
} from "@/lib/search-snippet";

export type NavBadgeKey = "inbox" | "review";

declare global {
  interface Window {
    readonly almetiaDesktop?: {
      readonly onQuickCapture?: (listener: () => void) => () => void;
    };
  }
}

const ShortcutHelpTriggerContext = createContext<(() => void) | null>(null);

export function useAppShellShortcutHelp(): (() => void) | null {
  return useContext(ShortcutHelpTriggerContext);
}

export interface NavItem {
  readonly id: string;
  readonly href: Route;
  readonly label: string;
  readonly icon: React.ComponentType<{ readonly className?: string }>;
  readonly keywords: readonly string[];
  readonly badge?: NavBadgeKey;
}

export interface NavGroup {
  readonly label: "Read" | "Remember" | "Organise" | "Manage";
  readonly items: readonly NavItem[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    label: "Read",
    items: [
      {
        id: "today",
        href: "/",
        label: "Today",
        icon: Sunrise,
        keywords: ["home", "daily", "dashboard"],
      },
      {
        id: "inbox",
        href: "/inbox",
        label: "Inbox",
        icon: Inbox,
        keywords: ["triage", "later", "queue"],
        badge: "inbox",
      },
      {
        id: "library",
        href: "/library",
        label: "Library",
        icon: Library,
        keywords: ["documents", "articles", "books", "archive"],
      },
      {
        id: "feeds",
        href: "/feeds",
        label: "Feeds",
        icon: Rss,
        keywords: ["rss", "atom", "opml", "subscriptions"],
      },
    ],
  },
  {
    label: "Remember",
    items: [
      {
        id: "review",
        href: "/review",
        label: "Review",
        icon: Sparkles,
        keywords: ["recall", "rediscover", "reflect", "fsrs", "daily review"],
        badge: "review",
      },
      {
        id: "highlights",
        href: "/highlights",
        label: "Highlights",
        icon: Highlighter,
        keywords: ["passages", "quotes", "annotations"],
      },
      {
        id: "notes",
        href: "/notes",
        label: "Notes",
        icon: BookText,
        keywords: ["evergreen", "markdown", "writing"],
      },
    ],
  },
  {
    label: "Organise",
    items: [
      {
        id: "projects",
        href: "/projects",
        label: "Projects",
        icon: FolderKanban,
        keywords: ["folders", "topics", "collections"],
      },
      {
        id: "search",
        href: "/search",
        label: "Search",
        icon: Search,
        keywords: ["brain", "find", "semantic", "full-text"],
      },
    ],
  },
  {
    label: "Manage",
    items: [
      {
        id: "import",
        href: "/import",
        label: "Import",
        icon: Upload,
        keywords: ["feeds", "rss", "kindle", "epub", "pdf", "clip"],
      },
      {
        id: "settings",
        href: "/settings",
        label: "Settings",
        icon: Settings,
        keywords: ["account", "billing", "tokens", "theme"],
      },
    ],
  },
];

const ALL_NAV_ITEMS: readonly NavItem[] = NAV_GROUPS.flatMap(
  (group) => group.items,
);

const SHELL_HOTKEYS = {
  palette: {
    keys: "mod+k",
    description: "Open command palette",
    group: "General",
  },
  sidebar: {
    keys: "mod+b",
    description: "Toggle sidebar",
    group: "General",
    allowInInput: false,
  },
} as const satisfies HotkeyCatalog;

const PALETTE_MODAL_HOTKEYS = {
  closePalette: {
    keys: "mod+k",
    description: "Close command palette",
    group: "General",
    allowInInput: true,
  },
} as const satisfies HotkeyCatalog;

const DESKTOP_MEDIA_QUERY = "(min-width: 768px)";

export function resolveShellNav(pathname: string, item: NavItem): boolean {
  if (item.href === "/") {
    return pathname === "/";
  }
  if (item.href === "/inbox") {
    return (
      pathname === "/inbox" ||
      pathname.startsWith("/inbox/") ||
      pathname.startsWith("/documents")
    );
  }
  if (item.href === "/search") {
    return (
      pathname === "/search" ||
      pathname.startsWith("/search/") ||
      pathname === "/brain"
    );
  }
  if (item.href === "/review") {
    return (
      pathname === "/review" ||
      pathname.startsWith("/review/") ||
      pathname === "/recall"
    );
  }
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

function NavList({
  id,
  pathname,
  ariaLabel,
  collapsed = false,
  badgeCounts,
  onNavigate,
}: {
  readonly id?: string;
  readonly pathname: string;
  readonly ariaLabel: string;
  readonly collapsed?: boolean;
  readonly badgeCounts?: Readonly<Partial<Record<NavBadgeKey, number>>>;
  readonly onNavigate?: () => void;
}) {
  return (
    <nav
      id={id}
      aria-label={ariaLabel}
      className={
        collapsed
          ? "flex flex-1 flex-col items-center gap-1"
          : "flex flex-1 flex-col gap-4 [@media(max-height:850px)]:gap-2"
      }
    >
      {NAV_GROUPS.map((group, groupIndex) => (
        <Fragment key={group.label}>
          {collapsed && groupIndex > 0 ? (
            <Separator decorative className="my-1 w-6" />
          ) : null}
          <div
            className={
              collapsed
                ? "flex w-full flex-col items-center gap-1"
                : "flex flex-col gap-0.5"
            }
          >
            {collapsed ? null : (
              <p className="px-2.5 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                {group.label}
              </p>
            )}
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = resolveShellNav(pathname, item);
              const rawBadge =
                item.badge !== undefined
                  ? badgeCounts?.[item.badge]
                  : undefined;
              const badgeCount =
                rawBadge !== undefined && rawBadge > 0 ? rawBadge : null;

              const linkClassName = collapsed
                ? `relative flex size-9 items-center justify-center rounded-material-base border-0 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    active
                      ? "bg-muted font-medium text-foreground"
                      : "bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`
                : `flex items-center gap-2.5 rounded-material-base px-2.5 py-1.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    active
                      ? "bg-muted font-medium text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`;

              if (collapsed) {
                return (
                  <Tooltip key={item.id}>
                    <TooltipTrigger
                      render={
                        <Link
                          href={item.href}
                          aria-current={active ? "page" : undefined}
                          onClick={onNavigate}
                          className={linkClassName}
                        />
                      }
                    >
                      <Icon className="size-4 shrink-0" aria-hidden="true" />
                      <span className="sr-only">{item.label}</span>
                      {badgeCount !== null ? (
                        <span
                          aria-hidden="true"
                          className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-accent"
                        />
                      ) : null}
                    </TooltipTrigger>
                    <TooltipContent side="right">
                      <span>{item.label}</span>
                      {badgeCount !== null ? (
                        <span className="font-mono text-[11px] opacity-80">
                          {badgeCount}
                        </span>
                      ) : null}
                    </TooltipContent>
                  </Tooltip>
                );
              }

              return (
                <Link
                  key={item.id}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  onClick={onNavigate}
                  className={linkClassName}
                >
                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                  <span className="flex-1 truncate">{item.label}</span>
                  {badgeCount !== null ? (
                    <Badge
                      variant={active ? "primary" : "default"}
                      className="px-1.5 py-0 font-mono text-[11px]"
                    >
                      {badgeCount}
                    </Badge>
                  ) : null}
                </Link>
              );
            })}
          </div>
        </Fragment>
      ))}
    </nav>
  );
}

const THEME_CYCLE = {
  light: { next: "dark", icon: Sun },
  dark: { next: "system", icon: Moon },
  system: { next: "light", icon: Monitor },
} as const satisfies Record<
  ThemeChoice,
  {
    readonly next: ThemeChoice;
    readonly icon: React.ComponentType<{ readonly className?: string }>;
  }
>;

function CompactThemeButton() {
  const { value } = usePreference(colorScheme);
  const current = THEME_CYCLE[value];
  const Icon = current.icon;
  const label = `Theme: ${value} (switch to ${current.next})`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={label}
            onClick={() => {
              colorScheme.set(current.next);
            }}
          />
        }
      >
        <Icon className="size-4" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

function AccountPanel({
  userEmail,
  signingOut,
  collapsed = false,
  onOpenShortcuts,
  onSignOut,
}: {
  readonly userEmail: string | null;
  readonly signingOut: boolean;
  readonly collapsed?: boolean;
  readonly onOpenShortcuts: () => void;
  readonly onSignOut: () => void;
}) {
  const helpShortcut = useShortcutHint("shift+?");

  if (collapsed) {
    return (
      <div className="mt-4 flex flex-col items-center gap-1.5 border-t border-gray-alpha-100 pt-3">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Keyboard shortcuts"
                aria-keyshortcuts={helpShortcut.ariaKeyshortcuts}
                onClick={onOpenShortcuts}
              />
            }
          >
            <Keyboard className="size-4" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="right">
            <span>Keyboard shortcuts</span>
            <TooltipShortcut>?</TooltipShortcut>
          </TooltipContent>
        </Tooltip>

        <CompactThemeButton />

        {userEmail ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Sign out"
                  disabled={signingOut}
                  onClick={onSignOut}
                />
              }
            >
              <LogOut className="size-4" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="right">
              <span>{signingOut ? "Signing out..." : "Sign out"}</span>
            </TooltipContent>
          </Tooltip>
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Link
                  href="/login"
                  aria-label="Sign in"
                  className="flex size-9 items-center justify-center rounded-material-base border-0 bg-transparent text-foreground transition-colors hover:bg-muted"
                />
              }
            >
              <User className="size-4" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="right">Sign in</TooltipContent>
          </Tooltip>
        )}
      </div>
    );
  }

  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-gray-alpha-100 pt-3">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="w-full justify-between text-muted-foreground hover:text-foreground"
        aria-keyshortcuts={helpShortcut.ariaKeyshortcuts}
        onClick={onOpenShortcuts}
      >
        <span className="inline-flex items-center gap-2">
          <Keyboard className="size-3.5" aria-hidden="true" />
          <span>Shortcuts</span>
        </span>
        <kbd
          aria-hidden="true"
          className="rounded-sm bg-gray-alpha-100 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
        >
          ?
        </kbd>
      </Button>

      <ThemeSwitch className="w-full" />

      {userEmail ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 rounded-material-base px-2.5 py-1.5 text-xs">
            <User
              className="size-3.5 shrink-0 text-evergreen"
              aria-hidden="true"
            />
            <span className="truncate text-foreground" title={userEmail}>
              {userEmail}
            </span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-full justify-start text-muted-foreground hover:text-foreground"
            disabled={signingOut}
            onClick={onSignOut}
          >
            <LogOut className="size-4" aria-hidden="true" />
            <span>{signingOut ? "Signing out..." : "Sign out"}</span>
          </Button>
        </div>
      ) : (
        <Link
          href="/login"
          className="flex items-center gap-2 rounded-material-base px-2.5 py-2 text-sm font-medium text-foreground hover:bg-muted"
        >
          <User className="size-4" aria-hidden="true" />
          <span>Sign in</span>
        </Link>
      )}
    </div>
  );
}

const saveActions = [
  {
    value: "save-link",
    href: "/inbox?save=link",
    label: "Save link",
    keywords: ["article", "url"],
    icon: Link2,
  },
  {
    value: "save-passage",
    href: "/highlights?save=passage",
    label: "Save passage",
    keywords: ["highlight", "quote", "quotation"],
    icon: Highlighter,
  },
] as const;

function DesktopSaveDialog() {
  const router = useRouter();
  const [open, setOpen] = useState(false);

  useEffect(
    () => window.almetiaDesktop?.onQuickCapture?.(() => setOpen(true)),
    [],
  );

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogBackdrop className="motion-reduce:transition-none" />
      <DialogContent className="max-h-[90dvh] max-w-sm gap-3 overflow-y-auto p-4 motion-reduce:transition-none sm:p-6">
        <DialogTitle>Save</DialogTitle>
        {saveActions.map(({ value, href, label, icon: Icon }) => (
          <DialogClose
            key={value}
            className="h-auto min-h-11 justify-start gap-2 text-left whitespace-normal motion-reduce:transition-none"
            action={() => router.push(href)}
          >
            <Icon aria-hidden="true" />
            {label}
          </DialogClose>
        ))}
        <DialogClose className="h-auto min-h-11 self-end bg-transparent motion-reduce:transition-none">
          Cancel
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}

function SaveMenu({ compact = false }: { readonly compact?: boolean }) {
  const router = useRouter();
  return (
    <Menu>
      <MenuTrigger
        variant="default"
        size={compact ? "icon" : "default"}
        aria-label="Save"
        className="motion-reduce:transition-none"
      >
        <Plus aria-hidden="true" />
        {!compact && <span>Save</span>}
      </MenuTrigger>
      <MenuContent
        align="start"
        className="min-w-48 motion-safe:transition-[opacity,transform] motion-safe:duration-[120ms] data-starting-style:opacity-0 data-ending-style:opacity-0 motion-reduce:transition-none"
      >
        {saveActions.map(({ value, href, label, icon: Icon }) => (
          <MenuItem
            key={value}
            value={value}
            className="min-h-11"
            onSelect={() => router.push(href)}
          >
            <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
            {label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function MobileHeader({
  pathname,
  userEmail,
  signingOut,
  drawerOpen,
  badgeCounts,
  paletteAriaKeyshortcuts,
  mobileTriggerRef,
  resolveDrawerFinalFocus,
  onDrawerOpenChange,
  onOpenPalette,
  onOpenShortcuts,
  onSignOut,
}: {
  readonly pathname: string;
  readonly userEmail: string | null;
  readonly signingOut: boolean;
  readonly drawerOpen: boolean;
  readonly badgeCounts?: Readonly<Partial<Record<NavBadgeKey, number>>>;
  readonly paletteAriaKeyshortcuts: string;
  readonly mobileTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly resolveDrawerFinalFocus: () => HTMLElement | null;
  readonly onDrawerOpenChange: (open: boolean) => void;
  readonly onOpenPalette: () => void;
  readonly onOpenShortcuts: () => void;
  readonly onSignOut: () => void;
}) {
  return (
    <header className="flex items-center justify-between border-b border-gray-alpha-100 bg-background px-4 py-3 md:hidden">
      <div className="flex items-center gap-2.5">
        <Drawer side="left" open={drawerOpen} onOpenChange={onDrawerOpenChange}>
          <DrawerTrigger
            ref={mobileTriggerRef}
            variant="outline"
            size="icon"
            aria-label="Open navigation"
          >
            <MenuIcon className="size-4" aria-hidden="true" />
          </DrawerTrigger>
          <DrawerBackdrop />
          <DrawerContent
            finalFocus={resolveDrawerFinalFocus}
            className="overflow-hidden"
          >
            <div className="flex shrink-0 items-center justify-between">
              <div className="flex items-center gap-2">
                <AlmetiaMark className="size-6 text-foreground" />
                <DrawerTitle>Almetia</DrawerTitle>
              </div>
              <DrawerClose
                variant="ghost"
                size="icon"
                aria-label="Close navigation"
              >
                <X className="size-4" aria-hidden="true" />
              </DrawerClose>
            </div>
            <DrawerDescription className="sr-only">
              Portal navigation and theme controls.
            </DrawerDescription>
            <div
              data-slot="drawer-scroll"
              className="flex min-h-0 flex-1 flex-col justify-between overflow-y-auto overscroll-contain"
            >
              <NavList
                pathname={pathname}
                ariaLabel="Mobile navigation"
                badgeCounts={badgeCounts}
                onNavigate={() => onDrawerOpenChange(false)}
              />
              <AccountPanel
                userEmail={userEmail}
                signingOut={signingOut}
                onOpenShortcuts={() => {
                  onDrawerOpenChange(false);
                  onOpenShortcuts();
                }}
                onSignOut={onSignOut}
              />
            </div>
          </DrawerContent>
        </Drawer>

        <Link
          href="/"
          className="flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground"
        >
          <AlmetiaMark className="size-6 text-foreground" />
          <span>Almetia</span>
        </Link>
      </div>

      <div className="flex items-center gap-2">
        <SaveMenu />
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label="Open command palette"
          aria-keyshortcuts={paletteAriaKeyshortcuts}
          onClick={onOpenPalette}
        >
          <Search className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </header>
  );
}

function DesktopSidebar({
  pathname,
  userEmail,
  signingOut,
  sidebarState,
  badgeCounts,
  desktopToggleRef,
  paletteShortcut,
  sidebarShortcut,
  onToggleSidebar,
  onOpenPalette,
  onOpenShortcuts,
  onSignOut,
}: {
  readonly pathname: string;
  readonly userEmail: string | null;
  readonly signingOut: boolean;
  readonly sidebarState: SidebarState;
  readonly badgeCounts?: Readonly<Partial<Record<NavBadgeKey, number>>>;
  readonly desktopToggleRef: RefObject<HTMLButtonElement | null>;
  readonly paletteShortcut: {
    readonly text: string;
    readonly ariaKeyshortcuts: string;
  };
  readonly sidebarShortcut: {
    readonly text: string;
    readonly ariaKeyshortcuts: string;
  };
  readonly onToggleSidebar: () => void;
  readonly onOpenPalette: () => void;
  readonly onOpenShortcuts: () => void;
  readonly onSignOut: () => void;
}) {
  const isCollapsed = sidebarState === "collapsed";

  return (
    <aside
      data-sidebar={sidebarState}
      className={`hidden shrink-0 flex-col border-r border-gray-alpha-100 bg-background-subtle py-4 motion-safe:transition-[width] motion-safe:duration-150 md:sticky md:top-0 md:flex md:h-dvh md:overflow-y-auto ${
        isCollapsed ? "items-center px-2 md:w-16" : "px-4 md:w-64"
      }`}
    >
      <div
        className={
          isCollapsed
            ? "flex flex-col items-center gap-2"
            : "flex items-center justify-between gap-2"
        }
      >
        <Link
          href="/"
          aria-label={isCollapsed ? "Almetia" : undefined}
          className={
            isCollapsed
              ? "flex size-9 items-center justify-center rounded-material-base text-foreground transition-colors hover:bg-muted"
              : "flex min-w-0 items-center gap-2.5 rounded-material-base px-2 py-1.5 text-foreground transition-colors hover:bg-muted"
          }
        >
          <AlmetiaMark className="size-6 shrink-0 text-foreground" />
          {isCollapsed ? null : (
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold tracking-tight text-foreground">
                Almetia
              </p>
              <p className="truncate text-xs text-muted-foreground">
                Reading and Recall
              </p>
            </div>
          )}
        </Link>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                ref={desktopToggleRef}
                type="button"
                variant="ghost"
                size="icon"
                aria-expanded={!isCollapsed}
                aria-controls="portal-desktop-nav"
                aria-label={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
                aria-keyshortcuts={sidebarShortcut.ariaKeyshortcuts}
                onClick={onToggleSidebar}
              />
            }
          >
            {isCollapsed ? (
              <PanelLeftOpen className="size-4" aria-hidden="true" />
            ) : (
              <PanelLeftClose className="size-4" aria-hidden="true" />
            )}
          </TooltipTrigger>
          <TooltipContent side="right">
            <span>{isCollapsed ? "Expand sidebar" : "Collapse sidebar"}</span>
            <TooltipShortcut>{sidebarShortcut.text}</TooltipShortcut>
          </TooltipContent>
        </Tooltip>
      </div>

      <div
        className={cn(
          "mt-4 flex items-center gap-2",
          isCollapsed && "flex-col",
        )}
      >
        <SaveMenu compact={isCollapsed} />
        {isCollapsed ? (
          <div>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label="Open command palette"
                    aria-keyshortcuts={paletteShortcut.ariaKeyshortcuts}
                    onClick={onOpenPalette}
                  />
                }
              >
                <Search className="size-4" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent side="right">
                <span>Command palette</span>
                <TooltipShortcut>{paletteShortcut.text}</TooltipShortcut>
              </TooltipContent>
            </Tooltip>
          </div>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 min-w-0 flex-1 justify-between text-muted-foreground hover:text-foreground"
            aria-keyshortcuts={paletteShortcut.ariaKeyshortcuts}
            onClick={onOpenPalette}
          >
            <span className="inline-flex items-center gap-2">
              <Search className="size-3.5" aria-hidden="true" />
              <span>
                Search<span className="sr-only"> commands and library</span>
              </span>
            </span>
            <kbd
              aria-hidden="true"
              className="rounded-sm border-0 bg-gray-alpha-100 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
            >
              {paletteShortcut.text}
            </kbd>
          </Button>
        )}
      </div>
      <div className="mt-3 flex w-full flex-1 flex-col">
        <NavList
          id="portal-desktop-nav"
          pathname={pathname}
          ariaLabel="Main navigation"
          collapsed={isCollapsed}
          badgeCounts={badgeCounts}
        />
      </div>

      <AccountPanel
        userEmail={userEmail}
        signingOut={signingOut}
        collapsed={isCollapsed}
        onOpenShortcuts={onOpenShortcuts}
        onSignOut={onSignOut}
      />
    </aside>
  );
}

interface PaletteCommand {
  readonly value: string;
  readonly label: string;
  readonly keywords: readonly string[];
  readonly icon: React.ComponentType<{ readonly className?: string }>;
  readonly shortcut?: string;
}

interface PaletteSection {
  readonly label: "Navigation" | "Actions" | "Theme";
  readonly commands: readonly PaletteCommand[];
}

interface PaletteLibraryResult {
  readonly query: string;
  readonly hit: LibrarySearchHit;
}

const PALETTE_LIBRARY_MIN_LENGTH = 2;
const PALETTE_LIBRARY_LIMIT = 6;
const SEARCH_ALL_VALUE = "search-all";

const LIBRARY_KIND_ICON = {
  document: FileText,
  highlight: Highlighter,
  note: BookText,
} as const satisfies Record<
  LibrarySearchHit["kind"],
  React.ComponentType<{ readonly className?: string }>
>;

export function matchesPaletteQuery(
  command: Pick<PaletteCommand, "label" | "keywords">,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  return [command.label, ...command.keywords].some((term) =>
    term.toLowerCase().includes(needle),
  );
}

function buildPaletteSections(
  sidebarCommand: PaletteCommand | null,
): readonly PaletteSection[] {
  return [
    {
      label: "Navigation",
      commands: ALL_NAV_ITEMS.map((item) => ({
        value: item.id,
        label: item.label,
        keywords: item.keywords,
        icon: item.icon,
      })),
    },
    {
      label: "Actions",
      commands: [
        ...saveActions,
        ...(sidebarCommand === null ? [] : [sidebarCommand]),
        {
          value: "show-shortcuts",
          label: "Keyboard shortcuts",
          keywords: ["hotkeys", "keyboard", "help", "keys"],
          icon: Keyboard,
          shortcut: "?",
        },
      ],
    },
    {
      label: "Theme",
      commands: [
        {
          value: "theme-light",
          label: "Theme: Light",
          keywords: ["appearance", "color", "bright"],
          icon: Sun,
        },
        {
          value: "theme-dark",
          label: "Theme: Dark",
          keywords: ["appearance", "color", "night"],
          icon: Moon,
        },
        {
          value: "theme-system",
          label: "Theme: System",
          keywords: ["appearance", "color", "auto"],
          icon: Monitor,
        },
      ],
    },
  ];
}

function libraryCommandValue(hit: LibrarySearchHit): string {
  return `library:${hit.kind}:${hit.id}`;
}

async function loadPaletteLibrary(
  query: string,
  { signal }: AsyncOptionsContext,
): Promise<PaletteLibraryResult[]> {
  const response = await searchLibrary(
    createApiClient(),
    { query, limit: PALETTE_LIBRARY_LIMIT },
    { signal },
  );
  return response.hits
    .filter((hit) => hit.appUrl !== null)
    .map((hit) => ({ query, hit }));
}

function describeLibraryStatus(
  status: AsyncOptionsStatus,
  searching: boolean,
  count: number,
): string {
  if (!searching) return "";
  if (status === "loading") return "Searching library…";
  if (status === "error") {
    return "Library search failed. Commands still work.";
  }
  return count === 1 ? "1 library result" : `${String(count)} library results`;
}

function CommandPaletteBody({
  sidebarCommand,
  onAction,
  onClose,
}: {
  readonly sidebarCommand: PaletteCommand | null;
  readonly onAction: (value: string) => void;
  readonly onClose: () => void;
}) {
  const router = useRouter();
  const { rememberCommand } = useReaderReturn();
  const [query, setQuery] = useState("");
  const library = useAsyncOptions(loadPaletteLibrary, {
    debounce: 200,
    minLength: PALETTE_LIBRARY_MIN_LENGTH,
  });
  const needle = query.trim();
  const searching = needle.length >= PALETTE_LIBRARY_MIN_LENGTH;
  const hits =
    searching && library.status !== "error"
      ? library.items
          .filter((result) => result.query === needle)
          .map((result) => result.hit)
      : [];
  const sections = buildPaletteSections(sidebarCommand)
    .map((section) => ({
      ...section,
      commands: section.commands.filter((command) =>
        matchesPaletteQuery(command, needle),
      ),
    }))
    .filter((section) => section.commands.length > 0);

  function handleAction(value: string) {
    if (value === SEARCH_ALL_VALUE) {
      onClose();
      router.push(`/search?q=${encodeURIComponent(needle)}`);
      return;
    }
    const index = hits.findIndex(
      (candidate) => libraryCommandValue(candidate) === value,
    );
    const hit = hits[index];
    if (hit !== undefined) {
      const href = libraryHitHref(
        hit,
        `/search?q=${encodeURIComponent(needle)}`,
      );
      rememberCommand(needle, libraryRowKey(hit), href, index);
      onClose();
      router.push(href);
      return;
    }
    onAction(value);
  }

  return (
    <Command
      filter={false}
      query={query}
      onQueryChange={(next) => {
        setQuery(next);
        library.setQuery(next.trim());
      }}
      status={searching ? library.status : "idle"}
      onAction={handleAction}
    >
      <CommandInput
        aria-label="Search commands"
        placeholder="Jump to a page or search your library..."
      />
      <CommandStatus>
        {describeLibraryStatus(library.status, searching, hits.length)}
      </CommandStatus>
      <CommandEmpty>No matching destination.</CommandEmpty>
      <CommandList className="max-h-[min(28rem,60dvh)]">
        {sections.map((section, index) => (
          <Fragment key={section.label}>
            {index > 0 ? <CommandSeparator /> : null}
            <CommandGroup>
              <CommandGroupLabel>{section.label}</CommandGroupLabel>
              {section.commands.map((command) => {
                const Icon = command.icon;
                return (
                  <CommandItem
                    key={command.value}
                    value={command.value}
                    label={command.label}
                  >
                    <CommandItemIcon>
                      <Icon aria-hidden="true" />
                    </CommandItemIcon>
                    <span>{command.label}</span>
                    {command.shortcut !== undefined ? (
                      <CommandShortcut>{command.shortcut}</CommandShortcut>
                    ) : null}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </Fragment>
        ))}
        {hits.length > 0 ? (
          <>
            {sections.length > 0 ? <CommandSeparator /> : null}
            <CommandGroup>
              <CommandGroupLabel>Library</CommandGroupLabel>
              {hits.map((hit) => {
                const Icon = LIBRARY_KIND_ICON[hit.kind];
                const title = libraryHitTitle(hit);
                return (
                  <CommandItem
                    key={libraryCommandValue(hit)}
                    value={libraryCommandValue(hit)}
                    label={title}
                  >
                    <CommandItemIcon>
                      <Icon aria-hidden="true" />
                    </CommandItemIcon>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{title}</span>
                      <SearchSnippet
                        snippet={hit.snippet}
                        className="truncate text-xs text-muted-foreground"
                      />
                    </span>
                    <Badge className="shrink-0 px-1.5 py-0 text-[11px]">
                      {LIBRARY_KIND_LABEL[hit.kind]}
                    </Badge>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </>
        ) : null}
        {needle.length > 0 ? (
          <>
            <CommandSeparator />
            <CommandGroup>
              <CommandGroupLabel>Search</CommandGroupLabel>
              <CommandItem value={SEARCH_ALL_VALUE} label={needle}>
                <CommandItemIcon>
                  <Search aria-hidden="true" />
                </CommandItemIcon>
                <span className="truncate">
                  Search all for &ldquo;{needle}&rdquo;
                </span>
              </CommandItem>
            </CommandGroup>
          </>
        ) : null}
      </CommandList>
    </Command>
  );
}

function CommandPaletteDialog({
  open,
  sidebarCommand,
  contentRef,
  onOpenChange,
  onAction,
}: {
  readonly open: boolean;
  readonly sidebarCommand: PaletteCommand | null;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAction: (value: string) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop />
      <DialogContent
        ref={contentRef}
        className="max-w-lg gap-0 overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Search portal navigation targets, actions, theme controls, and your
          library.
        </DialogDescription>
        <CommandPaletteBody
          sidebarCommand={sidebarCommand}
          onAction={onAction}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

export function AppShell({
  userEmail,
  ownerId = null,
  initialSidebarState = "expanded",
  badgeCounts,
  children,
}: {
  readonly userEmail: string | null;
  readonly ownerId?: string | null;
  readonly initialSidebarState?: SidebarState;
  readonly badgeCounts?: Readonly<Partial<Record<NavBadgeKey, number>>>;
  readonly children: React.ReactNode;
}) {
  const pathname = usePathname();
  const isDocumentDetail = /^\/documents\/[^/]+\/?$/.test(pathname);
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const [sidebarState, setSidebarState] =
    useState<SidebarState>(initialSidebarState);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpSections, setHelpSections] = useState<
    readonly ShortcutHelpSection[] | undefined
  >(undefined);

  const paletteContentRef = useRef<HTMLDivElement>(null);
  const desktopToggleRef = useRef<HTMLButtonElement>(null);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);
  const prePaletteHelpRef = useRef<readonly ShortcutHelpSection[]>([]);
  const preDrawerHelpRef = useRef<readonly ShortcutHelpSection[]>([]);
  const drawerOpenRef = useRef(drawerOpen);
  const restoreDesktopFocusRef = useRef(false);

  const isCollapsed = sidebarState === "collapsed";
  const paletteShortcut = useShortcutHint("mod+k");
  const sidebarShortcut = useShortcutHint("mod+b");
  const sidebarCommand = isDocumentDetail
    ? null
    : {
        value: "toggle-sidebar",
        label: isCollapsed ? "Expand sidebar" : "Collapse sidebar",
        keywords: ["sidebar", "rail", "collapse", "expand", "menu"],
        icon: isCollapsed ? PanelLeftOpen : PanelLeftClose,
        shortcut: sidebarShortcut.text,
      };

  useEffect(() => {
    drawerOpenRef.current = drawerOpen;
  }, [drawerOpen]);

  function handleToggleSidebar() {
    const next = toggleSidebarRail(sidebarState);
    setSidebarState(next);
    writeSidebarCookie(next);
  }

  function openPalette() {
    prePaletteHelpRef.current = listShortcutHelp();
    setPaletteOpen(true);
  }

  function handleDrawerOpenChange(next: boolean) {
    if (next) {
      preDrawerHelpRef.current = listShortcutHelp();
    }
    setDrawerOpen(next);
  }

  const openShortcutsHelp = useCallback(
    (source: "page" | "palette" | "drawer" = "page") => {
      const sections =
        source === "palette"
          ? prePaletteHelpRef.current
          : source === "drawer"
            ? preDrawerHelpRef.current
            : listShortcutHelp();
      setHelpSections(sections);
      setHelpOpen(true);
    },
    [],
  );

  const openPageShortcutsHelp = useCallback(
    () => openShortcutsHelp("page"),
    [openShortcutsHelp],
  );

  function handleHelpOpenChange(next: boolean) {
    setHelpOpen(next);
    if (!next) {
      setHelpSections(undefined);
    }
  }

  useHotkeys(SHELL_HOTKEYS, {
    palette: paletteOpen ? false : openPalette,
    sidebar: isDocumentDetail ? false : handleToggleSidebar,
  });

  useHotkeys(
    PALETTE_MODAL_HOTKEYS,
    {
      closePalette: paletteOpen ? () => setPaletteOpen(false) : false,
    },
    { layer: paletteContentRef },
  );

  useEffect(() => subscribeOfflineAuthSignOutCleanup(), []);

  function resolveDrawerFinalFocus(): HTMLElement | null {
    if (restoreDesktopFocusRef.current) {
      restoreDesktopFocusRef.current = false;
      const target = desktopToggleRef.current;
      return target !== null && target.isConnected ? target : null;
    }
    const trigger = mobileTriggerRef.current;
    return trigger !== null && trigger.isConnected ? trigger : null;
  }

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mql = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const handleViewportChange = (event: MediaQueryListEvent) => {
      if (event.matches && drawerOpenRef.current) {
        restoreDesktopFocusRef.current = true;
        setDrawerOpen(false);
      }
    };
    mql.addEventListener("change", handleViewportChange);
    return () => {
      mql.removeEventListener("change", handleViewportChange);
    };
  }, []);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await signOutAccount();
    } finally {
      setSigningOut(false);
    }
  }

  function handleCommandAction(value: string) {
    setPaletteOpen(false);
    const navMatch =
      ALL_NAV_ITEMS.find((item) => item.id === value) ??
      saveActions.find((item) => item.value === value);
    if (navMatch !== undefined) {
      router.push(navMatch.href);
      return;
    }
    switch (value) {
      case "toggle-sidebar":
        handleToggleSidebar();
        return;
      case "show-shortcuts":
        openShortcutsHelp("palette");
        return;
      case "theme-light":
        colorScheme.set("light");
        return;
      case "theme-dark":
        colorScheme.set("dark");
        return;
      case "theme-system":
        colorScheme.set("system");
        return;
      default:
        return;
    }
  }

  return (
    <div className="flex min-h-screen flex-col overflow-x-clip bg-background text-foreground md:flex-row">
      {isDocumentDetail ? null : (
        <>
          <MobileHeader
            pathname={pathname}
            userEmail={userEmail}
            signingOut={signingOut}
            drawerOpen={drawerOpen}
            badgeCounts={badgeCounts}
            paletteAriaKeyshortcuts={paletteShortcut.ariaKeyshortcuts}
            mobileTriggerRef={mobileTriggerRef}
            resolveDrawerFinalFocus={resolveDrawerFinalFocus}
            onDrawerOpenChange={handleDrawerOpenChange}
            onOpenPalette={openPalette}
            onOpenShortcuts={() => openShortcutsHelp("drawer")}
            onSignOut={() => void handleSignOut()}
          />

          <DesktopSidebar
            pathname={pathname}
            userEmail={userEmail}
            signingOut={signingOut}
            sidebarState={sidebarState}
            badgeCounts={badgeCounts}
            desktopToggleRef={desktopToggleRef}
            paletteShortcut={paletteShortcut}
            sidebarShortcut={sidebarShortcut}
            onToggleSidebar={handleToggleSidebar}
            onOpenPalette={openPalette}
            onOpenShortcuts={() => openShortcutsHelp("page")}
            onSignOut={() => void handleSignOut()}
          />
        </>
      )}
      <PortalOwnerContext.Provider value={ownerId} key={ownerId ?? userEmail}>
        <ReaderReturnProvider>
          <main
            className={cn(
              "min-w-0 flex-1 px-4 pb-[calc(2rem+env(safe-area-inset-bottom))] sm:px-6",
              !isDocumentDetail && "pt-6 md:px-10 md:py-8",
            )}
          >
            <ShortcutHelpTriggerContext.Provider value={openPageShortcutsHelp}>
              {isDocumentDetail ? (
                children
              ) : (
                <div className="mx-auto max-w-5xl">{children}</div>
              )}
            </ShortcutHelpTriggerContext.Provider>
          </main>

          <CommandPaletteDialog
            open={paletteOpen}
            sidebarCommand={sidebarCommand}
            contentRef={paletteContentRef}
            onOpenChange={setPaletteOpen}
            onAction={handleCommandAction}
          />
        </ReaderReturnProvider>
      </PortalOwnerContext.Provider>

      <DesktopSaveDialog />
      <ShortcutHelpDialog
        open={helpOpen}
        onOpenChange={handleHelpOpenChange}
        sections={helpSections}
      />

      <Toaster />
    </div>
  );
}
