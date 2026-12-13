"use client";

import {
  registerShortcut,
  type ShortcutHandler,
  type ShortcutOptions,
  shortcuts,
  type UseShortcutOptions,
} from "@ui-sdk/react/shortcuts";
import { useEffect, useLayoutEffect, useRef } from "react";

type Letter =
  | "a"
  | "b"
  | "c"
  | "d"
  | "e"
  | "f"
  | "g"
  | "h"
  | "i"
  | "j"
  | "k"
  | "l"
  | "m"
  | "n"
  | "o"
  | "p"
  | "q"
  | "r"
  | "s"
  | "t"
  | "u"
  | "v"
  | "w"
  | "x"
  | "y"
  | "z";
type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";
type NamedKey =
  | "space"
  | "enter"
  | "escape"
  | "backspace"
  | "tab"
  | "arrowup"
  | "arrowdown"
  | "arrowleft"
  | "arrowright"
  | "/"
  | "["
  | "]"
  | ","
  | ".";
type HotkeyKey = Letter | Digit | NamedKey;
type Modifier = "mod" | "shift" | "alt";

export type HotkeyChord =
  HotkeyKey | `${Modifier}+${HotkeyKey}` | `mod+shift+${HotkeyKey}` | "shift+?";

export type FocusedControlPolicy = "run" | "yield";

export type HotkeyGroup = "General" | "Navigation" | "Review" | "Reader";

export interface HotkeySpec {
  readonly keys: HotkeyChord;
  readonly description: string;
  readonly group: HotkeyGroup;
  readonly focusedControl?: FocusedControlPolicy;
  readonly allowInInput?: boolean;
  readonly repeat?: boolean;
}

export type HotkeyCatalog = Readonly<Record<string, HotkeySpec>>;

export type HotkeyHandlers<Catalog extends HotkeyCatalog> = {
  readonly [Id in keyof Catalog]?: ShortcutHandler | null | false;
};

export interface UseHotkeysOptions {
  readonly scope?: string;
  readonly layer?: UseShortcutOptions["layer"];
}

export interface ShortcutHelpRow {
  readonly keys: string;
  readonly hint: string;
  readonly ariaKeyshortcuts: string;
  readonly description: string;
}

export interface ShortcutHelpSection {
  readonly group: HotkeyGroup;
  readonly rows: readonly ShortcutHelpRow[];
}

interface RegisteredMeta {
  readonly keys: string;
  readonly description: string;
  readonly group: HotkeyGroup;
  readonly scope: string | undefined;
}

const GROUP_ORDER: readonly HotkeyGroup[] = [
  "Review",
  "Reader",
  "Navigation",
  "General",
];

const EDITABLE_SELECTORS = [
  "input",
  "textarea",
  "select",
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
] as const;

const EDITABLE_SELECTOR = EDITABLE_SELECTORS.join(",");

const INTERACTIVE_CONTROL_SELECTOR = [
  ...EDITABLE_SELECTORS,
  "button",
  "a[href]",
  "summary",
  '[role="button"]',
  '[role="tab"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
].join(",");

const registeredMeta = new Map<symbol, RegisteredMeta>();

let activeListeners = 0;
let activeKeydown: KeyboardEvent | null = null;
let composingActive = false;
let isListingHelp = false;

function onWindowKeydownCapture(event: KeyboardEvent): void {
  activeKeydown = event;
  queueMicrotask(() => {
    if (activeKeydown === event) {
      activeKeydown = null;
    }
  });
}

function onWindowKeydownBubble(event: KeyboardEvent): void {
  if (activeKeydown === event) {
    activeKeydown = null;
  }
}

function onCompositionStart(): void {
  composingActive = true;
}

function onCompositionEnd(): void {
  composingActive = false;
}

function retainKeydownObserver(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  if (activeListeners === 0) {
    window.addEventListener("keydown", onWindowKeydownCapture, {
      capture: true,
    });
    window.addEventListener("keydown", onWindowKeydownBubble, {
      capture: false,
    });
    document.addEventListener("compositionstart", onCompositionStart, {
      capture: true,
    });
    document.addEventListener("compositionend", onCompositionEnd, {
      capture: true,
    });
  }
  activeListeners += 1;

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    activeListeners -= 1;
    if (activeListeners === 0) {
      window.removeEventListener("keydown", onWindowKeydownCapture, {
        capture: true,
      });
      window.removeEventListener("keydown", onWindowKeydownBubble, {
        capture: false,
      });
      document.removeEventListener("compositionstart", onCompositionStart, {
        capture: true,
      });
      document.removeEventListener("compositionend", onCompositionEnd, {
        capture: true,
      });
      activeKeydown = null;
      composingActive = false;
    }
  };
}

function matchesInteractiveSelector(
  target: Element | null,
  selector: string,
): boolean {
  if (target === null) {
    return false;
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }
  return target.closest(selector) !== null;
}

function isEditableElement(target: Element | null): boolean {
  return matchesInteractiveSelector(target, EDITABLE_SELECTOR);
}

function isFocusedInteractiveControl(target: Element | null): boolean {
  return matchesInteractiveSelector(target, INTERACTIVE_CONTROL_SELECTOR);
}

