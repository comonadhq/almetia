import { ExternalLink } from "lucide-react";
import type { HighlightItem } from "@/lib/api";
import { isSafeHttpUrl } from "@/lib/portal-m2";

export function HighlightAttributionMeta({
  item,
}: {
  readonly item: HighlightItem;
}) {
  const parts = [
    item.attributedTo,
    item.attributedWork,
    item.attributedLocator,
  ].filter(Boolean);
  if (parts.length === 0 && !isSafeHttpUrl(item.attributedUrl)) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      {parts.length > 0 ? <span>{parts.join(" · ")}</span> : null}
      {isSafeHttpUrl(item.attributedUrl) ? (
        <a
          href={item.attributedUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-1 text-accent underline underline-offset-4"
        >
          <span>Source</span>
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      ) : null}
    </div>
  );
}
