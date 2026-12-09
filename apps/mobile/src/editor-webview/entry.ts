import { Editor, Extension, type JSONContent } from "@tiptap/core";
import { TableKit } from "@tiptap/extension-table/kit";
import { Markdown } from "@tiptap/markdown";
import { EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";

export function resetEditorStateHistory(state: EditorState): EditorState {
  return EditorState.create({
    doc: state.doc,
    plugins: state.plugins,
  });
}

interface MobileGeistColorsPayload {
  readonly surface: string;
  readonly surfaceRaised: string;
  readonly border: string;
  readonly text: string;
  readonly textMuted: string;
  readonly textFaint: string;
  readonly accent: string;
}

interface BootstrapConfig {
  readonly initialMarkdown: string;
  readonly documentKey: string;
  readonly placeholder: string;
  readonly scheme: "light" | "dark";
  readonly colors: MobileGeistColorsPayload;
  readonly radii: { readonly small: number; readonly medium: number };
  readonly editable: boolean;
  readonly minHeight: number;
  readonly maxLength: number | null;
}

interface IncomingCommand {
  readonly type: "sync" | "theme" | "command" | "setEditable";
  readonly markdown?: string;
  readonly documentKey?: string;
  readonly scheme?: "light" | "dark";
  readonly colors?: MobileGeistColorsPayload;
  readonly radii?: { readonly small: number; readonly medium: number };
  readonly name?: string;
  readonly payload?: { readonly href?: string; readonly label?: string };
  readonly editable?: boolean;
}

declare global {
  interface Window {
    __ALMETIA_TIPTAP_CONFIG__?: BootstrapConfig;
    __ALMETIA_TIPTAP_RECEIVE__?: (cmd: IncomingCommand) => void;
    ReactNativeWebView?: { postMessage: (msg: string) => void };
  }
}

const ALMETIA_URI_RE =
  /^almetia:\/\/(document|highlight|note)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})(?:\?rel=(backlink|supports|contradicts))?$/;
const FRAGMENT_RE = /^#[A-Za-z0-9._-]+$/;

function isAllowedUri(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.startsWith("\\\\")
  ) {
    return false;
  }
  if (FRAGMENT_RE.test(trimmed) || ALMETIA_URI_RE.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.hostname.length > 0;
    }
    if (parsed.protocol === "mailto:") {
      return parsed.pathname.trim().length > 0;
    }
  } catch {
    return false;
  }
  return false;
}

function sanitizeJsonLinks(node: JSONContent): JSONContent {
  const marks = node.marks?.filter((mark) => {
    if (mark.type !== "link") return true;
    const rawHref = typeof mark.attrs?.href === "string" ? mark.attrs.href : "";
    return isAllowedUri(rawHref);
  });
  const content = node.content?.map(sanitizeJsonLinks);
  return {
    ...node,
    ...(marks !== undefined ? { marks } : {}),
    ...(content !== undefined ? { content } : {}),
  };
}

const SAFE_LINK_KEY = new PluginKey("almetiaMobileSafeLinkGuard");
const MAX_LEN_KEY = new PluginKey("almetiaMobileMaxLenGuard");

function createSafeLinkGuard() {
  return Extension.create({
    name: "almetiaMobileSafeLinkGuard",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: SAFE_LINK_KEY,
          appendTransaction(_transactions, _oldState, newState) {
            const linkMarkType = newState.schema.marks.link;
            if (linkMarkType === undefined) return null;
            const unsafe: { readonly from: number; readonly to: number }[] = [];
            newState.doc.descendants((node, pos) => {
              if (!node.isText) return;
              for (const mark of node.marks) {
                if (mark.type !== linkMarkType) continue;
                const href =
                  typeof mark.attrs.href === "string" ? mark.attrs.href : "";
                if (!isAllowedUri(href)) {
                  unsafe.push({ from: pos, to: pos + node.nodeSize });
                }
              }
            });
            if (unsafe.length === 0) return null;
            const tr = newState.tr;
            for (const range of unsafe) {
              tr.removeMark(range.from, range.to, linkMarkType);
            }
            tr.setMeta("addToHistory", false);
            return tr;
          },
        }),
      ];
    },
  });
}

