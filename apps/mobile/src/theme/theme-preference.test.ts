import { describe, expect, test } from "bun:test";
import { GEIST_MOBILE_PALETTES } from "../components/reader/geist-theme";
import { GEIST_MOBILE_TOKENS } from "./geist-tokens.generated";
import {
  createMobileThemePreferenceController,
  loadMobileThemePreference,
  MOBILE_THEME_PREFERENCE_KEY,
  parseMobileThemePreference,
  resolveMobileColorScheme,
  resolveMobileThemeTokens,
  saveMobileThemePreference,
  type ThemePreferenceStorage,
} from "./theme-preference";

function createMemoryStorage(): {
  readonly storage: ThemePreferenceStorage;
  readonly entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  return {
    entries,
    storage: {
      getItemAsync: async (key) => entries.get(key) ?? null,
      setItemAsync: async (key, value) => {
        entries.set(key, value);
      },
    },
  };
}

describe("Mobile Geist theme preference and palettes [control:b12-mobile-theme] [criterion:B12-THEME-1]", () => {
  test("parses valid preferences and defaults unknown inputs to system", () => {
    expect(parseMobileThemePreference("system")).toBe("system");
    expect(parseMobileThemePreference("light")).toBe("light");
    expect(parseMobileThemePreference("dark")).toBe("dark");
    expect(parseMobileThemePreference("sepia")).toBe("system");
    expect(parseMobileThemePreference(null)).toBe("system");
    expect(parseMobileThemePreference(undefined)).toBe("system");
  });

  test("resolves color scheme from user override or system appearance", () => {
    expect(resolveMobileColorScheme("system", "dark")).toBe("dark");
    expect(resolveMobileColorScheme("system", "light")).toBe("light");
    expect(resolveMobileColorScheme("system", null)).toBe("light");
    expect(resolveMobileColorScheme("system", undefined)).toBe("light");
    expect(resolveMobileColorScheme("light", "dark")).toBe("light");
    expect(resolveMobileColorScheme("dark", "light")).toBe("dark");
  });

  test("round-trips persisted preference through storage", async () => {
    const { storage, entries } = createMemoryStorage();
    expect(await loadMobileThemePreference(storage)).toBe("system");

    await saveMobileThemePreference(storage, "dark");
    expect(entries.get(MOBILE_THEME_PREFERENCE_KEY)).toBe("dark");
    expect(await loadMobileThemePreference(storage)).toBe("dark");

    await saveMobileThemePreference(storage, "light");
    expect(await loadMobileThemePreference(storage)).toBe("light");
  });

  test("ignores stale initial load after user override and serializes rapid writes", async () => {
    let resolveLoad: ((value: string | null) => void) | undefined;
    const writeLog: string[] = [];
    const pendingWrites: (() => void)[] = [];
    const storageState: { persisted: string | null } = { persisted: null };

    const slowStorage: ThemePreferenceStorage = {
      getItemAsync: () =>
        new Promise<string | null>((resolve) => {
          resolveLoad = resolve;
        }),
      setItemAsync: (_key, value) =>
        new Promise<void>((resolve) => {
          writeLog.push(`start:${value}`);
          pendingWrites.push(() => {
            storageState.persisted = value;
            writeLog.push(`end:${value}`);
            resolve();
          });
        }),
    };

    const observed: string[] = [];
    const controller = createMobileThemePreferenceController(slowStorage, (p) =>
      observed.push(p),
    );

    const loadPromise = controller.hydrate();
    const firstWrite = controller.setPreference("dark");
    const secondWrite = controller.setPreference("light");

    if (resolveLoad !== undefined) {
      resolveLoad("light");
    }
    await loadPromise;
    expect(observed).toEqual(["dark", "light"]);
    expect(writeLog).toEqual(["start:dark"]);

    pendingWrites[0]?.();
    await firstWrite;
    await Promise.resolve();
    expect(writeLog).toEqual(["start:dark", "end:dark", "start:light"]);

    pendingWrites[1]?.();
    await secondWrite;
    expect(storageState.persisted).toBe("light");
    expect(writeLog).toEqual([
      "start:dark",
      "end:dark",
      "start:light",
      "end:light",
    ]);
  });

  test("derives Reader light and dark palettes from generated tokens while retaining sepia", () => {
    expect(resolveMobileThemeTokens("light")).toEqual(
      GEIST_MOBILE_TOKENS.light,
    );
    expect(resolveMobileThemeTokens("dark")).toEqual(GEIST_MOBILE_TOKENS.dark);

    expect(GEIST_MOBILE_PALETTES.light.background).toBe(
      GEIST_MOBILE_TOKENS.light.colors.background,
    );
    expect(GEIST_MOBILE_PALETTES.light.text).toBe(
      GEIST_MOBILE_TOKENS.light.colors.text,
    );
    expect(GEIST_MOBILE_PALETTES.light.accent).toBe(
      GEIST_MOBILE_TOKENS.light.colors.accent,
    );
    expect(GEIST_MOBILE_PALETTES.dark.background).toBe(
      GEIST_MOBILE_TOKENS.dark.colors.background,
    );
    expect(GEIST_MOBILE_PALETTES.dark.text).toBe(
      GEIST_MOBILE_TOKENS.dark.colors.text,
    );
    expect(GEIST_MOBILE_PALETTES.dark.textMuted).toBe(
      GEIST_MOBILE_TOKENS.dark.colors.textMuted,
    );

    const sixCharHex = /^#[0-9a-f]{6}$/;
    for (const mode of ["light", "dark", "sepia"] as const) {
      expect(GEIST_MOBILE_PALETTES[mode].background).toMatch(sixCharHex);
      expect(GEIST_MOBILE_PALETTES[mode].text).toMatch(sixCharHex);
      expect(GEIST_MOBILE_PALETTES[mode].textMuted).toMatch(sixCharHex);
    }

    expect(GEIST_MOBILE_PALETTES.sepia.background).not.toBe(
      GEIST_MOBILE_PALETTES.light.background,
    );
    expect(GEIST_MOBILE_PALETTES.sepia.colorScheme).toBe("light");
  });
});
