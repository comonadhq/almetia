"use client";

import { Button } from "@almetia/ui";
import {
  Brain,
  Compass,
  Inbox,
  LogOut,
  Sparkles,
  Upload,
  User,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { signOutAccount } from "@/lib/auth/sign-in";

interface NavItem {
  readonly href: Route;
  readonly label: string;
  readonly icon: React.ComponentType<{ readonly className?: string }>;
}

const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "Triage Queue", icon: Inbox },
  { href: "/recall", label: "Daily Recall", icon: Sparkles },
  { href: "/brain", label: "Second Brain", icon: Brain },
  { href: "/import", label: "Import Sources", icon: Upload },
];

export function AppShell({
  userEmail,
  children,
}: {
  readonly userEmail: string | null;
  readonly children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [signingOut, setSigningOut] = useState(false);

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await signOutAccount();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-card/60 px-4 py-5">
        <Link
          href="/"
          className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-foreground transition-colors hover:bg-muted"
        >
          <span className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <Compass className="size-4" />
          </span>
          <div>
            <p className="font-serif text-base font-semibold tracking-tight">
              Almetia
            </p>
            <p className="text-[11px] text-muted-foreground">
              Reading & Second Brain
            </p>
          </div>
        </Link>

        <nav
          aria-label="Main navigation"
          className="mt-6 flex flex-1 flex-col gap-1"
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active =
              item.href === "/"
                ? pathname === "/" || pathname.startsWith("/documents")
                : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? "bg-primary/12 text-primary"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                <Icon className="size-4" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="mt-4 space-y-2 border-t border-border pt-4">
          {userEmail ? (
            <>
              <div className="flex items-center gap-2 rounded-lg bg-muted/50 px-2.5 py-2 text-xs">
                <User className="size-3.5 shrink-0 text-evergreen" />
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
                onClick={() => void handleSignOut()}
              >
                <LogOut className="size-4" />
                <span>{signingOut ? "Signing out..." : "Sign out"}</span>
              </Button>
            </>
          ) : (
            <Link
              href="/login"
              className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm font-medium text-primary hover:bg-muted"
            >
              <User className="size-4" />
              <span>Sign in</span>
            </Link>
          )}
        </div>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto px-6 py-8 md:px-10">
        <div className="mx-auto max-w-5xl">{children}</div>
      </main>
    </div>
  );
}
