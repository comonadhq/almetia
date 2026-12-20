import { EmptyState, PassageContent } from "@almetia/ui";
import { z } from "zod";
import {
  type AlmetiaApiClient,
  type HighlightItem,
  listHighlights,
} from "@/lib/api";

export async function readLinkedHighlight(
  client: AlmetiaApiClient,
  highlightId: string,
): Promise<HighlightItem | null> {
  if (!z.uuid().safeParse(highlightId).success) return null;
  const { highlights } = await listHighlights(client, {
    highlightId,
    limit: 1,
  });
  return highlights.find((item) => item.id === highlightId) ?? null;
}

export function SavedPassage({ text }: { readonly text: string }) {
  return (
    <blockquote className="border-l-2 border-foreground/30 pl-5 leading-relaxed whitespace-pre-wrap">
      <PassageContent text={text} />
    </blockquote>
  );
}

export function HighlightUnavailable() {
  return (
    <EmptyState
      title="Highlight unavailable"
      description="You cannot open this passage."
    />
  );
}
