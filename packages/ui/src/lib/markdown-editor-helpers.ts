import type { Editor, JSONContent } from "@tiptap/react";
import { Extension } from "@tiptap/react";
import { closeHistory } from "@tiptap/pm/history";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import {
  type EditorChange,
  type TextEditorAdapter,
  textFieldAdapter,
} from "@ui-sdk/react/trigger-menu";
import {
  isAllowedMarkdownUrl,
  transformMarkdownUrl,
} from "../components/markdown-content";

export type LossyMarkdownReason =
  | "crlf"
  | "tilde_fence"
  | "image"
  | "html"
  | "footnote"
  | "reference_link"
  | "task_list";

interface CodeFence {
  readonly char: "`" | "~";
  readonly length: number;
}

const IMAGE_RE = /!\[[\s\S]*?\]\([^)\n]+\)|!\[[\s\S]*?\]\[[^\]]*\]/;
const RAW_HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/;
const FOOTNOTE_REF_RE = /\[\^[^\]\s]+\]/;
const REF_LINK_DEF_RE = /^(?: {0,3}> ?)*[ ]{0,3}\[[^\]^][^\]]*\]:[ \t]+\S+/;
const TASK_LIST_RE =
  /^(?: {0,3}> ?)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\](?:[ \t]+|$)/;

function matchFenceStart(line: string): CodeFence | null {
  const stripped = line.replace(/^(?: {0,3}> ?)* {0,3}/, "");
  const first = stripped[0];
  if (first !== "`" && first !== "~") {
    return null;
  }
  let count = 0;
  while (count < stripped.length && stripped[count] === first) {
    count += 1;
  }
  if (count < 3) {
    return null;
  }
  if (first === "`" && stripped.slice(count).includes("`")) {
    return null;
  }
  return { char: first, length: count };
}

function isFenceEnd(line: string, fence: CodeFence): boolean {
  const stripped = line.replace(/^(?: {0,3}> ?)* {0,3}/, "");
  let count = 0;
  while (count < stripped.length && stripped[count] === fence.char) {
    count += 1;
  }
  if (count < fence.length) {
    return false;
  }
  return /^[ \t]*$/.test(stripped.slice(count));
}

function findMatchingBacktickRun(
  text: string,
  from: number,
  runLen: number,
): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let count = 0;
      while (i + count < text.length && text[i + count] === "`") {
        count += 1;
      }
      if (count === runLen) {
        return i;
      }
      i += count;
      continue;
    }
    i += 1;
  }
  return -1;
}

function stripInlineCodeAndEscapes(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (next !== "\n") {
        out += "  ";
        i += 2;
        continue;
      }
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") {
        run += 1;
      }
      const closeIdx = findMatchingBacktickRun(text, i + run, run);
      if (closeIdx !== -1) {
        for (let k = i; k < closeIdx + run; k += 1) {
          out += text[k] === "\n" ? "\n" : " ";
        }
        i = closeIdx + run;
        continue;
      }
      out += "`".repeat(run);
      i += run;
      continue;
    }
    out += ch ?? "";
    i += 1;
  }
  return out;
}

