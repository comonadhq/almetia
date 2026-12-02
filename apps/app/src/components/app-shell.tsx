"use client";

import {
  AlmetiaMark,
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
  colorScheme,
  Dialog,
  DialogBackdrop,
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
  ThemeSwitch,
  Toaster,
  useShortcut,
  useShortcutHint,
} from "@almetia/ui";
import {
  BookText,
  FolderKanban,
  Highlighter,
  Inbox,
  Library,
  LogOut,
  Menu as MenuIcon,
  Monitor,
  Moon,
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
import { useEffect, useState } from "react";
import {
  signOutAccount,
  subscribeOfflineAuthSignOutCleanup,
} from "@/lib/auth/sign-in";

interface NavItem {
  readonly id: string;
  readonly href: Route;
  readonly label: string;
  readonly icon: React.ComponentType<{ readonly className?: string }>;
}

const NAV_ITEMS: readonly NavItem[] = [
  { id: "today", href: "/", label: "Today", icon: Sunrise },
  { id: "inbox", href: "/inbox", label: "Inbox", icon: Inbox },
  { id: "library", href: "/library", label: "Library", icon: Library },
  {
    id: "highlights",
    href: "/highlights",
    label: "Highlights",
    icon: Highlighter,
  },
  { id: "notes", href: "/notes", label: "Notes", icon: BookText },
  { id: "projects", href: "/projects", label: "Projects", icon: FolderKanban },
  { id: "review", href: "/recall", label: "Review", icon: Sparkles },
  { id: "search", href: "/brain", label: "Search", icon: Search },
  { id: "import", href: "/import", label: "Import", icon: Upload },
  { id: "settings", href: "/settings", label: "Settings", icon: Settings },
];

function isNavActive(pathname: string, item: NavItem): boolean {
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
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

function NavList({
  pathname,
  ariaLabel,
  onNavigate,
}: {
  readonly pathname: string;
  readonly ariaLabel: string;
  readonly onNavigate?: () => void;
}) {
  return (
    <nav aria-label={ariaLabel} className="flex flex-1 flex-col gap-1">
      {NAV_ITEMS.map((item) => {
        const Icon = item.icon;
        const active = isNavActive(pathname, item);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            onClick={onNavigate}
            className={`flex items-center gap-2.5 rounded-material-base px-3 py-2 text-sm transition-colors ${
              active
                ? "bg-muted font-medium text-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span>{item.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

function AccountPanel({
  userEmail,
  signingOut,
  onSignOut,
}: {
  readonly userEmail: string | null;
  readonly signingOut: boolean;
  readonly onSignOut: () => void;
}) {
  return (
    <div className="mt-4 flex flex-col gap-3 border-t border-gray-alpha-100 pt-4">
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

export function AppShell({
  userEmail,
  children,
}: {
  readonly userEmail: string | null;
  readonly children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const paletteShortcut = useShortcutHint("mod+k");
  useShortcut(
    "mod+k",
    () => {
      setPaletteOpen((current) => !current);
    },
    { description: "Open command palette" },
  );

  useEffect(() => subscribeOfflineAuthSignOutCleanup(), []);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await signOutAccount();
    } finally {
      setSigningOut(false);
    }
  }

  function handleCommandAction(value: string) {
    const navMatch = NAV_ITEMS.find((item) => item.id === value);
    if (navMatch !== undefined) {
      setPaletteOpen(false);
      router.push(navMatch.href);
      return;
    }
    if (value === "theme-light") {
      colorScheme.set("light");
      setPaletteOpen(false);
    } else if (value === "theme-dark") {
      colorScheme.set("dark");
      setPaletteOpen(false);
    } else if (value === "theme-system") {
      colorScheme.set("system");
      setPaletteOpen(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col overflow-x-clip bg-background text-foreground md:flex-row">
      <header className="flex items-center justify-between border-b border-gray-alpha-100 bg-background px-4 py-3 md:hidden">
        <div className="flex items-center gap-2.5">
          <Drawer side="left" open={drawerOpen} onOpenChange={setDrawerOpen}>
            <DrawerTrigger
              variant="outline"
              size="icon"
              aria-label="Open navigation"
            >
              <MenuIcon className="size-4" aria-hidden="true" />
            </DrawerTrigger>
            <DrawerBackdrop />
            <DrawerContent className="overflow-hidden">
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
                  onNavigate={() => setDrawerOpen(false)}
                />
                <AccountPanel
                  userEmail={userEmail}
                  signingOut={signingOut}
                  onSignOut={() => void handleSignOut()}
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

        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label="Open command palette"
          aria-keyshortcuts={paletteShortcut.ariaKeyshortcuts}
          onClick={() => setPaletteOpen(true)}
        >
          <Search className="size-4" aria-hidden="true" />
        </Button>
      </header>

      <aside className="hidden w-64 shrink-0 flex-col border-r border-gray-alpha-100 bg-background-subtle px-4 py-5 md:sticky md:top-0 md:flex md:h-dvh md:overflow-y-auto">
        <Link
          href="/"
          className="flex items-center gap-2.5 rounded-material-base px-2 py-1.5 text-foreground transition-colors hover:bg-muted"
        >
          <AlmetiaMark className="size-7 text-foreground" />
          <div>
            <p className="text-sm font-semibold tracking-tight text-foreground">
              Almetia
            </p>
            <p className="text-xs text-muted-foreground">Reading and Recall</p>
          </div>
        </Link>

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-4 w-full justify-between text-muted-foreground hover:text-foreground"
          aria-keyshortcuts={paletteShortcut.ariaKeyshortcuts}
          onClick={() => setPaletteOpen(true)}
        >
          <span className="inline-flex items-center gap-2">
            <Search className="size-3.5" aria-hidden="true" />
            <span>Jump to...</span>
          </span>
          <kbd
            aria-hidden="true"
            className="rounded-sm border-0 bg-gray-alpha-100 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
          >
            {paletteShortcut.text}
          </kbd>
        </Button>

        <div className="mt-5 flex flex-1 flex-col">
          <NavList pathname={pathname} ariaLabel="Main navigation" />
        </div>

        <AccountPanel
          userEmail={userEmail}
          signingOut={signingOut}
          onSignOut={() => void handleSignOut()}
        />
      </aside>

      <main className="min-w-0 flex-1 px-4 pt-6 pb-[calc(2rem+env(safe-area-inset-bottom))] sm:px-6 md:px-10 md:py-8">
        <div className="mx-auto max-w-5xl">{children}</div>
      </main>

      <Dialog open={paletteOpen} onOpenChange={setPaletteOpen}>
        <DialogBackdrop />
        <DialogContent className="max-w-lg gap-0 overflow-hidden p-0">
          <DialogTitle className="sr-only">Command palette</DialogTitle>
          <DialogDescription className="sr-only">
            Search portal navigation targets and theme actions.
          </DialogDescription>
          <Command onAction={handleCommandAction}>
            <CommandInput
              aria-label="Search commands"
              placeholder="Jump to Today, Inbox, Library, Highlights, Projects, Review..."
            />
            <CommandEmpty>No matching destination.</CommandEmpty>
            <CommandList>
              <CommandGroup>
                <CommandGroupLabel>Navigation</CommandGroupLabel>
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  return (
                    <CommandItem key={item.id} value={item.id}>
                      <CommandItemIcon>
                        <Icon aria-hidden="true" />
                      </CommandItemIcon>
                      <span>{item.label}</span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
              <CommandSeparator />
              <CommandGroup>
                <CommandGroupLabel>Theme</CommandGroupLabel>
                <CommandItem value="theme-light">
                  <CommandItemIcon>
                    <Sun aria-hidden="true" />
                  </CommandItemIcon>
                  <span>Theme: Light</span>
                </CommandItem>
                <CommandItem value="theme-dark">
                  <CommandItemIcon>
                    <Moon aria-hidden="true" />
                  </CommandItemIcon>
                  <span>Theme: Dark</span>
                </CommandItem>
                <CommandItem value="theme-system">
                  <CommandItemIcon>
                    <Monitor aria-hidden="true" />
                  </CommandItemIcon>
                  <span>Theme: System</span>
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>

      <Toaster />
    </div>
  );
}
