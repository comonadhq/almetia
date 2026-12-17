import type { MobileColorScheme } from "@/theme/geist-tokens.generated";

export interface NativeActionButtonProps {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly colorScheme?: MobileColorScheme;
  readonly onPress: () => void;
}

export interface SegmentedPickerOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
}

export interface SegmentedPickerProps<Value extends string> {
  readonly label: string;
  readonly options: readonly SegmentedPickerOption<Value>[];
  readonly value: Value;
  readonly colorScheme?: MobileColorScheme;
  readonly onChange: (next: Value) => void;
}

export interface NativeStepperProps {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly colorScheme?: MobileColorScheme;
  readonly onChange: (next: number) => void;
}

export interface ContextMenuAction {
  readonly id: string;
  readonly title: string;
  readonly destructive?: boolean;
}

export interface NativeContextMenuProps {
  readonly label: string;
  readonly actions: readonly ContextMenuAction[];
  readonly colorScheme?: MobileColorScheme;
  readonly menuKey?: string | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly onAction: (id: string) => void;
}
