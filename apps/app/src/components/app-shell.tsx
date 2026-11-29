"use client";

import { Button, Input } from "@almetia/ui";
import {
  BookOpen,
  Brain,
  Compass,
  Inbox,
  KeyRound,
  Sparkles,
  Upload,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { readStoredApiToken, writeStoredApiToken } from "@/lib/api";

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

export function AppShell({ children }: { readonly children: React.ReactNode }) {
  const pathname = usePathname();
  const [showAuth, setShowAuth] = useState(false);
  const [tokenInput, setTokenInput] = useState(() => readStoredApiToken());
  const [savedNotice, setSavedNotice] = useState(false);

  function handleSaveToken(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    writeStoredApiToken(tokenInput);
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 1800);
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
            <p className="text-base font-semibold tracking-tight">Almetia</p>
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

        <div className="mt-4 border-t border-border pt-4">
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start text-muted-foreground"
            onClick={() => setShowAuth((prev) => !prev)}
          >
            <KeyRound className="size-4" />
            <span>Space Token</span>
          </Button>
          {showAuth ? (
            <form
              onSubmit={handleSaveToken}
              className="mt-2 flex flex-col gap-2"
            >
              <Input
                type="password"
                value={tokenInput}
                onChange={(event) => setTokenInput(event.target.value)}
                placeholder="Paste JWT or alm_pat_..."
                aria-label="Space API Bearer Token"
              />
              <Button type="submit" size="sm" variant="secondary">
                {savedNotice ? "Saved" : "Save Token"}
              </Button>
            </form>
          ) : null}
          <div className="mt-3 flex items-center gap-2 px-2 text-xs text-muted-foreground">
            <BookOpen className="size-3.5" />
            <span>Local Space · Port 3601</span>
          </div>
        </div>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto px-6 py-8 md:px-10">
        <div className="mx-auto max-w-5xl">{children}</div>
      </main>
    </div>
  );
}
