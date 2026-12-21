import type {
  ItemSubject,
  RemovalAction,
  RemovalCounts,
} from "@almetia/schemas";
import { formatCount } from "./portal-m2";

export function removalImpact({
  action,
  highlightCount,
  cardCount,
  enrolmentCount,
}: RemovalCounts & { action: RemovalAction }) {
  const passages = formatCount(highlightCount, "Highlight", "Highlights");
  const cards = formatCount(cardCount, "card", "cards");
  const enrolments = formatCount(enrolmentCount, "enrolment", "enrolments");
  const retire =
    enrolmentCount && cardCount
      ? `End ${enrolments} and retire ${cards}.`
      : enrolmentCount
        ? `End ${enrolments}. There are no cards.`
        : cardCount
          ? `Retire ${cards}.`
          : "No Recall Cards will change.";
  const links = "Clear its Project links and daily pin.";
  switch (action.kind) {
    case "delete_document": {
      if (highlightCount === 0)
        return "This document has no Highlights or cards.";
      if (action.includeHighlights)
        return `Delete ${passages} with the Document. ${retire} Clear their annotations, Project links and daily pins. Keep independent Notes.`;
      const practice = [
        enrolmentCount ? enrolments : null,
        cardCount ? cards : null,
      ]
        .filter(Boolean)
        .join(" and ");
      const schedule =
        cardCount === 1
          ? "Its schedule stays the same."
          : "Schedules stay the same.";
      return [
        `Keep ${passages} with their attribution and notes.`,
        practice ? `Keep ${practice}.` : "No Recall Cards will change.",
        cardCount ? schedule : null,
      ]
        .filter(Boolean)
        .join(" ");
    }
    case "delete_highlight":
      return `Delete this Highlight and its note. ${retire} ${links} Keep other passages and independent Notes.`;
    case "delete_note":
      return `${retire} ${links} Keep the Highlights this Note cites.`;
    case "end_learning":
      return `${retire} Keep the text in search, past reviews, Project links and any daily pin. Apps with access can still find the text. New practice starts fresh.`;
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

export function removalTarget(action: RemovalAction): ItemSubject {
  switch (action.kind) {
    case "delete_document":
      return { kind: "document", documentId: action.documentId };
    case "delete_highlight":
      return { kind: "highlight", highlightId: action.highlightId };
    case "delete_note":
      return { kind: "note", noteId: action.noteId };
    case "end_learning":
      return action.subject;
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}