function applyThemeVars(
  scheme: "light" | "dark",
  colors: MobileGeistColorsPayload,
  radii: { readonly small: number },
): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", scheme);
  root.style.setProperty("--bg", colors.surface);
  root.style.setProperty("--bg-raised", colors.surfaceRaised);
  root.style.setProperty("--border", colors.border);
  root.style.setProperty("--text", colors.text);
  root.style.setProperty("--text-muted", colors.textMuted);
  root.style.setProperty("--text-faint", colors.textFaint);
  root.style.setProperty("--accent", colors.accent);
  root.style.setProperty("--radius-sm", `${radii.small}px`);
}

function bootstrap(): void {
  const config = window.__ALMETIA_TIPTAP_CONFIG__;
  const rootEl = document.getElementById("editor-root");
  if (config === undefined || rootEl === null) {
    return;
  }

  let seq = 0;
  let isProgrammaticSync = false;
  let currentDocKey = config.documentKey;
  let lastMarkdown = config.initialMarkdown;
  let editorRef: Editor | null = null;

  const post = (payload: Record<string, unknown>): void => {
    window.ReactNativeWebView?.postMessage(JSON.stringify(payload));
  };

  const maxLengthGuard = Extension.create({
    name: "almetiaMobileMaxLenGuard",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: MAX_LEN_KEY,
          filterTransaction(tr, state) {
            if (
              !tr.docChanged ||
              isProgrammaticSync ||
              config.maxLength === null ||
              editorRef === null ||
              editorRef.markdown === undefined
            ) {
              return true;
            }
            const nextLen = editorRef.markdown.serialize(
              tr.doc.toJSON(),
            ).length;
            if (nextLen <= config.maxLength) return true;
            const prevLen = editorRef.markdown.serialize(
              state.doc.toJSON(),
            ).length;
            return nextLen < prevLen;
          },
        }),
      ];
    },
  });

  const emitHeight = (): void => {
    const height = Math.max(config.minHeight, document.body.scrollHeight + 4);
    post({ type: "height", height });
  };

  const syncPlaceholderClass = (editor: Editor): void => {
    const dom = editor.view.dom;
    if (editor.isEmpty) {
      dom.setAttribute("data-placeholder", config.placeholder);
      dom.classList.add("almetia-empty");
    } else {
      dom.removeAttribute("data-placeholder");
      dom.classList.remove("almetia-empty");
    }
  };

  const emitSelection = (editor: Editor): void => {
    const inCodeOrLink =
      editor.isActive("code") ||
      editor.isActive("codeBlock") ||
      editor.isActive("link");
    post({
      type: "selection",
      marks: {
        bold: editor.isActive("bold"),
        italic: editor.isActive("italic"),
        strike: editor.isActive("strike"),
        code: editor.isActive("code"),
        heading2: editor.isActive("heading", { level: 2 }),
        heading3: editor.isActive("heading", { level: 3 }),
        bulletList: editor.isActive("bulletList"),
        orderedList: editor.isActive("orderedList"),
        blockquote: editor.isActive("blockquote"),
        codeBlock: editor.isActive("codeBlock"),
        link: editor.isActive("link"),
        inCodeOrLink,
      },
    });
  };

  const editor = new Editor({
    element: rootEl,
    editable: config.editable,
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        link: {
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
          protocols: [
            { scheme: "almetia", optionalSlashes: false },
            "http",
            "https",
            "mailto",
          ],
          isAllowedUri: (url) => isAllowedUri(url),
          HTMLAttributes: { rel: "noopener noreferrer" },
        },
      }),
      TableKit,
      Markdown.configure({
        indentation: { style: "space", size: 2 },
        markedOptions: { gfm: true },
      }),
      createSafeLinkGuard(),
      maxLengthGuard,
    ],
    content: "",
    onUpdate({ editor: current }) {
      syncPlaceholderClass(current);
      emitSelection(current);
      emitHeight();
      if (isProgrammaticSync) return;
      const serialized = current.getMarkdown();
      if (serialized === lastMarkdown) return;
      lastMarkdown = serialized;
      seq += 1;
      post({ type: "change", markdown: serialized, seq });
    },
    onSelectionUpdate({ editor: current }) {
      emitSelection(current);
    },
  });
  editorRef = editor;

  const setMarkdownSafely = (
    markdown: string,
    options?: { readonly resetHistory?: boolean },
  ): void => {
    isProgrammaticSync = true;
    try {
      if (editor.markdown !== undefined) {
        const parsed = sanitizeJsonLinks(editor.markdown.parse(markdown));
        editor.commands.setContent(parsed, { emitUpdate: false });
      } else {
        editor.commands.setContent(markdown, {
          contentType: "markdown",
          emitUpdate: false,
        });
      }
      if (options?.resetHistory === true) {
        editor.view.updateState(resetEditorStateHistory(editor.state));
      }
      lastMarkdown = editor.getMarkdown();
      syncPlaceholderClass(editor);
      emitSelection(editor);
      emitHeight();
    } finally {
      isProgrammaticSync = false;
    }
  };

  setMarkdownSafely(config.initialMarkdown, { resetHistory: true });

  rootEl.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a");
    if (anchor === null) return;
    event.preventDefault();
    const href = anchor.getAttribute("href") ?? "";
    if (isAllowedUri(href)) {
      post({ type: "linkTap", href });
    }
  });

  window.__ALMETIA_TIPTAP_RECEIVE__ = (cmd: IncomingCommand) => {
    if (cmd.type === "theme" && cmd.scheme && cmd.colors && cmd.radii) {
      applyThemeVars(cmd.scheme, cmd.colors, cmd.radii);
      return;
    }
    if (cmd.type === "setEditable" && typeof cmd.editable === "boolean") {
      editor.setEditable(cmd.editable);
      return;
    }
    if (cmd.type === "sync" && typeof cmd.markdown === "string") {
      const nextKey = cmd.documentKey ?? currentDocKey;
      const docChanged = nextKey !== currentDocKey;
      if (docChanged || cmd.markdown !== lastMarkdown) {
        currentDocKey = nextKey;
        setMarkdownSafely(cmd.markdown, { resetHistory: docChanged });
      }
      return;
    }
    if (cmd.type === "command" && typeof cmd.name === "string") {
      const chain = editor.chain().focus();
      switch (cmd.name) {
        case "bold":
          chain.toggleBold().run();
          break;
        case "italic":
          chain.toggleItalic().run();
          break;
        case "strike":
          chain.toggleStrike().run();
          break;
        case "code":
          chain.toggleCode().run();
          break;
        case "heading2":
          chain.toggleHeading({ level: 2 }).run();
          break;
        case "heading3":
          chain.toggleHeading({ level: 3 }).run();
          break;
        case "bulletList":
          chain.toggleBulletList().run();
          break;
        case "orderedList":
          chain.toggleOrderedList().run();
          break;
        case "blockquote":
          chain.toggleBlockquote().run();
          break;
        case "codeBlock":
          chain.toggleCodeBlock().run();
          break;
        case "insertTable":
          chain.insertTable({ rows: 2, cols: 2, withHeaderRow: true }).run();
          break;
        case "setLink": {
          const href = cmd.payload?.href ?? "";
          if (isAllowedUri(href)) {
            chain.extendMarkRange("link").setLink({ href }).run();
          }
          break;
        }
        case "unsetLink":
          chain.extendMarkRange("link").unsetLink().run();
          break;
        case "insertCitation": {
          const href = cmd.payload?.href ?? "";
          const label = cmd.payload?.label?.trim() || "Source";
          if (isAllowedUri(href)) {
            chain
              .insertContent({
                type: "text",
                text: label,
                marks: [{ type: "link", attrs: { href } }],
              })
              .insertContent(" ")
              .run();
          }
          break;
        }
        case "undo":
          chain.undo().run();
          break;
        case "redo":
          chain.redo().run();
          break;
        case "focus":
          chain.run();
          break;
        default:
          break;
      }
    }
  };

  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => emitHeight());
    observer.observe(rootEl);
  }
  post({ type: "ready" });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
  } else {
    bootstrap();
  }
}
