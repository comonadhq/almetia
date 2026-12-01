export type DailyRecallWidgetProps =
  | {
      readonly kind: "due";
      readonly dueCount: number;
      readonly nextFront: string;
      readonly sourceTitle: string;
      readonly deepLinkUrl: string;
    }
  | {
      readonly kind: "clear";
      readonly message: string;
      readonly deepLinkUrl: string;
    };

export const EMPTY_DAILY_RECALL_WIDGET_PROPS: DailyRecallWidgetProps = {
  kind: "clear",
  message: "All caught up for today.",
  deepLinkUrl: "almetia://recall?source=widget",
};

export const SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS: DailyRecallWidgetProps = {
  kind: "clear",
  message: "Sign in to view Daily Recall.",
  deepLinkUrl: "almetia://login",
};

export interface DailyRecallWidgetTarget {
  readonly updateSnapshot: (props: DailyRecallWidgetProps) => void;
}

export function clearDailyRecallWidget(target: DailyRecallWidgetTarget): void {
  target.updateSnapshot(SIGNED_OUT_DAILY_RECALL_WIDGET_PROPS);
}

export type WidgetExposureSubject =
  | { readonly kind: "highlight"; readonly highlightId: string }
  | { readonly kind: "note"; readonly noteId: string };

export function buildWidgetExposureDeepLink(
  subject?: WidgetExposureSubject | null,
): string {
  if (subject === undefined || subject === null) {
    return "almetia://recall?source=widget";
  }
  const subjectId =
    subject.kind === "highlight" ? subject.highlightId : subject.noteId;
  return `almetia://recall?source=widget&subjectKind=${encodeURIComponent(subject.kind)}&subjectId=${encodeURIComponent(subjectId)}`;
}

export interface DueRecallSummary {
  readonly id: string;
  readonly front: string;
  readonly document_title: string | null;
  readonly highlight_id?: string | null | undefined;
  readonly note_id?: string | null | undefined;
}

export function buildDailyRecallWidgetProps(
  cards: readonly DueRecallSummary[],
): DailyRecallWidgetProps {
  const first = cards[0];
  if (first === undefined) {
    return EMPTY_DAILY_RECALL_WIDGET_PROPS;
  }
  const cleanFront = first.front.replace(/\{\{c\d+::([^}]+)\}\}/g, "[...]");
  const subject: WidgetExposureSubject | null =
    first.highlight_id !== undefined && first.highlight_id !== null
      ? { kind: "highlight", highlightId: first.highlight_id }
      : first.note_id !== undefined && first.note_id !== null
        ? { kind: "note", noteId: first.note_id }
        : null;
  return {
    kind: "due",
    dueCount: cards.length,
    nextFront:
      cleanFront.length > 140 ? `${cleanFront.slice(0, 137)}...` : cleanFront,
    sourceTitle: first.document_title ?? "Almetia Space",
    deepLinkUrl: buildWidgetExposureDeepLink(subject),
  };
}
