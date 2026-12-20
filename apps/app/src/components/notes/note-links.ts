import {
  type MarkdownContentProps,
  parseAlmetiaMarkdownUri,
} from "@almetia/ui";
import { useRouter } from "next/navigation";
import type { MouseEventHandler } from "react";
import type { NoteOutgoingLinkDto } from "@/lib/api";
import { passageHref, type PassageHref } from "@/lib/passage";
import type { NoteMentionTarget } from "./note-editor";

export function noteTargetHref(
  { toType, toId }: Pick<NoteOutgoingLinkDto, "toType" | "toId">,
  noteId: string | null,
): PassageHref | `/notes/${string}` {
  switch (toType) {
    case "document":
      return `/documents/${toId}`;
    case "highlight":
      return passageHref(
        { id: toId, documentId: null },
        noteId === null ? undefined : `/notes/${noteId}`,
      );
    case "note":
      return `/notes/${toId}`;
    default: {
      const unhandled: never = toType;
      return unhandled;
    }
  }
}

export function resolveNoteLinks(
  noteId: string,
  openInNewTab: boolean,
  targets?: ReadonlyMap<string, NoteMentionTarget>,
): NonNullable<MarkdownContentProps["resolveAlmetiaLink"]> {
  return (link, preview) => {
    const target = targets?.get(`${link.toType}:${link.toId}`);
    return {
      ...preview,
      href: noteTargetHref(link, noteId),
      openInNewTab,
      title: target?.label ?? preview.title,
      subtitle: target?.subtitle || preview.subtitle,
    };
  };
}

export function useEditorPassageLink(
  noteId: string | null,
  openInNewTab: boolean,
): MouseEventHandler<HTMLFormElement> {
  const router = useRouter();
  return (event) => {
    if (!(event.target instanceof Element)) return;
    const href = event.target.closest("a")?.getAttribute("href");
    if (!href) return;
    const link = parseAlmetiaMarkdownUri(href);
    if (link?.toType !== "highlight") return;
    event.preventDefault();
    const destination = noteTargetHref(link, noteId);
    if (openInNewTab || event.metaKey || event.ctrlKey || event.shiftKey) {
      window.open(destination, "_blank", "noopener,noreferrer");
    } else {
      router.push(destination);
    }
  };
}