function isImeComposing(event: KeyboardEvent | null): boolean {
  if (composingActive) {
    return true;
  }
  if (event === null) {
    return false;
  }
  return event.isComposing || event.keyCode === 229;
}

function resolveFocusedControlPolicy(spec: HotkeySpec): FocusedControlPolicy {
  if (spec.focusedControl !== undefined) {
    return spec.focusedControl;
  }
  if (spec.keys === "space" || spec.keys === "enter") {
    return "yield";
  }
  return "run";
}

function resolveLayerOption(
  layer: UseShortcutOptions["layer"],
): ShortcutOptions["layer"] {
  if (layer === undefined) {
    return undefined;
  }
  if (typeof layer === "function" || layer instanceof Element) {
    return layer;
  }
  return () => layer.current;
}

function collectActiveHandlers(
  handlers: Readonly<
    Record<string, ShortcutHandler | null | false | undefined>
  >,
): Map<string, ShortcutHandler> {
  const active = new Map<string, ShortcutHandler>();
  for (const [id, fn] of Object.entries(handlers)) {
    if (typeof fn === "function") {
      active.set(id, fn);
    }
  }
  return active;
}

function useCommitLayoutEffect(
  effect: Parameters<typeof useEffect>[0],
  deps?: Parameters<typeof useEffect>[1],
): void {
  const usePlatformEffect =
    typeof window !== "undefined" ? useLayoutEffect : useEffect;
  usePlatformEffect(effect, deps);
}

export function useHotkeys<Catalog extends HotkeyCatalog>(
  catalog: Catalog,
  handlers: HotkeyHandlers<Catalog>,
  options?: UseHotkeysOptions,
): void {
  const activeHandlers = collectActiveHandlers(handlers);
  const handlersRef = useRef<Map<string, ShortcutHandler>>(activeHandlers);

  useCommitLayoutEffect(() => {
    handlersRef.current = activeHandlers;
  });

  const activeSignature = Object.keys(catalog)
    .filter((id) => activeHandlers.has(id))
    .join("\0");

  const scope = options?.scope;
  const layer = options?.layer;

  useCommitLayoutEffect(() => {
    if (activeSignature.length === 0) {
      return;
    }

    const releaseObserver = retainKeydownObserver();
    const enabledIds = activeSignature.split("\0");
    const cleanups: (() => void)[] = [];
    const resolvedLayer = resolveLayerOption(layer);

    for (const id of enabledIds) {
      const spec = catalog[id];
      if (spec === undefined) {
        continue;
      }

      const policy = resolveFocusedControlPolicy(spec);
      const token = Symbol(id);
      registeredMeta.set(token, {
        keys: spec.keys,
        description: spec.description,
        group: spec.group,
        scope,
      });

      const unregister = registerShortcut(
        spec.keys,
        (event) => {
          if (isImeComposing(event)) {
            return;
          }
          handlersRef.current.get(id)?.(event);
        },
        {
          description: spec.description,
          scope,
          layer: resolvedLayer,
          allowInInput: spec.allowInInput,
          repeat: spec.repeat,
          when: () => {
            if (isListingHelp) {
              return true;
            }
            if (isImeComposing(activeKeydown)) {
              return false;
            }
            const target =
              activeKeydown?.target instanceof Element
                ? activeKeydown.target
                : typeof document !== "undefined"
                  ? document.activeElement
                  : null;
            if (spec.allowInInput === false && isEditableElement(target)) {
              return false;
            }
            if (policy === "yield" && isFocusedInteractiveControl(target)) {
              return false;
            }
            return true;
          },
        },
      );

      cleanups.push(() => {
        registeredMeta.delete(token);
        unregister();
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
      releaseObserver();
    };
  }, [catalog, activeSignature, scope, layer]);
}

function findGroupForShortcut(
  keys: string,
  description: string | undefined,
  scope: string | undefined,
): HotkeyGroup {
  for (const meta of registeredMeta.values()) {
    if (
      meta.keys === keys &&
      meta.description === description &&
      meta.scope === scope
    ) {
      return meta.group;
    }
  }
  for (const meta of registeredMeta.values()) {
    if (meta.keys === keys && meta.description === description) {
      return meta.group;
    }
  }
  return "General";
}

export function listShortcutHelp(): readonly ShortcutHelpSection[] {
  isListingHelp = true;
  let items: ReturnType<typeof shortcuts.list>;
  try {
    items = shortcuts.list();
  } finally {
    isListingHelp = false;
  }

  const buckets = new Map<HotkeyGroup, ShortcutHelpRow[]>();
  const seen = new Set<string>();

  for (const item of items) {
    if (!item.description) {
      continue;
    }
    const dedupeKey = `${item.keys}\0${item.description}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    const group = findGroupForShortcut(item.keys, item.description, item.scope);
    const list = buckets.get(group) ?? [];
    list.push({
      keys: item.keys,
      hint: item.hint,
      ariaKeyshortcuts: item.ariaKeyshortcuts,
      description: item.description,
    });
    buckets.set(group, list);
  }

  const sections: ShortcutHelpSection[] = [];
  for (const group of GROUP_ORDER) {
    const rows = buckets.get(group);
    if (rows !== undefined && rows.length > 0) {
      sections.push({ group, rows });
    }
  }
  return sections;
}
