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
  deepLinkUrl: "almetia://recall",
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

export interface DueRecallSummary {
  readonly id: string;
  readonly front: string;
  readonly document_title: string | null;
}

export function buildDailyRecallWidgetProps(
  cards: readonly DueRecallSummary[],
): DailyRecallWidgetProps {
  const first = cards[0];
  if (first === undefined) {
    return EMPTY_DAILY_RECALL_WIDGET_PROPS;
  }
  const cleanFront = first.front.replace(/\{\{c\d+::([^}]+)\}\}/g, "[...]");
  return {
    kind: "due",
    dueCount: cards.length,
    nextFront:
      cleanFront.length > 140 ? `${cleanFront.slice(0, 137)}...` : cleanFront,
    sourceTitle: first.document_title ?? "Almetia Space",
    deepLinkUrl: "almetia://recall",
  };
}
