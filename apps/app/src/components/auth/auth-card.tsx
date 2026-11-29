import type { ReactNode } from "react";

function AlmetiaAuthMark() {
  return (
    <span className="inline-flex size-10 items-center justify-center rounded-xl border border-border bg-card shadow-xs">
      <svg
        width="20"
        height="20"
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
            <AlmetiaAuthMark />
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