/** Detects Markdown syntax that Tiptap AST round-trip would alter or drop, so the editor opens in raw mode. */
export function detectLossyMarkdown(
  markdown: string,
): LossyMarkdownReason | null {
  if (markdown.includes("\r")) {
    return "crlf";
  }

  const lines = markdown.split("\n");
  const nonFencedLines: string[] = [];
  let activeFence: CodeFence | null = null;
  let prevBlankOrStart = true;
  let inIndentedCode = false;

  for (const line of lines) {
    if (activeFence !== null) {
      if (isFenceEnd(line, activeFence)) {
        activeFence = null;
        prevBlankOrStart = false;
      }
      nonFencedLines.push("");
      continue;
    }

    const opened = matchFenceStart(line);
    if (opened !== null) {
      if (opened.char === "~") {
        return "tilde_fence";
      }
      activeFence = opened;
      inIndentedCode = false;
      prevBlankOrStart = false;
      nonFencedLines.push("");
      continue;
    }

    const isBlank = /^[ \t]*$/.test(line);
    const isIndented = /^(?: {4}|\t)/.test(line);
    if (isIndented && (prevBlankOrStart || inIndentedCode)) {
      inIndentedCode = true;
      nonFencedLines.push("");
      continue;
    }
    if (!isBlank) {
      inIndentedCode = false;
    }
    prevBlankOrStart = isBlank;

    if (REF_LINK_DEF_RE.test(line)) {
      return "reference_link";
    }
    if (TASK_LIST_RE.test(line)) {
      return "task_list";
    }
    nonFencedLines.push(line);
  }

  const sanitized = stripInlineCodeAndEscapes(nonFencedLines.join("\n"));
  if (IMAGE_RE.test(sanitized)) {
    return "image";
  }
  if (FOOTNOTE_REF_RE.test(sanitized)) {
    return "footnote";
  }
  if (RAW_HTML_TAG_RE.test(sanitized)) {
    return "html";
  }

  return null;
}

export function formatLossyMarkdownNotice(reason: LossyMarkdownReason): string {
  switch (reason) {
    case "crlf":
      return "Opened in raw Markdown to keep CRLF line endings intact. Switching to rich mode normalizes CRLF to LF on edit.";
    case "tilde_fence":
      return "Opened in raw Markdown to keep tilde code fences intact. Switching to rich mode converts tilde fences on edit.";
    case "image":
      return "Opened in raw Markdown to keep image syntax intact. Switching to rich mode flattens image syntax on edit.";
    case "html":
      return "Opened in raw Markdown to keep raw HTML intact. Switching to rich mode drops or converts raw HTML on edit.";
    case "footnote":
      return "Opened in raw Markdown to keep footnotes intact. Switching to rich mode removes footnote syntax on edit.";
    case "reference_link":
      return "Opened in raw Markdown to keep reference links intact. Switching to rich mode flattens reference definitions on edit.";
    case "task_list":
      return "Opened in raw Markdown to keep task list checkboxes intact. Switching to rich mode drops task checkboxes on edit.";
    default: {
      const unhandled: never = reason;
      return unhandled;
    }
  }
}

export function formatLossySwitchWarning(reason: LossyMarkdownReason): string {
  switch (reason) {
    case "crlf":
      return "Rich mode normalizes CRLF line endings to LF when you edit. Stay in raw Markdown to keep CRLF line endings intact.";
    case "tilde_fence":
      return "Rich mode converts tilde code fences to backtick fences when you edit. Stay in raw Markdown to keep tilde fences intact.";
    case "image":
      return "Rich mode cannot preserve Markdown image syntax and will flatten images to alt text when you edit. Stay in raw Markdown to keep image syntax intact.";
    case "html":
      return "Rich mode strips or converts raw HTML tags when you edit. Stay in raw Markdown to keep raw HTML intact.";
    case "footnote":
      return "Rich mode removes footnote syntax when you edit. Stay in raw Markdown to keep footnotes intact.";
    case "reference_link":
      return "Rich mode flattens reference link definitions when you edit. Stay in raw Markdown to keep reference links intact.";
    case "task_list":
      return "Rich mode drops task list checkboxes when you edit. Stay in raw Markdown to keep task list checkboxes intact.";
    default: {
      const unhandled: never = reason;
      return unhandled;
    }
  }
}

