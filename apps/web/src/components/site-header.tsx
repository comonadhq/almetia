import { AlmetiaMark, buttonVariants } from "@almetia/ui";
import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { SITE } from "@/lib/site";

const NAV_LINKS = [
  { href: "#workflow", label: "Workflow" },
  { href: "#two-axes", label: "Second Brain" },
  { href: "#surfaces", label: "Clients" },
  { href: "#open-doors", label: "API & MCP" },
] as const;

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-40 border-b border-border bg-background/90 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
        <Link
          href="/"
          className="inline-flex items-center gap-2.5 text-foreground transition-opacity hover:opacity-85"
        >
          <AlmetiaMark className="size-6 text-foreground" />
          <span className="text-lg font-semibold tracking-tight">
            {SITE.name}
          </span>
        </Link>

        <nav
          aria-label="Primary"
          className="hidden items-center gap-7 text-sm text-muted-foreground md:flex"
        >
          {NAV_LINKS.map((item) => (
            <a
              key={item.href}
              href={item.href}
              className="transition-colors hover:text-foreground"
            >
              {item.label}
            </a>
          ))}
        </nav>

        <div className="flex items-center gap-3">
          <a
            href={SITE.openApiUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden text-sm text-muted-foreground transition-colors hover:text-foreground sm:inline-flex"
          >
            OpenAPI
          </a>
          <a
            href={SITE.portalUrl}
            className={buttonVariants({ variant: "default", size: "default" })}
          >
            <span>Open Portal</span>
            <ArrowUpRight className="size-4" aria-hidden="true" />
          </a>
        </div>
      </div>
    </header>
  );
}
