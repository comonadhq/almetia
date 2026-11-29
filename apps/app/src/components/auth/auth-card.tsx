import { AlmetiaMark } from "@almetia/ui";
import type { ReactNode } from "react";

export function AuthCard({
  title,
  subtitle,
  alert,
  children,
}: {
  readonly title: string;
  readonly subtitle: ReactNode;
  readonly alert?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <main className="relative flex min-h-svh flex-col items-center bg-background px-4 pt-[max(3rem,11vh)] pb-12 sm:px-6">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-80 bg-[radial-gradient(ellipse_at_top,color-mix(in_srgb,var(--primary)_10%,transparent),transparent_70%)]"
      />
      <div className="flex w-full max-w-[420px] flex-col gap-6 rounded-2xl border border-border bg-card px-6 py-8 shadow-sm sm:px-8">
        <div className="flex flex-col items-center gap-3 text-center">
          <a
            href="https://almetia.com"
            aria-label="Almetia home"
            className="inline-flex items-center gap-2.5 text-foreground transition-opacity hover:opacity-85"
          >
            <AlmetiaMark className="size-9 text-foreground" />
          </a>
          <div className="space-y-1.5">
            <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">
              {title}
            </h1>
            <div className="min-h-10 text-sm leading-relaxed text-muted-foreground">
              {subtitle}
            </div>
          </div>
        </div>

        {alert ? alert : null}

        <div>{children}</div>

        <footer className="border-t border-border/70 pt-4 text-center text-xs text-muted-foreground">
          <a
            href="https://almetia.com"
            className="transition-colors hover:text-foreground"
          >
            almetia.com
          </a>
          <span className="mx-2 opacity-50">·</span>
          <a
            href="https://almetia.com/privacy"
            className="transition-colors hover:text-foreground"
          >
            Privacy
          </a>
          <span className="mx-2 opacity-50">·</span>
          <a
            href="https://almetia.com/terms"
            className="transition-colors hover:text-foreground"
          >
            Terms
          </a>
        </footer>
      </div>
    </main>
  );
}
