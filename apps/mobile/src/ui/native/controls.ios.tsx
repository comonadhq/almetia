import {
  Button,
  ContextMenu,
  Host,
  HStack,
  Picker,
  Stepper,
  Text as SwiftText,
} from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  pickerStyle,
  tag,
} from "@expo/ui/swift-ui/modifiers";
import { useMobileTheme } from "@/theme/theme-context";
import type {
  NativeActionButtonProps,
  NativeContextMenuProps,
  NativeStepperProps,
  SegmentedPickerProps,
} from "./types";

export type {
  ContextMenuAction,
  NativeActionButtonProps,
  NativeContextMenuProps,
  NativeStepperProps,
  SegmentedPickerOption,
  SegmentedPickerProps,
} from "./types";

export function NativeActionButton(props: NativeActionButtonProps) {
  const { scheme } = useMobileTheme();
  return (
    <Host matchContents colorScheme={props.colorScheme ?? scheme}>
      <HStack spacing={8}>
        <Button
          label={props.label}
          modifiers={
            props.accessibilityLabel !== undefined
              ? [accessibilityLabel(props.accessibilityLabel)]
              : undefined
          }
          onPress={props.onPress}
        />
      </HStack>
    </Host>
  );
}

export function SegmentedPicker<Value extends string>(
  props: SegmentedPickerProps<Value>,
) {
  const { scheme } = useMobileTheme();
  return (
    <Host matchContents colorScheme={props.colorScheme ?? scheme}>
      <Picker
        label={props.label}
        selection={props.value}
        modifiers={[pickerStyle("segmented")]}
        onSelectionChange={(next) => {
          const matched = props.options.find((option) => option.value === next);
          if (matched !== undefined) {
            props.onChange(matched.value);
          }
        }}
      >
        {props.options.map((option) => (
          <SwiftText key={option.value} modifiers={[tag(option.value)]}>
            {option.label}
          </SwiftText>
        ))}
      </Picker>
    </Host>
  );
}

export function NativeStepper(props: NativeStepperProps) {
  const { scheme } = useMobileTheme();
  return (
    <Host matchContents colorScheme={props.colorScheme ?? scheme}>
      <Stepper
        label={props.label}
        value={props.value}
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        onValueChange={props.onChange}
      />
    </Host>
  );
}

export function NativeContextMenu(
  props: NativeContextMenuProps & {
    readonly accessibilityLabel?: string;
  },
) {
  const { scheme } = useMobileTheme();
  if (props.actions.length === 0) {
    return null;
  }
  return (
    <Host
      key={props.menuKey}
      matchContents
      colorScheme={props.colorScheme ?? scheme}
    >
      <ContextMenu key={props.menuKey}>
        <ContextMenu.Trigger>
          <SwiftText
            modifiers={[
              accessibilityLabel(props.accessibilityLabel ?? props.label),
            ]}
          >
            {props.label}
          </SwiftText>
        </ContextMenu.Trigger>
        <ContextMenu.Items>
          {props.actions.map((action) => (
            <Button
              key={action.id}
              label={action.title}
              role={action.destructive ? "destructive" : "default"}
              onPress={() => props.onAction(action.id)}
            />
          ))}
        </ContextMenu.Items>
      </ContextMenu>
    </Host>
  );
}