function findInlineLinkEnd(text: string, openBracket: number): number {
  let i = openBracket + 1;
  let bracketDepth = 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length && text[i + 1] !== "\n") {
      i += 2;
      continue;
    }
    if (ch === "\n" && text[i + 1] === "\n") {
      return -1;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") {
        run += 1;
      }
      const closeIdx = findMatchingBacktickRun(text, i + run, run);
      if (closeIdx !== -1) {
        i = closeIdx + run;
        continue;
      }
      i += run;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        break;
      }
    }
    i += 1;
  }
  if (bracketDepth !== 0 || text[i + 1] !== "(") {
    return -1;
  }
  let j = i + 2;
  let parenDepth = 1;
  let inAngle = false;
  while (j < text.length) {
    const ch = text[j];
    if (ch === "\\" && j + 1 < text.length && text[j + 1] !== "\n") {
      j += 2;
      continue;
    }
    if (ch === "\n" && text[j + 1] === "\n") {
      return -1;
    }
    if (!inAngle && ch === "<" && j === i + 2) {
      inAngle = true;
      j += 1;
      continue;
    }
    if (inAngle) {
      if (ch === ">") {
        inAngle = false;
      } else if (ch === "\n") {
        return -1;
      }
      j += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        return j;
      }
    }
    j += 1;
  }
  return -1;
}

/** Returns true when a raw Markdown caret sits inside fenced/indented code, a code span, or a Markdown link. */
export function isRawCursorInCodeOrLink(
  markdown: string,
  cursorOffset: number,
): boolean {
  const clamped = Math.max(0, Math.min(cursorOffset, markdown.length));
  const lines = markdown.split("\n");
  const maskedLines: string[] = [];
  let activeFence: CodeFence | null = null;
  let prevBlankOrStart = true;
  let inIndentedCode = false;
  let lineOffset = 0;

  for (const line of lines) {
    const lineEnd = lineOffset + line.length;
    const cursorOnLine = clamped >= lineOffset && clamped <= lineEnd;
    let isCodeLine = false;

    if (activeFence !== null) {
      isCodeLine = true;
      if (isFenceEnd(line, activeFence)) {
        activeFence = null;
        prevBlankOrStart = false;
      }
    } else {
      const opened = matchFenceStart(line);
      if (opened !== null) {
        isCodeLine = true;
        activeFence = opened;
        inIndentedCode = false;
        prevBlankOrStart = false;
      } else {
        const isBlank = /^[ \t]*$/.test(line);
        const isIndented = /^(?: {4}|\t)/.test(line);
        if (isIndented && (prevBlankOrStart || inIndentedCode)) {
          isCodeLine = true;
          inIndentedCode = true;
        } else {
          if (!isBlank) {
            inIndentedCode = false;
          }
          prevBlankOrStart = isBlank;
        }
      }
    }

    if (isCodeLine && cursorOnLine) {
      return true;
    }
    maskedLines.push(isCodeLine ? " ".repeat(line.length) : line);
    lineOffset = lineEnd + 1;
  }

  const masked = maskedLines.join("\n");
  let i = 0;
  while (i < masked.length && i <= clamped) {
    const ch = masked[i];
    if (ch === "\\" && i + 1 < masked.length && masked[i + 1] !== "\n") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < masked.length && masked[i + run] === "`") {
        run += 1;
      }
      const closeIdx = findMatchingBacktickRun(masked, i + run, run);
      if (closeIdx !== -1) {
        if (clamped > i && clamped < closeIdx + run) {
          return true;
        }
        i = closeIdx + run;
        continue;
      }
      if (
        clamped >= i + run &&
        !masked.slice(i + run, clamped).includes("\n\n")
      ) {
        return true;
      }
      i += run;
      continue;
    }
    if (ch === "[") {
      const linkEnd = findInlineLinkEnd(masked, i);
      if (linkEnd !== -1) {
        if (clamped > i && clamped <= linkEnd) {
          return true;
        }
        i = linkEnd + 1;
        continue;
      }
    }
    i += 1;
  }

  return false;
}

