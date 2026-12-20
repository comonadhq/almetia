"use client";

import { Badge, Skeleton } from "@almetia/ui";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import {
  HighlightUnavailable,
  readLinkedHighlight,
  SavedPassage,
} from "@/components/reader/linked-highlight";
import { createApiClient, type HighlightItem } from "@/lib/api";
import { subscribeOfflineAuthInvalidation } from "@/lib/offline-store";
import { formatProvenanceLabel, provenanceBadgeVariant } from "@/lib/portal-m2";
import { HighlightAttributionMeta } from "../highlight-attribution";

function HighlightDetail({ id }: { readonly id: string }) {
  const [item, setItem] = useState<HighlightItem | null>();
  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeOfflineAuthInvalidation(() => {
      active = false;
      setItem(null);
    });
    void readLinkedHighlight(createApiClient(), id).then(
      (highlight) => {
        if (active) setItem(highlight);
      },
      () => {
        if (active) setItem(null);
      },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [id]);

  if (item === undefined) {
    return <Skeleton className="h-24 w-full" aria-label="Loading Highlight" />;
  }
  if (item === null) return <HighlightUnavailable />;
  return (
    <article className="flex flex-col gap-5">
      <h1 className="text-xl font-semibold tracking-tight">Saved Highlight</h1>
      <div className="font-serif text-xl">
        <SavedPassage text={item.text} />
      </div>
      {item.documentId !== null && (
        <Link
          href={`/documents/${item.documentId}?highlight=${item.id}`}
          className="inline-flex min-h-11 items-center self-start text-sm text-accent underline underline-offset-4 focus-visible:ring-2"
        >
          {item.documentTitle || "Open Document"}
        </Link>
      )}
      {item.provenance !== null && (
        <footer className="flex flex-wrap items-center gap-3">
          <Badge variant={provenanceBadgeVariant(item.provenance)}>
            {formatProvenanceLabel(item.provenance)}
          </Badge>
          <HighlightAttributionMeta item={item} />
        </footer>
      )}
    </article>
  );
}

export default function HighlightDetailPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 [overflow-wrap:anywhere]">
      <Link
        href="/highlights"
        className="inline-flex min-h-11 items-center gap-1.5 self-start text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2"
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
        Back to Highlights
      </Link>
      <HighlightDetail key={id} id={id} />
    </div>
  );
}
