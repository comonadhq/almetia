import * as SecureStore from "expo-secure-store";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useColorScheme } from "react-native";
import {
  GEIST_MOBILE_TOKENS,
  type MobileColorScheme,
  type MobileThemeTokens,
} from "./geist-tokens.generated";
import {
  createMobileThemePreferenceController,
  type MobileThemePreference,
  type MobileThemePreferenceController,
  resolveMobileColorScheme,
  resolveMobileThemeTokens,
  type ThemePreferenceStorage,
} from "./theme-preference";

export interface MobileThemeContextValue {
  readonly scheme: MobileColorScheme;
  readonly preference: MobileThemePreference;
  readonly tokens: MobileThemeTokens;
  readonly setPreference: (next: MobileThemePreference) => Promise<void>;
}

const DEFAULT_CONTEXT: MobileThemeContextValue = {
  scheme: "light",
  preference: "system",
  tokens: GEIST_MOBILE_TOKENS.light,
  setPreference: async () => {},
};

const MobileThemeContext =
  createContext<MobileThemeContextValue>(DEFAULT_CONTEXT);

const secureStorePreferenceStorage: ThemePreferenceStorage = {
  getItemAsync: (key) => SecureStore.getItemAsync(key),
  setItemAsync: (key, value) => SecureStore.setItemAsync(key, value),
};

export function MobileThemeProvider(props: { readonly children: ReactNode }) {
  const systemScheme = useColorScheme();
  const [preference, setPreferenceState] =
    useState<MobileThemePreference>("system");
  const controllerRef = useRef<MobileThemePreferenceController | null>(null);

  useEffect(() => {
    const controller = createMobileThemePreferenceController(
      secureStorePreferenceStorage,
      setPreferenceState,
    );
    controllerRef.current = controller;
    void controller.hydrate();
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, []);

  const setPreference = useCallback(async (next: MobileThemePreference) => {
    const controller = controllerRef.current;
    if (controller !== null) {
      await controller.setPreference(next);
      return;
    }
    setPreferenceState(next);
  }, []);

  const scheme = resolveMobileColorScheme(preference, systemScheme);
  const tokens = resolveMobileThemeTokens(scheme);

  const value = useMemo<MobileThemeContextValue>(
    () => ({
      scheme,
      preference,
      tokens,
      setPreference,
    }),
    [scheme, preference, tokens, setPreference],
  );

  return (
    <MobileThemeContext.Provider value={value}>
      {props.children}
    </MobileThemeContext.Provider>
  );
}

export function useMobileTheme(): MobileThemeContextValue {
  return useContext(MobileThemeContext);
}