export function escapeMarkdownLinkLabel(label: string): string {
  return label
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

export function serializeMarkdownLink(label: string, href: string): string {
  const safeHref = transformMarkdownUrl(href);
  if (safeHref.length === 0) {
    return label;
  }
  return `[${escapeMarkdownLinkLabel(label)}](${safeHref})`;
}

export function parseSerializedLinkPayload(content: string): {
  readonly label: string;
  readonly href: string;
  readonly trailingSpace: boolean;
} | null {
  const trimmedEnd = content.endsWith(" ") ? content.slice(0, -1) : content;
  const trailingSpace = content.endsWith(" ");
  if (!trimmedEnd.startsWith("[") || !trimmedEnd.endsWith(")")) {
    return null;
  }
  const splitIdx = trimmedEnd.lastIndexOf("](");
  if (splitIdx <= 0) {
    return null;
  }
  const rawLabel = trimmedEnd.slice(1, splitIdx);
  const rawHref = trimmedEnd.slice(splitIdx + 2, -1);
  const safeHref = transformMarkdownUrl(rawHref);
  if (safeHref.length === 0) {
    return null;
  }
  const label = rawLabel
    .replace(/\\\]/g, "]")
    .replace(/\\\[/g, "[")
    .replace(/\\\\/g, "\\");
  return { label, href: safeHref, trailingSpace };
}

export function createCodeSafeTextFieldAdapter(
  field: HTMLTextAreaElement,
): TextEditorAdapter {
  const base = textFieldAdapter(field);
  return {
    get element() {
      return base.element;
    },
    textBefore(length) {
      const start = field.selectionStart ?? 0;
      if (isRawCursorInCodeOrLink(field.value, start)) {
        return null;
      }
      return base.textBefore(length);
    },
    selection: () => base.selection(),
    rectAt: (offset) => base.rectAt(offset),
    replace: (range, content) => base.replace(range, content),
    subscribe: (listener) => base.subscribe(listener),
    composing: () => base.composing(),
    submit: base.submit,
  };
}

export function isEditorSelectionInCodeOrLink(editor: Editor): boolean {
  if (editor.isDestroyed) {
    return true;
  }
  if (
    editor.isActive("code") ||
    editor.isActive("codeBlock") ||
    editor.isActive("link")
  ) {
    return true;
  }
  const { $from } = editor.state.selection;
  if ($from.parent.type.spec.code === true) {
    return true;
  }
  return $from
    .marks()
    .some((mark) => mark.type.spec.code === true || mark.type.name === "link");
}

export function createTiptapTriggerAdapter(options: {
  readonly editor: Editor;
  readonly isProgrammaticSync: () => boolean;
}): TextEditorAdapter {
  const { editor, isProgrammaticSync } = options;

  return {
    get element() {
      return editor.isDestroyed ? undefined : editor.view.dom;
    },
    textBefore(length) {
      if (editor.isDestroyed || isEditorSelectionInCodeOrLink(editor)) {
        return null;
      }
      const { selection } = editor.state;
      if (!selection.empty) {
        return null;
      }
      const { $from } = selection;
      const blockStart = $from.start();
      const blockText = $from.parent.textBetween(
        0,
        $from.parentOffset,
        "\uFFFC",
        "\uFFFC",
      );
      const sliceStart = Math.max(0, blockText.length - length);
      const sliced = blockText.slice(sliceStart);
      const needsBlockBoundary =
        sliceStart === 0 && blockStart > 1 && sliced.length < length;
      const text = needsBlockBoundary ? `\n${sliced}` : sliced;
      const caretOffset = Math.max(0, $from.pos - 1);
      return {
        text,
        offset: Math.max(0, caretOffset - text.length),
      };
    },
    selection() {
      if (editor.isDestroyed) {
        return null;
      }
      const focused =
        editor.isFocused ||
        (typeof document !== "undefined" &&
          document.activeElement === editor.view.dom);
      if (!focused) {
        return null;
      }
      return {
        start: Math.max(0, editor.state.selection.from - 1),
        end: Math.max(0, editor.state.selection.to - 1),
      };
    },
    rectAt(offset) {
      if (editor.isDestroyed) {
        return null;
      }
      const clamped = Math.max(
        0,
        Math.min(offset + 1, editor.state.doc.content.size),
      );
      try {
        const coords = editor.view.coordsAtPos(clamped);
        return {
          x: coords.left,
          y: coords.top,
          width: Math.max(1, coords.right - coords.left),
          height: Math.max(16, coords.bottom - coords.top),
        };
      } catch {
        const box = editor.view.dom.getBoundingClientRect();
        return {
          x: box.left,
          y: box.top,
          width: Math.max(1, box.width),
          height: Math.max(16, box.height),
        };
      }
    },
    replace(range, content) {
      if (editor.isDestroyed) {
        return;
      }
      editor.view.dispatch(closeHistory(editor.state.tr));
      const docSize = editor.state.doc.content.size;
      const from = Math.max(0, Math.min(range.start + 1, docSize));
      const to = Math.max(from, Math.min(range.end + 1, docSize));
      const textContent = typeof content === "string" ? content : content.label;
      const parsedLink = parseSerializedLinkPayload(textContent);
      const linkMarkType = editor.state.schema.marks.link;
      const tr = closeHistory(editor.state.tr);

      if (parsedLink !== null && linkMarkType !== undefined) {
        const linkNode = editor.state.schema.text(parsedLink.label, [
          linkMarkType.create({ href: parsedLink.href }),
        ]);
        const nodes = parsedLink.trailingSpace
          ? [linkNode, editor.state.schema.text(" ")]
          : [linkNode];
        tr.replaceWith(from, to, nodes);
        const caretPos =
          from + parsedLink.label.length + (parsedLink.trailingSpace ? 1 : 0);
        tr.setSelection(TextSelection.create(tr.doc, caretPos));
        tr.setStoredMarks([]);
      } else {
        tr.insertText(textContent, from, to);
        tr.setStoredMarks([]);
      }

      editor.view.focus();
      const canScrollIntoView =
        typeof Range !== "undefined" &&
        typeof Range.prototype.getClientRects === "function";
      editor.view.dispatch(canScrollIntoView ? tr.scrollIntoView() : tr);
    },
    subscribe(listener) {
      const handleTransaction = ({
        transaction,
      }: {
        readonly transaction: Transaction;
      }) => {
        if (editor.isDestroyed) {
          return;
        }
        if (transaction.docChanged) {
          let oldStart = Number.POSITIVE_INFINITY;
          let oldEnd = -1;
          let newStart = Number.POSITIVE_INFINITY;
          let newEnd = -1;
          for (const map of transaction.mapping.maps) {
            map.forEach((oStart, oEnd, nStart, nEnd) => {
              if (oStart < oldStart) oldStart = oStart;
              if (oEnd > oldEnd) oldEnd = oEnd;
              if (nStart < newStart) newStart = nStart;
              if (nEnd > newEnd) newEnd = nEnd;
            });
          }
          const inserted =
            newStart <= newEnd
              ? transaction.doc.textBetween(
                  newStart,
                  newEnd,
                  "\uFFFC",
                  "\uFFFC",
                )
              : "";
          const range =
            oldStart <= oldEnd
              ? {
                  start: Math.max(0, oldStart - 1),
                  end: Math.max(0, oldEnd - 1),
                }
              : {
                  start: Math.max(0, transaction.selection.from - 1),
                  end: Math.max(0, transaction.selection.to - 1),
                };
          const change: EditorChange = {
            type: "input",
            inserted,
            range,
            user: !isProgrammaticSync(),
          };
          listener(change);
        } else if (transaction.selectionSet) {
          listener({ type: "selection" });
        }
      };

      const dom = editor.isDestroyed ? null : editor.view.dom;
      const onCompositionStart = () => listener({ type: "compositionstart" });
      const onCompositionEnd = () => listener({ type: "compositionend" });

      editor.on("transaction", handleTransaction);
      dom?.addEventListener("compositionstart", onCompositionStart);
      dom?.addEventListener("compositionend", onCompositionEnd);

      return () => {
        editor.off("transaction", handleTransaction);
        dom?.removeEventListener("compositionstart", onCompositionStart);
        dom?.removeEventListener("compositionend", onCompositionEnd);
      };
    },
    composing() {
      return !editor.isDestroyed && editor.view.composing;
    },
  };
}

const SAFE_LINK_GUARD_KEY = new PluginKey("almetiaSafeLinkGuard");
const MAX_LENGTH_GUARD_KEY = new PluginKey("almetiaMaxLengthGuard");

export function createMaxLengthGuardExtension(options: {
  readonly maxLengthRef: { readonly current: number | undefined };
  readonly isProgrammaticSync: () => boolean;
  readonly serializeDoc: (doc: JSONContent) => string;
}) {
  return Extension.create({
    name: "almetiaMaxLengthGuard",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: MAX_LENGTH_GUARD_KEY,
          filterTransaction(tr, state) {
            if (!tr.docChanged || options.isProgrammaticSync()) {
              return true;
            }
            const limit = options.maxLengthRef.current;
            if (limit === undefined) {
              return true;
            }
            const nextLen = options.serializeDoc(tr.doc.toJSON()).length;
            if (nextLen <= limit) {
              return true;
            }
            const prevLen = options.serializeDoc(state.doc.toJSON()).length;
            return nextLen < prevLen;
          },
        }),
      ];
    },
  });
}

