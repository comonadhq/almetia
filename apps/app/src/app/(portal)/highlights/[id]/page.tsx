"use client";

import {
  Badge,
  Button,
  buttonVariants,
  MarkdownContent,
  Skeleton,
} from "@almetia/ui";
import { ArrowLeft, FolderPlus, Pencil } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import {
  LearningControls,
  useLearning,
} from "@/components/review/learning-controls";
import { RemovalButton } from "@/components/removal-dialog";
import { PassageNotes } from "@/components/notes/passage-notes";
import { MemoriseDialog } from "@/components/review/memorise-dialog";
import { PassageLink } from "@/components/reader/reader-return";
import {
  HighlightUnavailable,
  readLinkedHighlight,
  SavedPassage,
} from "@/components/reader/linked-highlight";
import { useProjectOptions } from "@/lib/use-project-options";
import { AssignHighlightProjectDialog } from "@/components/projects/assign-highlight-project-dialog";
import { useResolvedMarkdownMedia } from "@/lib/use-resolved-media";
import { createApiClient, type HighlightItem } from "@/lib/api";
import { subscribeOfflineAuthInvalidation } from "@/lib/offline-store";
import {
  backHref,
  passageHref,
  requestedOrigin,
  resolveReaderBackOrigin,
} from "@/lib/passage";
import { formatProvenanceLabel, provenanceBadgeVariant } from "@/lib/portal-m2";
import { HighlightAttributionMeta } from "../highlight-attribution";

function PassageActions({ item }: { readonly item: HighlightItem }) {
  const router = useRouter();
  const back = resolveReaderBackOrigin(
    requestedOrigin(useSearchParams()),
    "/highlights",
  );
  const subject = { kind: "highlight", highlightId: item.id } as const;
  const learning = useLearning({ subject });
  const [open, setOpen] = useState(false);
  const [ids, setIds] = useState(() => new Set(item.citation?.projectIds));
  const list = useProjectOptions("active", open || ids.size > 0);
  const assigned = list.projects.filter((project) => ids.has(project.id));
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <MemoriseDialog source={subject} onAdded={learning.refresh} />
        <LearningControls learning={learning} subject={subject} compact />
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setOpen(true)}
        >
          <FolderPlus aria-hidden="true" className="size-3.5" />
          Add to Project
        </Button>
        <Link
          href={`/highlights?edit=${item.id}`}
          className={buttonVariants({ variant: "ghost", size: "sm" })}
        >
          <Pencil aria-hidden="true" className="size-3.5" />
          Edit
        </Link>
        <RemovalButton
          action={{ kind: "delete_highlight", highlightId: item.id }}
          onApplied={() => router.replace(backHref(back))}
        />
      </div>
      {assigned.length > 0 && (
        <nav aria-label="Projects" className="flex flex-wrap gap-2">
          {assigned.map((project) => (
            <Link
              key={project.id}
              href={`/projects/${project.id}`}
              className="max-w-full rounded-full bg-gray-alpha-100 px-3 py-1.5 text-xs font-medium hover:underline focus-visible:ring-2"
            >
              {project.name}
            </Link>
          ))}
        </nav>
      )}
      <AssignHighlightProjectDialog
        highlight={item}
        list={list}
        open={open}
        onOpenChange={setOpen}
        onAssigned={(projectId) =>
          setIds((previous) => new Set(previous).add(projectId))
        }
      />
    </>
  );
}

function HighlightDetail({
  id,
  from,
}: {
  readonly id: string;
  readonly from: string | undefined;
}) {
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

  const resolveMediaUrl = useResolvedMarkdownMedia([item?.note]);
  if (item === undefined) {
    return <Skeleton className="h-24 w-full" aria-label="Loading Highlight" />;
  }
  if (item === null) return <HighlightUnavailable />;
  return (
    <article className="flex flex-col gap-5">
      <h1 className="text-sm font-medium text-muted-foreground">
        Saved Highlight
      </h1>
      <div className="font-serif text-xl text-pretty sm:text-2xl">
        <SavedPassage text={item.text} />
      </div>
      {item.documentId !== null && (
        <PassageLink
          href={passageHref(item, from)}
          className="inline-flex min-h-11 items-center self-start text-sm text-accent underline underline-offset-4 focus-visible:ring-2"
        >
          {item.documentTitle || "Open Document"}
        </PassageLink>
      )}
      {item.provenance !== null && (
        <footer className="flex flex-wrap items-center gap-3">
          <Badge variant={provenanceBadgeVariant(item.provenance)}>
            {formatProvenanceLabel(item.provenance)}
          </Badge>
          <HighlightAttributionMeta item={item} />
        </footer>
      )}
      {item.note && (
        <MarkdownContent
          content={item.note}
          resolveMediaUrl={resolveMediaUrl}
          className="text-sm leading-relaxed text-muted-foreground"
        />
      )}
      {(item.documentId !== null || item.provenance !== null) && (
        <>
          <PassageActions item={item} />
          <PassageNotes highlight={item} />
        </>
      )}
    </article>
  );
}

function HighlightView() {
  const from = requestedOrigin(useSearchParams());
  const origin = resolveReaderBackOrigin(from, "/highlights");
  const back = backHref(origin);
  const { id } = useParams<{ id: string }>();
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 [overflow-wrap:anywhere]">
      <Link
        href={back}
        className="inline-flex min-h-11 items-center gap-1.5 self-start text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2"
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
        {origin.label}
      </Link>
      <HighlightDetail key={id} id={id} from={from ? back : undefined} />
    </div>
  );
}

export default function HighlightDetailPage() {
  return (
    <Suspense
      fallback={
        <Skeleton className="h-24 w-full" aria-label="Loading Highlight" />
      }
    >
      <HighlightView />
    </Suspense>
  );
}
