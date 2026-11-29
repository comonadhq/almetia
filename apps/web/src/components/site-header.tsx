import { buttonVariants } from "@almetia/ui";
import { ArrowUpRight } from "lucide-react";
import { SITE } from "@/lib/site";

export function AlmetiaMark() {
  return (
    <span className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-card shadow-xs">
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className="text-evergreen"
      >
        <path
          d="M4.5 5.5C4.5 4.67 5.17 4 6 4H11.5C13.43 4 15 5.57 15 7.5V19.5C15 18.67 14.33 18 13.5 18H6C5.17 18 4.5 17.33 4.5 16.5V5.5Z"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinejoin="round"
        />
        <path
          d="M19.5 5.5C19.5 4.67 18.83 4 18 4H15.5C13.57 4 12 5.57 12 7.5V19.5C12 18.67 12.67 18 13.5 18H18C18.83 18 19.5 17.33 19.5 16.5V5.5Z"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinejoin="round"
        />
        <circle cx="16.5" cy="9" r="1.5" fill="currentColor" />
      </svg>
    </span>
  );
}

const NAV_LINKS = [
  { href: "#workflow", label: "Workflow" },
  { href: "#two-axes", label: "Second Brain" },
  { href: "#surfaces", label: "Clients" },
  { href: "#open-doors", label: "API & MCP" },
] as const;

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-40 border-b border-border/80 bg-background/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
        <a
          href="#"
          className="inline-flex items-center gap-2.5 text-foreground transition-opacity hover:opacity-85"
        >
          <AlmetiaMark />
          <span className="font-serif text-xl font-medium tracking-tight">
            {SITE.name}
          </span>
        </a>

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
            Open Portal
            <ArrowUpRight className="size-4" />
          </a>
        </div>
      </div>
    </header>
  );
}