export function createRemoveUnsafeLinksTransaction(
  state: EditorState,
): Transaction | null {
  const linkMarkType = state.schema.marks.link;
  if (linkMarkType === undefined) {
    return null;
  }
  const unsafeRanges: { readonly from: number; readonly to: number }[] = [];
  state.doc.descendants((node, pos) => {
    if (!node.isText) {
      return;
    }
    for (const mark of node.marks) {
      if (mark.type !== linkMarkType) {
        continue;
      }
      const rawHref =
        typeof mark.attrs.href === "string" ? mark.attrs.href : "";
      if (!isAllowedMarkdownUrl(rawHref)) {
        unsafeRanges.push({
          from: pos,
          to: pos + node.nodeSize,
        });
      }
    }
  });
  if (unsafeRanges.length === 0) {
    return null;
  }
  const tr = state.tr;
  for (const range of unsafeRanges) {
    tr.removeMark(range.from, range.to, linkMarkType);
  }
  tr.setMeta("addToHistory", false);
  return tr;
}

export function sanitizeMarkdownJsonLinks(node: JSONContent): JSONContent {
  const marks = node.marks?.filter((mark) => {
    if (mark.type !== "link") {
      return true;
    }
    const rawHref = typeof mark.attrs?.href === "string" ? mark.attrs.href : "";
    return isAllowedMarkdownUrl(rawHref);
  });
  const content = node.content?.map(sanitizeMarkdownJsonLinks);
  return {
    ...node,
    ...(marks !== undefined ? { marks } : {}),
    ...(content !== undefined ? { content } : {}),
  };
}

