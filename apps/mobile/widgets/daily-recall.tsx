import { HStack, Spacer, Text, VStack } from "@expo/ui/swift-ui";
import {
  background,
  containerBackground,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  monospacedDigit,
  padding,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import { createWidget, type WidgetEnvironment } from "expo-widgets";
import { PlatformColor } from "react-native";
import {
  clearDailyRecallWidget,
  type DailyRecallWidgetProps,
  EMPTY_DAILY_RECALL_WIDGET_PROPS,
} from "../src/lib/widget-props";

function DailyRecallLayout(
  props: DailyRecallWidgetProps,
  environment: WidgetEnvironment,
) {
  "widget";
  const primary = foregroundStyle({ type: "hierarchical", style: "primary" });
  const secondary = foregroundStyle({
    type: "hierarchical",
    style: "secondary",
  });
  const fill = frame({
    maxWidth: Infinity,
    maxHeight: Infinity,
    alignment: "topLeading",
  });
  const surface =
    environment.widgetContentMargins === undefined
      ? [padding({ all: 12 }), background(PlatformColor("systemBackground"))]
      : [containerBackground(PlatformColor("systemBackground"), "widget")];
  const root = [fill, ...surface, widgetURL(props.deepLinkUrl)];

  const header = (
    <HStack alignment="firstTextBaseline">
      <Text modifiers={[font({ textStyle: "headline" }), lineLimit(1)]}>
        Almetia Recall
      </Text>
      <Spacer minLength={8} />
      <Text
        modifiers={[
          font({ textStyle: "subheadline", weight: "semibold" }),
          monospacedDigit(),
          secondary,
        ]}
      >
        {props.kind === "due" ? String(props.dueCount) : "0"}
      </Text>
    </HStack>
  );

  return (
    <VStack alignment="leading" spacing={8} modifiers={root}>
      {header}
      {props.kind === "due" ? (
        <>
          <Text
            modifiers={[
              font({ textStyle: "subheadline" }),
              primary,
              lineLimit(environment.widgetFamily === "systemMedium" ? 4 : 3),
            ]}
          >
            {props.nextFront}
          </Text>
          <Spacer minLength={0} />
          <HStack alignment="firstTextBaseline">
            <Text
              modifiers={[
                font({ textStyle: "footnote" }),
                secondary,
                lineLimit(1),
              ]}
            >
              {props.sourceTitle}
            </Text>
            <Spacer minLength={8} />
            <Text
              modifiers={[
                font({ textStyle: "caption2" }),
                secondary,
                lineLimit(1),
              ]}
            >
              Open to review
            </Text>
          </HStack>
        </>
      ) : (
        <Text
          modifiers={[
            font({ textStyle: "subheadline" }),
            secondary,
            lineLimit(3),
          ]}
        >
          {props.message}
        </Text>
      )}
    </VStack>
  );
}

export const dailyRecallWidget = createWidget(
  "DailyRecall",
  DailyRecallLayout,
  EMPTY_DAILY_RECALL_WIDGET_PROPS,
);

export function resetDailyRecallWidget(): void {
  clearDailyRecallWidget(dailyRecallWidget);
}
