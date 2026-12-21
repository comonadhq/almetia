"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { passageHref } from "@/lib/passage";
import type { LearningSubject } from "@almetia/schemas";

export function ReviewSource({
  subject,
  documentId,
  label,
  submitting,
}: {
  readonly subject: LearningSubject;
  readonly documentId: string | null;
  readonly label: string;
  readonly submitting: boolean;
}) {
  const query = useSearchParams().toString();
  if (submitting) return label;
  const from = query ? `/review?${query}` : "/review";
  const rowKey =
    subject.kind === "note"
      ? subject.noteId
      : (documentId ?? subject.highlightId);
  return (
    <Link
      data-reader-row={rowKey}
      href={
        subject.kind === "note"
          ? `/notes/${subject.noteId}`
          : passageHref({ id: subject.highlightId, documentId }, from)
      }
      className="underline decoration-gray-alpha-300 underline-offset-4 hover:text-foreground"
    >
      {label}
    </Link>
  );
}