export function createSafeLinkGuardExtension() {
  return Extension.create({
    name: "almetiaSafeLinkGuard",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: SAFE_LINK_GUARD_KEY,
          appendTransaction(_transactions, _oldState, newState) {
            return createRemoveUnsafeLinksTransaction(newState);
          },
        }),
      ];
    },
  });
}

const SUBMIT_SHORTCUT_KEY = new PluginKey("almetiaSubmitShortcut");

export function isSubmitShortcutEvent(event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly repeat: boolean;
  readonly isComposing: boolean;
}): boolean {
  if (event.repeat || event.isComposing || event.altKey) {
    return false;
  }
  return event.key === "Enter" && (event.metaKey || event.ctrlKey);
}

export function createSubmitShortcutExtension(onSubmitRef: {
  readonly current: (() => void) | undefined;
}) {
  return Extension.create({
    name: "almetiaSubmitShortcut",
    priority: 1000,
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: SUBMIT_SHORTCUT_KEY,
          props: {
            handleKeyDown(view, event) {
              const handler = onSubmitRef.current;
              if (handler === undefined || !view.editable || view.composing) {
                return false;
              }
              if (!isSubmitShortcutEvent(event)) {
                return false;
              }
              event.preventDefault();
              handler();
              return true;
            },
          },
        }),
      ];
    },
  });
}
