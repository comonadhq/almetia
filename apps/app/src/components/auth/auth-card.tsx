import { AlmetiaMark, Card, CardContent } from "@almetia/ui";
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
      <Card className="w-full max-w-[420px]">
        <CardContent className="flex flex-col gap-6 px-6 py-8 sm:px-8">
          <div className="flex flex-col items-center gap-3 text-center">
            <a
              href="https://almetia.com"
              aria-label="Almetia home"
              className="inline-flex items-center gap-2.5 text-foreground transition-opacity hover:opacity-85"
            >
              <AlmetiaMark className="size-9 text-foreground" />
            </a>
            <div className="space-y-1.5">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">
                {title}
              </h1>
              <div className="min-h-10 text-sm leading-relaxed text-muted-foreground">
                {subtitle}
              </div>
            </div>
          </div>

          {alert ? alert : null}

          <div>{children}</div>

          <footer className="border-t border-gray-alpha-100 pt-4 text-center text-xs text-muted-foreground">
            <a
              href="https://almetia.com"
              className="transition-colors hover:text-foreground hover:underline"
            >
              almetia.com
            </a>
            <span className="mx-2 opacity-50">·</span>
            <a
              href="https://almetia.com/privacy"
              className="transition-colors hover:text-foreground hover:underline"
            >
              Privacy
            </a>
            <span className="mx-2 opacity-50">·</span>
            <a
              href="https://almetia.com/terms"
              className="transition-colors hover:text-foreground hover:underline"
            >
              Terms
            </a>
          </footer>
        </CardContent>
      </Card>
    </main>
  );
}
