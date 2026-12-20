"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { buildDocumentReaderHref } from "../document-list-card";

export function ReviewSource({
  documentId,
  label,
  submitting,
}: {
  readonly documentId: string | null;
  readonly label: string;
  readonly submitting: boolean;
}) {
  const query = useSearchParams().toString();
  if (!documentId || submitting) return label;
  return (
    <Link
      data-reader-row={documentId}
      href={buildDocumentReaderHref(
        documentId,
        query ? `/review?${query}` : "/review",
      )}
      className="underline decoration-gray-alpha-300 underline-offset-4 hover:text-foreground"
    >
      {label}
    </Link>
  );
}
