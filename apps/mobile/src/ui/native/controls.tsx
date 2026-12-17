import {
  type ComponentRef,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  AccessibilityInfo,
  BackHandler,
  findNodeHandle,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  bindHardwareBackLayers,
  returnAccessibilityFocus,
} from "@/lib/back-layer";
import {
  resolveModalAnimationType,
  useReducedMotion,
} from "@/lib/use-reduced-motion";
import type {
  MobileColorScheme,
  MobileThemeTokens,
} from "@/theme/geist-tokens.generated";
import { useMobileTheme } from "@/theme/theme-context";
import { resolveMobileThemeTokens } from "@/theme/theme-preference";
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

function useControlTokens(
  colorScheme: MobileColorScheme | undefined,
): MobileThemeTokens {
  const { tokens } = useMobileTheme();
  return colorScheme !== undefined
    ? resolveMobileThemeTokens(colorScheme)
    : tokens;
}

export function NativeActionButton(props: NativeActionButtonProps) {
  const tokens = useControlTokens(props.colorScheme);
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      style={[
        styles.chip,
        {
          borderColor: tokens.colors.border,
          backgroundColor: tokens.colors.surfaceRaised,
          borderRadius: tokens.radii.small,
        },
      ]}
    >
      <Text style={[styles.chipText, { color: tokens.colors.text }]}>
        {props.label}
      </Text>
    </Pressable>
  );
}

