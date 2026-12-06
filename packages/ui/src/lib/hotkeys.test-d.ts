import { type HotkeyCatalog, type HotkeyChord, useHotkeys } from "./hotkeys";

const validChords: readonly HotkeyChord[] = [
  "1",
  "s",
  "space",
  "enter",
  "mod+k",
  "mod+b",
  "mod+enter",
  "mod+shift+p",
  "shift+?",
];

// @ts-expect-error bare "?" must not compile because ui-sdk matches shiftKey explicitly
const invalidBareQuestionMark: HotkeyChord = "?";

// @ts-expect-error unknown modifier alias must not compile
const invalidModifier: HotkeyChord = "cmd+k";

const SAMPLE_CATALOG = {
  help: {
    keys: "shift+?",
    description: "Show keyboard shortcuts",
    group: "General",
  },
  rateGood: {
    keys: "3",
    description: "Rate Good",
    group: "Review",
  },
} as const satisfies HotkeyCatalog;

export function useVerifyHotkeyCatalogTypes() {
  useHotkeys(SAMPLE_CATALOG, {
    help: () => {},
    rateGood: false,
  });

  useHotkeys(SAMPLE_CATALOG, {
    // @ts-expect-error unknown catalog entry must fail typechecking
    missingAction: () => {},
  });

  return [validChords, invalidBareQuestionMark, invalidModifier] as const;
}
