import { AlmetiaMark } from "@almetia/ui";
import Link from "next/link";
import { SITE } from "@/lib/site";

export function SiteFooter() {
  return (
    <footer className="border-t border-border bg-background">
      <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-6 px-6 py-10 sm:flex-row sm:items-center">
        <div className="flex items-center gap-2.5">
          <AlmetiaMark className="size-6 text-foreground" />
          <div>
            <p className="font-serif text-base font-medium text-foreground">
              {SITE.name}
            </p>
            <p className="text-xs text-muted-foreground">
              Built by Comonad · Personal reading, recall & Second Brain.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-6 text-sm text-muted-foreground">
          <a
            href={SITE.portalUrl}
            className="transition-colors hover:text-foreground"
          >
            Portal
          </a>
          <a
            href={SITE.openApiUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="transition-colors hover:text-foreground"
          >
            OpenAPI 3.1
          </a>
          <a
            href={`${SITE.apiUrl}/health`}
            target="_blank"
            rel="noopener noreferrer"
            className="transition-colors hover:text-foreground"
          >
            API Status
          </a>
          <Link
            href="/privacy"
            className="transition-colors hover:text-foreground"
          >
            Privacy
          </Link>
          <Link
            href="/terms"
            className="transition-colors hover:text-foreground"
          >
            Terms
          </Link>
        </div>
      </div>
    </footer>
  );
}
