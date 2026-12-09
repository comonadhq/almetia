import * as SecureStore from "expo-secure-store";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useColorScheme } from "react-native";
import {
  GEIST_MOBILE_TOKENS,
  type MobileColorScheme,
  type MobileThemeTokens,
} from "./geist-tokens.generated";
import {
  loadMobileThemePreference,
  type MobileThemePreference,
  resolveMobileColorScheme,
  resolveMobileThemeTokens,
  saveMobileThemePreference,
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

  useEffect(() => {
    let active = true;
    void loadMobileThemePreference(secureStorePreferenceStorage)
      .then((stored) => {
        if (active) {
          setPreferenceState(stored);
        }
      })
      .catch(() => {
        if (active) {
          setPreferenceState("system");
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const setPreference = useCallback(async (next: MobileThemePreference) => {
    setPreferenceState(next);
    await saveMobileThemePreference(secureStorePreferenceStorage, next);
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