export function SegmentedPicker<Value extends string>(
  props: SegmentedPickerProps<Value>,
) {
  const tokens = useControlTokens(props.colorScheme);
  return (
    <View
      accessibilityLabel={props.label}
      style={[
        styles.segmentedRow,
        {
          borderColor: tokens.colors.border,
          backgroundColor: tokens.colors.surfaceRaised,
          borderRadius: tokens.radii.small,
        },
      ]}
    >
      {props.options.map((option) => {
        const active = option.value === props.value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={`${props.label} ${option.label}`}
            onPress={() => props.onChange(option.value)}
            style={[
              styles.segmentedOption,
              {
                borderRadius: tokens.radii.small,
                backgroundColor: active ? tokens.colors.accent : "transparent",
              },
            ]}
          >
            <Text
              style={[
                styles.chipText,
                {
                  color: active ? tokens.colors.onAccent : tokens.colors.text,
                },
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function NativeStepper(props: NativeStepperProps) {
  const tokens = useControlTokens(props.colorScheme);
  const step = props.step ?? 1;
  const decrement = () =>
    props.onChange(Math.max(props.min, props.value - step));
  const increment = () =>
    props.onChange(Math.min(props.max, props.value + step));

  return (
    <View style={styles.stepperRow} accessibilityLabel={props.label}>
      <Text style={[styles.stepperLabel, { color: tokens.colors.text }]}>
        {props.label}
      </Text>
      <View style={styles.stepperControls}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Decrease ${props.label}`}
          disabled={props.value <= props.min}
          onPress={decrement}
          style={[
            styles.chip,
            {
              borderColor: tokens.colors.border,
              backgroundColor: tokens.colors.surfaceRaised,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text style={[styles.chipText, { color: tokens.colors.text }]}>
            -
          </Text>
        </Pressable>
        <Text style={[styles.stepperValue, { color: tokens.colors.textMuted }]}>
          {String(props.value)}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Increase ${props.label}`}
          disabled={props.value >= props.max}
          onPress={increment}
          style={[
            styles.chip,
            {
              borderColor: tokens.colors.border,
              backgroundColor: tokens.colors.surfaceRaised,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text style={[styles.chipText, { color: tokens.colors.text }]}>
            +
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function NativeContextMenu(
  props: NativeContextMenuProps & {
    readonly accessibilityLabel?: string;
    readonly triggerRef?: {
      current: ComponentRef<typeof Pressable> | null;
    };
  },
) {
  const tokens = useControlTokens(props.colorScheme);
  const reduceMotion = useReducedMotion();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<ComponentRef<typeof Pressable> | null>(null);
  const externalTriggerRef = props.triggerRef;
  const setTriggerNode = useCallback(
    (node: ComponentRef<typeof Pressable> | null) => {
      triggerRef.current = node;
      if (externalTriggerRef !== undefined) {
        externalTriggerRef.current = node;
      }
    },
    [externalTriggerRef],
  );

  const closeMenu = useCallback(() => {
    setOpen(false);
    returnAccessibilityFocus({
      node: triggerRef.current,
      findNodeHandle: () => findNodeHandle(triggerRef.current),
      setAccessibilityFocus: (tag) => {
        AccessibilityInfo.setAccessibilityFocus(tag);
      },
    });
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    return bindHardwareBackLayers({
      platformOs: Platform.OS,
      addEventListener: (eventName, handler) =>
        BackHandler.addEventListener(eventName, handler),
      getLayers: () => [
        {
          kind: "modal",
          active: true,
          id: props.accessibilityLabel ?? props.label,
          dismiss: () => setOpen(false),
          returnFocus: () => {
            returnAccessibilityFocus({
              node: triggerRef.current,
              findNodeHandle: () => findNodeHandle(triggerRef.current),
              setAccessibilityFocus: (tag) => {
                AccessibilityInfo.setAccessibilityFocus(tag);
              },
            });
          },
        },
      ],
    });
  }, [open, props.accessibilityLabel, props.label]);

  if (props.actions.length === 0) {
    return null;
  }

  return (
    <>
      <Pressable
        ref={setTriggerNode}
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(true)}
        style={[
          styles.chip,
          {
            borderColor: tokens.colors.border,
            backgroundColor: tokens.colors.surfaceRaised,
            borderRadius: tokens.radii.small,
          },
        ]}
      >
        <Text style={[styles.chipText, { color: tokens.colors.text }]}>
          {props.label}
        </Text>
      </Pressable>
      <Modal
        transparent
        visible={open}
        animationType={resolveModalAnimationType(reduceMotion)}
        onRequestClose={closeMenu}
      >
        <View style={[styles.scrim, { backgroundColor: tokens.colors.scrim }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close actions menu"
            style={styles.scrimBackdrop}
            onPress={closeMenu}
          />
          <View
            style={[
              styles.menuCard,
              {
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            {props.actions.map((action) => (
              <Pressable
                key={action.id}
                accessibilityRole="button"
                accessibilityLabel={action.title}
                onPress={() => {
                  closeMenu();
                  props.onAction(action.id);
                }}
                style={styles.menuItem}
              >
                <Text
                  style={[
                    styles.menuItemText,
                    {
                      color: action.destructive
                        ? tokens.colors.danger
                        : tokens.colors.text,
                    },
                  ]}
                >
                  {action.title}
                </Text>
              </Pressable>
            ))}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel"
              onPress={closeMenu}
              style={[
                styles.menuItem,
                {
                  borderTopWidth: 1,
                  borderTopColor: tokens.colors.separator,
                },
              ]}
            >
              <Text
                style={[
                  styles.menuItemText,
                  { color: tokens.colors.textMuted },
                ]}
              >
                Cancel
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: {
    fontSize: 13,
    fontWeight: "500",
  },
  segmentedRow: {
    flexDirection: "row",
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  segmentedOption: {
    flex: 1,
    paddingVertical: 6,
    paddingHorizontal: 10,
    alignItems: "center",
  },
  stepperRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  stepperLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  stepperControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  stepperValue: {
    fontSize: 13,
    minWidth: 24,
    textAlign: "center",
  },
  scrim: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  scrimBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  menuCard: {
    width: "100%",
    maxWidth: 280,
    borderWidth: 1,
    paddingVertical: 6,
  },
  menuItem: {
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  menuItemText: {
    fontSize: 15,
    fontWeight: "500",
  },
});
