export const BACK_LAYER_PRIORITY = [
  "modal",
  "selection",
  "reader_panel",
  "overlay_sidebar",
  "detail",
  "router",
  "system",
] as const;

export type BackLayerKind = (typeof BACK_LAYER_PRIORITY)[number];

export type NonSystemBackLayerKind = Exclude<BackLayerKind, "system">;

export interface BackLayerRegistration {
  readonly kind: BackLayerKind;
  readonly active: boolean;
  readonly id?: string | undefined;
  readonly dismiss: () => void;
  readonly returnFocus?: (() => void) | undefined;
}

export type BackDispatchResult =
  | {
      readonly handled: true;
      readonly dismissedLayer: NonSystemBackLayerKind;
      readonly id?: string | undefined;
    }
  | {
      readonly handled: false;
      readonly dismissedLayer: "system";
    };

export function dispatchBackLayer(
  layers: readonly BackLayerRegistration[],
): BackDispatchResult {
  for (const kind of BACK_LAYER_PRIORITY) {
    const match = layers.find((layer) => layer.kind === kind && layer.active);
    if (match === undefined) {
      continue;
    }
    if (kind === "system") {
      return { handled: false, dismissedLayer: "system" };
    }
    match.dismiss();
    match.returnFocus?.();
    return {
      handled: true,
      dismissedLayer: kind,
      ...(match.id !== undefined ? { id: match.id } : {}),
    };
  }
  return { handled: false, dismissedLayer: "system" };
}

export interface HardwareBackSubscription {
  readonly remove: () => void;
}

export function bindHardwareBackLayers(params: {
  readonly platformOs: string;
  readonly addEventListener: (
    eventName: "hardwareBackPress",
    handler: () => boolean,
  ) => HardwareBackSubscription;
  readonly getLayers: () => readonly BackLayerRegistration[];
}): () => void {
  if (params.platformOs !== "android") {
    return () => {};
  }
  const subscription = params.addEventListener("hardwareBackPress", () => {
    const result = dispatchBackLayer(params.getLayers());
    return result.handled;
  });
  return () => {
    subscription.remove();
  };
}

export function returnAccessibilityFocus(params: {
  readonly node: unknown;
  readonly findNodeHandle: (node: unknown) => number | null | undefined;
  readonly setAccessibilityFocus: (tag: number) => void;
  readonly announce?: ((message: string) => void) | undefined;
  readonly announcement?: string | undefined;
}): boolean {
  const tag =
    params.node !== null && params.node !== undefined
      ? (params.findNodeHandle(params.node) ?? null)
      : null;
  if (tag !== null) {
    params.setAccessibilityFocus(tag);
  }
  if (params.announcement !== undefined && params.announcement.length > 0) {
    params.announce?.(params.announcement);
  }
  return tag !== null;
}
