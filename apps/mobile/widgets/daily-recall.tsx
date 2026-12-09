import type {
  DailyRecallWidgetProps,
  DailyRecallWidgetTarget,
} from "../src/lib/widget-props";

export const dailyRecallWidget: DailyRecallWidgetTarget = {
  updateSnapshot(_props: DailyRecallWidgetProps): void {},
};

export function resetDailyRecallWidget(): void {}
