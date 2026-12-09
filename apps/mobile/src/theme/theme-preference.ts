import {
  GEIST_MOBILE_TOKENS,
  type MobileColorScheme,
  type MobileThemeTokens,
} from "./geist-tokens.generated";

export type MobileThemePreference = "system" | MobileColorScheme;

export const MOBILE_THEME_PREFERENCE_KEY = "almetia.mobile.theme_preference";

export interface ThemePreferenceStorage {
  readonly getItemAsync: (key: string) => Promise<string | null>;
  readonly setItemAsync: (key: string, value: string) => Promise<void>;
}

export function parseMobileThemePreference(
  raw: string | null | undefined,
): MobileThemePreference {
  if (raw === "light" || raw === "dark" || raw === "system") {
    return raw;
  }
  return "system";
}

export function resolveMobileColorScheme(
  preference: MobileThemePreference,
  systemScheme: string | null | undefined,
): MobileColorScheme {
  if (preference === "light" || preference === "dark") {
    return preference;
  }
  return systemScheme === "dark" ? "dark" : "light";
}

export function resolveMobileThemeTokens(
  scheme: MobileColorScheme,
): MobileThemeTokens {
  return GEIST_MOBILE_TOKENS[scheme];
}

export async function loadMobileThemePreference(
  storage: ThemePreferenceStorage,
): Promise<MobileThemePreference> {
  const raw = await storage.getItemAsync(MOBILE_THEME_PREFERENCE_KEY);
  return parseMobileThemePreference(raw);
}

export async function saveMobileThemePreference(
  storage: ThemePreferenceStorage,
  preference: MobileThemePreference,
): Promise<void> {
  await storage.setItemAsync(MOBILE_THEME_PREFERENCE_KEY, preference);
}

export interface MobileThemePreferenceController {
  readonly hydrate: () => Promise<void>;
  readonly setPreference: (next: MobileThemePreference) => Promise<void>;
  readonly dispose: () => void;
}

export function createMobileThemePreferenceController(
  storage: ThemePreferenceStorage,
  onChange: (next: MobileThemePreference) => void,
): MobileThemePreferenceController {
  let version = 0;
  let disposed = false;
  let writeChain: Promise<void> = Promise.resolve();

  return {
    hydrate: async () => {
      const startVersion = version;
      try {
        const stored = await loadMobileThemePreference(storage);
        if (!disposed && version === startVersion) {
          onChange(stored);
        }
      } catch {
        if (!disposed && version === startVersion) {
          onChange("system");
        }
      }
    },
    setPreference: (next) => {
      version += 1;
      if (!disposed) {
        onChange(next);
      }
      const task = writeChain.then(
        () => saveMobileThemePreference(storage, next),
        () => saveMobileThemePreference(storage, next),
      );
      writeChain = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },
    dispose: () => {
      disposed = true;
    },
  };
}
