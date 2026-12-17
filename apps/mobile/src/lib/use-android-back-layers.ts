import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef } from "react";
import { BackHandler, Platform } from "react-native";
import {
  type BackLayerRegistration,
  bindHardwareBackLayers,
} from "@/lib/back-layer";

type LayerProvider = () => readonly BackLayerRegistration[];

const activeAndroidBackProviders: LayerProvider[] = [];
let activeAndroidBackCleanup: (() => void) | null = null;

function collectActiveBackLayers(): readonly BackLayerRegistration[] {
  const layers: BackLayerRegistration[] = [];
  for (let idx = activeAndroidBackProviders.length - 1; idx >= 0; idx -= 1) {
    const provider = activeAndroidBackProviders[idx];
    if (provider === undefined) continue;
    for (const layer of provider()) {
      layers.push(layer);
    }
  }
  return layers;
}

function subscribeAndroidBackProvider(provider: LayerProvider): () => void {
  if (Platform.OS !== "android") {
    return () => {};
  }
  activeAndroidBackProviders.push(provider);
  if (activeAndroidBackCleanup === null) {
    activeAndroidBackCleanup = bindHardwareBackLayers({
      platformOs: Platform.OS,
      addEventListener: (eventName, handler) =>
        BackHandler.addEventListener(eventName, handler),
      getLayers: collectActiveBackLayers,
    });
  }
  return () => {
    const idx = activeAndroidBackProviders.indexOf(provider);
    if (idx >= 0) {
      activeAndroidBackProviders.splice(idx, 1);
    }
    if (
      activeAndroidBackProviders.length === 0 &&
      activeAndroidBackCleanup !== null
    ) {
      const cleanup = activeAndroidBackCleanup;
      activeAndroidBackCleanup = null;
      cleanup();
    }
  };
}

export function useAndroidBackLayers(
  getLayers: () => readonly BackLayerRegistration[],
  enabled = true,
): void {
  const getLayersRef = useRef(getLayers);
  useEffect(() => {
    getLayersRef.current = getLayers;
  }, [getLayers]);

  useFocusEffect(
    useCallback(() => {
      if (!enabled) {
        return undefined;
      }
      return subscribeAndroidBackProvider(() => getLayersRef.current());
    }, [enabled]),
  );
}
