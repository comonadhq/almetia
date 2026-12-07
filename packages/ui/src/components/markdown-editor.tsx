"use client";

import { TableKit } from "@tiptap/extension-table/kit";
import { Markdown, MarkdownManager } from "@tiptap/markdown";
import { EditorState } from "@tiptap/pm/state";
import {
  type Editor,
  EditorContent,
  useEditor,
  useEditorState,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  AtSign,
  Bold,
  Code,
  Code2,
  Eye,
  Heading2,
  Heading3,
  Italic,
  Link2,
  List,
  ListOrdered,
  Quote,
  Strikethrough,
  Table2,
  Unlink,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createCodeSafeTextFieldAdapter,
  createMaxLengthGuardExtension,
  createRemoveUnsafeLinksTransaction,
  createSafeLinkGuardExtension,
  createSubmitShortcutExtension,
  createTiptapTriggerAdapter,
  detectLossyMarkdown,
  formatLossyMarkdownNotice,
  formatLossySwitchWarning,
  isEditorSelectionInCodeOrLink,
  isRawCursorInCodeOrLink,
  isSubmitShortcutEvent,
  type LossyMarkdownReason,
  sanitizeMarkdownJsonLinks,
  serializeMarkdownLink,
} from "../lib/markdown-editor-helpers";
import { cn } from "../lib/utils";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "./alert-dialog";
import { Button } from "./button";
import { Field, FieldError, FieldLabel } from "./field";
import { Input, Textarea } from "./input";
import { isAllowedMarkdownUrl, transformMarkdownUrl } from "./markdown-content";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "./popover";
import { Badge } from "./surface";
import { Toggle, ToggleIcon } from "./toggle";
import { Toolbar, ToolbarButton, ToolbarSeparator } from "./toolbar";
import {
  createTriggerMenuController,
  type TextEditorAdapter,
  type TriggerDefinition,
  TriggerMenu,
  TriggerMenuContent,
  type TriggerMenuController,
  type TriggerMenuDataItem,
  TriggerMenuEmpty,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuStatus,
} from "./trigger-menu";

export { detectLossyMarkdown, type LossyMarkdownReason };

export interface MarkdownMentionItem {
  readonly value: string;
  readonly label: string;
  readonly subtitle?: string | undefined;
  readonly badge?: string | undefined;
  readonly keywords?: readonly string[] | undefined;
}

export interface MarkdownEditorMentionConfig {
  readonly items: readonly MarkdownMentionItem[];
  readonly loading?: boolean | undefined;
  readonly emptyMessage?: string | undefined;
  readonly formatInsert: (item: MarkdownMentionItem) => {
    readonly label: string;
    readonly href: string;
  };
  readonly onOpenChange?: (open: boolean) => void;
}

export type MarkdownEditorMode = "wysiwyg" | "raw";

export interface MarkdownEditorProps {
  readonly value: string;
  readonly onChange: (nextMarkdown: string) => void;
  readonly documentKey?: string | undefined;
  readonly id?: string | undefined;
  readonly "aria-label"?: string | undefined;
  readonly "aria-labelledby"?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly maxLength?: number | undefined;
  readonly toolbar?: "full" | "compact" | undefined;
  readonly defaultMode?: MarkdownEditorMode | undefined;
  readonly mentions?: MarkdownEditorMentionConfig | undefined;
  readonly onSubmitShortcut?: () => void;
  readonly className?: string | undefined;
  readonly editorClassName?: string | undefined;
  readonly minHeightClassName?: string | undefined;
  readonly toolbarExtra?: ReactNode;
}

function buildMarkdownBaseExtensions() {
  return [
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
        isAllowedUri: (url) => isAllowedMarkdownUrl(url),
        HTMLAttributes: {
          rel: "noopener noreferrer",
        },
      },
    }),
    TableKit,
    Markdown.configure({
      indentation: { style: "space", size: 2 },
      markedOptions: { gfm: true },
    }),
  ];
}

let sharedMarkdownManager: MarkdownManager | null = null;

function getSharedMarkdownManager(): MarkdownManager {
  sharedMarkdownManager ??= new MarkdownManager({
    extensions: buildMarkdownBaseExtensions(),
    markedOptions: { gfm: true },
  });
  return sharedMarkdownManager;
}

/** Parses and serializes Markdown through the Tiptap v3 Markdown schema while stripping unsafe link URIs. */
export function roundTripWysiwyg(markdown: string): string {
  const manager = getSharedMarkdownManager();
  const parsed = sanitizeMarkdownJsonLinks(manager.parse(markdown));
  return manager.serialize(parsed);
}

function isTriggerMenuDataItem(
  item: unknown,
): item is TriggerMenuDataItem<string> {
  return (
    typeof item === "object" &&
    item !== null &&
    "value" in item &&
    typeof item.value === "string" &&
    "label" in item &&
    typeof item.label === "string"
  );
}

function MarkdownLinkPopover({
  editor,
  disabled,
  isActive,
}: {
  readonly editor: Editor | null;
  readonly disabled: boolean;
  readonly isActive: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const effectiveOpen = !disabled && editor !== null && open;

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && (disabled || editor === null || !editor.isEditable)) {
      return;
    }
    setOpen(nextOpen);
    setError(null);
    if (nextOpen && editor !== null) {
      const attrs = editor.getAttributes("link");
      setUrlInput(typeof attrs.href === "string" ? attrs.href : "");
    }
  };

  const applyLink = () => {
    if (
      disabled ||
      editor === null ||
      editor.isDestroyed ||
      !editor.isEditable
    ) {
      setOpen(false);
      return;
    }
    const trimmed = urlInput.trim();
    if (trimmed.length === 0) {
      editor.chain().focus().unsetLink().run();
      setOpen(false);
      return;
    }
    const safeUrl = transformMarkdownUrl(trimmed);
    if (safeUrl.length === 0) {
      setError("Use an https://, http://, mailto:, or almetia:// link.");
      return;
    }
    editor
      .chain()
      .focus()
      .extendMarkRange("link")
      .setLink({ href: safeUrl })
      .run();
    setError(null);
    setOpen(false);
  };

  return (
    <Popover open={effectiveOpen} onOpenChange={handleOpenChange}>
      <ToolbarButton
        render={<PopoverTrigger />}
        aria-label="Insert or edit link"
        disabled={disabled || editor === null}
        data-active={isActive ? "" : undefined}
        className="px-2 data-active:bg-background data-active:shadow-small dark:data-active:bg-gray-alpha-200"
      >
        <Link2 className="size-3.5" aria-hidden="true" />
      </ToolbarButton>
      <PopoverContent className="w-72 space-y-2.5 p-3">
        <PopoverTitle className="text-xs font-medium text-foreground">
          Link URL
        </PopoverTitle>
        <Field invalid={error !== null}>
          <FieldLabel className="sr-only">Link destination URL</FieldLabel>
          <Input
            aria-label="Link destination URL"
            placeholder="https://... or almetia://..."
            disabled={disabled}
            value={urlInput}
            onChange={(event) => {
              setUrlInput(event.target.value);
              if (error !== null) {
                setError(null);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                applyLink();
              }
            }}
          />
          {error !== null ? <FieldError>{error}</FieldError> : null}
        </Field>
        <div className="flex items-center justify-end gap-1.5">
          {isActive && editor !== null ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => {
                if (disabled || editor.isDestroyed || !editor.isEditable) {
                  setOpen(false);
                  return;
                }
                editor.chain().focus().unsetLink().run();
                setOpen(false);
              }}
            >
              <Unlink className="size-3.5" aria-hidden="true" />
              Remove
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={disabled}
            onClick={applyLink}
          >
            Apply
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface ToolbarActiveState {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strike: boolean;
  readonly code: boolean;
  readonly heading2: boolean;
  readonly heading3: boolean;
  readonly bulletList: boolean;
  readonly orderedList: boolean;
  readonly blockquote: boolean;
  readonly codeBlock: boolean;
  readonly link: boolean;
}

const EMPTY_ACTIVE_STATE: ToolbarActiveState = {
  bold: false,
  italic: false,
  strike: false,
  code: false,
  heading2: false,
  heading3: false,
  bulletList: false,
  orderedList: false,
  blockquote: false,
  codeBlock: false,
  link: false,
};

function MarkdownEditorToolbar({
  editor,
  toolbarVariant,
  mode,
  disabled,
  hasMentions,
  onModeToggle,
  onOpenMentions,
  toolbarExtra,
}: {
  readonly editor: Editor | null;
  readonly toolbarVariant: "full" | "compact";
  readonly mode: MarkdownEditorMode;
  readonly disabled: boolean;
  readonly hasMentions: boolean;
  readonly onModeToggle: () => void;
  readonly onOpenMentions: () => void;
  readonly toolbarExtra?: ReactNode;
}) {
  const active =
    useEditorState({
      editor,
      selector: ({ editor: current }): ToolbarActiveState => {
        if (current === null || current.isDestroyed) {
          return EMPTY_ACTIVE_STATE;
        }
        return {
          bold: current.isActive("bold"),
          italic: current.isActive("italic"),
          strike: current.isActive("strike"),
          code: current.isActive("code"),
          heading2: current.isActive("heading", { level: 2 }),
          heading3: current.isActive("heading", { level: 3 }),
          bulletList: current.isActive("bulletList"),
          orderedList: current.isActive("orderedList"),
          blockquote: current.isActive("blockquote"),
          codeBlock: current.isActive("codeBlock"),
          link: current.isActive("link"),
        };
      },
    }) ?? EMPTY_ACTIVE_STATE;

  const formattingDisabled = disabled || mode === "raw" || editor === null;
  const buttonClass = toolbarVariant === "compact" ? "h-7 px-1.5" : "h-7 px-2";

  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between border-b border-border bg-gray-alpha-100/60",
        toolbarVariant === "compact"
          ? "gap-1 px-1.5 py-1"
          : "gap-2 px-2 py-1.5",
      )}
    >
      <Toolbar aria-label="Markdown formatting" className="bg-transparent p-0">
        <Toggle
          aria-label="Bold"
          pressed={active.bold}
          disabled={formattingDisabled}
          className={buttonClass}
          onPressedChange={() => editor?.chain().focus().toggleBold().run()}
        >
          <ToggleIcon>
            <Bold className="size-3.5" />
          </ToggleIcon>
        </Toggle>
        <Toggle
          aria-label="Italic"
          pressed={active.italic}
          disabled={formattingDisabled}
          className={buttonClass}
          onPressedChange={() => editor?.chain().focus().toggleItalic().run()}
        >
          <ToggleIcon>
            <Italic className="size-3.5" />
          </ToggleIcon>
        </Toggle>
        {toolbarVariant === "full" ? (
          <Toggle
            aria-label="Strikethrough"
            pressed={active.strike}
            disabled={formattingDisabled}
            className={buttonClass}
            onPressedChange={() => editor?.chain().focus().toggleStrike().run()}
          >
            <ToggleIcon>
              <Strikethrough className="size-3.5" />
            </ToggleIcon>
          </Toggle>
        ) : null}
        <Toggle
          aria-label="Inline code"
          pressed={active.code}
          disabled={formattingDisabled}
          className={buttonClass}
          onPressedChange={() => editor?.chain().focus().toggleCode().run()}
        >
          <ToggleIcon>
            <Code className="size-3.5" />
          </ToggleIcon>
        </Toggle>

        <ToolbarSeparator />

        {toolbarVariant === "full" ? (
          <>
            <Toggle
              aria-label="Heading 2"
              pressed={active.heading2}
              disabled={formattingDisabled}
              className={buttonClass}
              onPressedChange={() =>
                editor?.chain().focus().toggleHeading({ level: 2 }).run()
              }
            >
              <ToggleIcon>
                <Heading2 className="size-3.5" />
              </ToggleIcon>
            </Toggle>
            <Toggle
              aria-label="Heading 3"
              pressed={active.heading3}
              disabled={formattingDisabled}
              className={buttonClass}
              onPressedChange={() =>
                editor?.chain().focus().toggleHeading({ level: 3 }).run()
              }
            >
              <ToggleIcon>
                <Heading3 className="size-3.5" />
              </ToggleIcon>
            </Toggle>
          </>
        ) : null}

        <Toggle
          aria-label="Bullet list"
          pressed={active.bulletList}
          disabled={formattingDisabled}
          className={buttonClass}
          onPressedChange={() =>
            editor?.chain().focus().toggleBulletList().run()
          }
        >
          <ToggleIcon>
            <List className="size-3.5" />
          </ToggleIcon>
        </Toggle>

        {toolbarVariant === "full" ? (
          <>
            <Toggle
              aria-label="Ordered list"
              pressed={active.orderedList}
              disabled={formattingDisabled}
              className={buttonClass}
              onPressedChange={() =>
                editor?.chain().focus().toggleOrderedList().run()
              }
            >
              <ToggleIcon>
                <ListOrdered className="size-3.5" />
              </ToggleIcon>
            </Toggle>
            <Toggle
              aria-label="Blockquote"
              pressed={active.blockquote}
              disabled={formattingDisabled}
              className={buttonClass}
              onPressedChange={() =>
                editor?.chain().focus().toggleBlockquote().run()
              }
            >
              <ToggleIcon>
                <Quote className="size-3.5" />
              </ToggleIcon>
            </Toggle>
            <Toggle
              aria-label="Code block"
              pressed={active.codeBlock}
              disabled={formattingDisabled}
              className={buttonClass}
              onPressedChange={() =>
                editor?.chain().focus().toggleCodeBlock().run()
              }
            >
              <ToggleIcon>
                <Code2 className="size-3.5" />
              </ToggleIcon>
            </Toggle>
            <ToolbarButton
              aria-label="Insert table"
              disabled={formattingDisabled}
              className={buttonClass}
              onClick={() =>
                editor
                  ?.chain()
                  .focus()
                  .insertTable({ rows: 2, cols: 2, withHeaderRow: true })
                  .run()
              }
            >
              <Table2 className="size-3.5" aria-hidden="true" />
            </ToolbarButton>
          </>
        ) : null}

        <ToolbarSeparator />

        <MarkdownLinkPopover
          editor={editor}
          disabled={formattingDisabled}
          isActive={active.link}
        />

        {hasMentions ? (
          <ToolbarButton
            aria-label="Insert @ citation"
            disabled={disabled}
            className={buttonClass}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onOpenMentions}
          >
            <AtSign className="size-3.5" aria-hidden="true" />
          </ToolbarButton>
        ) : null}
      </Toolbar>

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {toolbarExtra}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 px-1.5 text-xs text-muted-foreground hover:text-foreground"
          disabled={disabled}
          aria-label={mode === "raw" ? "Rich editor" : "Raw Markdown"}
          onClick={onModeToggle}
        >
          {mode === "raw" ? (
            <>
              <Eye className="size-3.5" aria-hidden="true" />
              Rich
            </>
          ) : (
            <>
              <Code2 className="size-3.5" aria-hidden="true" />
              Raw
            </>
          )}
        </Button>
      </div>
    </div>
  );
}

function MarkdownMentionPopover({
  mentions,
  adapter,
  controller,
  children,
}: {
  readonly mentions: MarkdownEditorMentionConfig;
  readonly adapter: TextEditorAdapter | undefined;
  readonly controller: TriggerMenuController;
  readonly children: ReactNode;
}) {
  const itemByValue = useMemo(() => {
    const map = new Map<string, MarkdownMentionItem>();
    for (const item of mentions.items) {
      map.set(item.value, item);
    }
    return map;
  }, [mentions.items]);

  const triggers = useMemo<TriggerDefinition<string>[]>(
    () => [
      {
        char: "@",
        spaces: 2,
        maxLength: 60,
        items: mentions.items.map((item) => ({
          value: item.value,
          label: item.label,
          keywords: item.keywords ? [...item.keywords] : undefined,
        })),
        insert: (item) => {
          const matched = itemByValue.get(item.value);
          if (matched === undefined) {
            return `@${item.label} `;
          }
          const formatted = mentions.formatInsert(matched);
          return `${serializeMarkdownLink(formatted.label, formatted.href)} `;
        },
      },
    ],
    [itemByValue, mentions],
  );

  return (
    <TriggerMenu
      controller={controller}
      editor={adapter}
      triggers={triggers}
      status={mentions.loading === true ? "loading" : "idle"}
      onOpenChange={(open) => {
        mentions.onOpenChange?.(open);
      }}
    >
      {children}
      <div className="sr-only">
        <TriggerMenuStatus />
      </div>
      <TriggerMenuContent>
        <TriggerMenuEmpty className="hidden data-empty:block data-loading:block">
          {(state) =>
            state.loading
              ? "Loading targets…"
              : state.empty
                ? (mentions.emptyMessage ?? "No matching targets.")
                : null
          }
        </TriggerMenuEmpty>
        <TriggerMenuList>
          {(state) =>
            state.items.filter(isTriggerMenuDataItem).map((item) => {
              const target = itemByValue.get(item.value);
              return (
                <TriggerMenuItem
                  key={item.value}
                  value={item.value}
                  label={item.label}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
                    <span className="truncate font-medium text-foreground">
                      {item.label}
                    </span>
                    {target?.subtitle !== undefined &&
                    target.subtitle.length > 0 ? (
                      <span className="truncate text-xs text-muted-foreground">
                        {target.subtitle}
                      </span>
                    ) : null}
                  </span>
                  {target?.badge !== undefined && target.badge.length > 0 ? (
                    <Badge variant="default">{target.badge}</Badge>
                  ) : null}
                </TriggerMenuItem>
              );
            })
          }
        </TriggerMenuList>
      </TriggerMenuContent>
    </TriggerMenu>
  );
}

const WYSIWYG_PROSE_CLASSES = cn(
  "w-full min-w-0 px-3 py-2.5 text-sm text-foreground outline-none",
  "[&_.ProseMirror]:outline-none [&_.ProseMirror]:min-h-[inherit]",
  "[&_.ProseMirror_p]:my-2 [&_.ProseMirror_p:first-child]:mt-0 [&_.ProseMirror_p:last-child]:mb-0 [&_.ProseMirror_p]:leading-relaxed",
  "[&_.ProseMirror_h1]:mt-4 [&_.ProseMirror_h1]:mb-2 [&_.ProseMirror_h1]:text-lg [&_.ProseMirror_h1]:font-semibold [&_.ProseMirror_h1:first-child]:mt-0",
  "[&_.ProseMirror_h2]:mt-3.5 [&_.ProseMirror_h2]:mb-1.5 [&_.ProseMirror_h2]:text-base [&_.ProseMirror_h2]:font-semibold [&_.ProseMirror_h2:first-child]:mt-0",
  "[&_.ProseMirror_h3]:mt-3 [&_.ProseMirror_h3]:mb-1 [&_.ProseMirror_h3]:text-sm [&_.ProseMirror_h3]:font-semibold [&_.ProseMirror_h3:first-child]:mt-0",
  "[&_.ProseMirror_h4]:mt-2.5 [&_.ProseMirror_h4]:mb-1 [&_.ProseMirror_h4]:text-sm [&_.ProseMirror_h4]:font-medium [&_.ProseMirror_h4:first-child]:mt-0",
  "[&_.ProseMirror_h5]:mt-2 [&_.ProseMirror_h5]:mb-1 [&_.ProseMirror_h5]:text-xs [&_.ProseMirror_h5]:font-semibold [&_.ProseMirror_h5:first-child]:mt-0",
  "[&_.ProseMirror_h6]:mt-2 [&_.ProseMirror_h6]:mb-1 [&_.ProseMirror_h6]:text-xs [&_.ProseMirror_h6]:font-medium [&_.ProseMirror_h6]:text-muted-foreground [&_.ProseMirror_h6:first-child]:mt-0",
  "[&_.ProseMirror_ul]:my-2 [&_.ProseMirror_ul]:list-disc [&_.ProseMirror_ul]:pl-5",
  "[&_.ProseMirror_ol]:my-2 [&_.ProseMirror_ol]:list-decimal [&_.ProseMirror_ol]:pl-5",
  "[&_.ProseMirror_blockquote]:my-2 [&_.ProseMirror_blockquote]:border-l-2 [&_.ProseMirror_blockquote]:border-border [&_.ProseMirror_blockquote]:pl-3 [&_.ProseMirror_blockquote]:text-muted-foreground",
  "[&_.ProseMirror_code]:rounded-xs [&_.ProseMirror_code]:bg-gray-alpha-100 [&_.ProseMirror_code]:px-1 [&_.ProseMirror_code]:py-0.5 [&_.ProseMirror_code]:font-mono [&_.ProseMirror_code]:text-[0.875em]",
  "[&_.ProseMirror_pre]:my-2 [&_.ProseMirror_pre]:overflow-x-auto [&_.ProseMirror_pre]:rounded-material-base [&_.ProseMirror_pre]:bg-gray-alpha-100 [&_.ProseMirror_pre]:p-3 [&_.ProseMirror_pre]:font-mono [&_.ProseMirror_pre]:text-xs",
  "[&_.ProseMirror_pre_code]:bg-transparent [&_.ProseMirror_pre_code]:p-0",
  "[&_.ProseMirror_a]:font-medium [&_.ProseMirror_a]:text-foreground [&_.ProseMirror_a]:underline [&_.ProseMirror_a]:decoration-border [&_.ProseMirror_a]:underline-offset-4",
  "[&_.ProseMirror_table]:my-2.5 [&_.ProseMirror_table]:w-full [&_.ProseMirror_table]:border-collapse [&_.ProseMirror_table]:text-xs",
  "[&_.ProseMirror_th]:border [&_.ProseMirror_th]:border-border [&_.ProseMirror_th]:bg-gray-alpha-100 [&_.ProseMirror_th]:px-2.5 [&_.ProseMirror_th]:py-1.5 [&_.ProseMirror_th]:text-left [&_.ProseMirror_th]:font-medium",
  "[&_.ProseMirror_td]:border [&_.ProseMirror_td]:border-border [&_.ProseMirror_td]:px-2.5 [&_.ProseMirror_td]:py-1.5",
);

function parseSanitizedProseMirrorDoc(editor: Editor, markdown: string) {
  const manager = editor.markdown ?? getSharedMarkdownManager();
  const parsed = sanitizeMarkdownJsonLinks(manager.parse(markdown));
  return editor.schema.nodeFromJSON(parsed);
}

function syncEditorMarkdownContent(
  editor: Editor,
  markdown: string,
  options: {
    readonly resetHistory: boolean;
    readonly isProgrammaticSyncRef: { current: boolean };
    readonly prosemirrorValueRef: { current: string | null };
    readonly lastEmittedRef: { current: string };
    readonly historyNeedsResetRef: { current: boolean };
  },
): void {
  options.isProgrammaticSyncRef.current = true;
  try {
    const nextDoc = parseSanitizedProseMirrorDoc(editor, markdown);
    if (options.resetHistory || options.historyNeedsResetRef.current) {
      const freshState = EditorState.create({
        doc: nextDoc,
        schema: editor.state.schema,
        plugins: editor.state.plugins,
      });
      editor.view.updateState(freshState);
      options.historyNeedsResetRef.current = false;
    } else {
      const tr = editor.state.tr.replaceWith(
        0,
        editor.state.doc.content.size,
        nextDoc.content,
      );
      tr.setMeta("addToHistory", false);
      tr.setMeta("preventUpdate", true);
      editor.view.dispatch(tr);
    }
    const sanitizeTr = createRemoveUnsafeLinksTransaction(editor.state);
    if (sanitizeTr !== null) {
      editor.view.dispatch(sanitizeTr);
    }
    options.prosemirrorValueRef.current = markdown;
    options.lastEmittedRef.current = markdown;
  } finally {
    options.isProgrammaticSyncRef.current = false;
  }
}

function useMarkdownTiptapEditor(params: {
  readonly value: string;
  readonly documentKey: string;
  readonly effectiveMode: MarkdownEditorMode;
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly id?: string | undefined;
  readonly ariaLabel?: string | undefined;
  readonly ariaLabelledBy?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly maxLength?: number | undefined;
  readonly onChange: (nextMarkdown: string) => void;
  readonly onSubmitShortcut?: (() => void) | undefined;
}) {
  const onChangeRef = useRef(params.onChange);
  const onSubmitRef = useRef(params.onSubmitShortcut);
  const maxLengthRef = useRef(params.maxLength);
  const isProgrammaticSyncRef = useRef(true);
  const lastEmittedRef = useRef(params.value);
  const initialModeRef = useRef(params.effectiveMode);
  const prosemirrorValueRef = useRef<string | null>(
    params.effectiveMode === "wysiwyg" ? params.value : null,
  );
  const hydratedDocumentKeyRef = useRef(params.documentKey);
  const historyNeedsResetRef = useRef(false);
  const lastPropValueRef = useRef(params.value);
  const emissionSeqRef = useRef(0);
  const pendingEmittedValuesRef = useRef<string[]>([]);

  useEffect(() => {
    onChangeRef.current = params.onChange;
    onSubmitRef.current = params.onSubmitShortcut;
    maxLengthRef.current = params.maxLength;
  }, [params.maxLength, params.onChange, params.onSubmitShortcut]);

  useEffect(() => {
    lastPropValueRef.current = params.value;
  }, [params.value]);

  const isProgrammaticSync = useCallback(
    () => isProgrammaticSyncRef.current,
    [],
  );

  const extensions = useMemo(
    () => [
      ...buildMarkdownBaseExtensions(),
      createSafeLinkGuardExtension(),
      createMaxLengthGuardExtension({
        maxLengthRef,
        isProgrammaticSync,
        serializeDoc: (doc) => getSharedMarkdownManager().serialize(doc),
      }),
      createSubmitShortcutExtension(onSubmitRef),
    ],
    [isProgrammaticSync],
  );

  const editor = useEditor({
    immediatelyRender: false,
    editable: !params.disabled && !params.readOnly,
    extensions,
    content: params.effectiveMode === "wysiwyg" ? params.value : "",
    contentType: "markdown",
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        ...(params.disabled ? { "aria-disabled": "true" } : {}),
        ...(params.readOnly ? { "aria-readonly": "true" } : {}),
        ...(params.id !== undefined ? { id: params.id } : {}),
        ...(params.ariaLabel !== undefined
          ? { "aria-label": params.ariaLabel }
          : {}),
        ...(params.ariaLabelledBy !== undefined
          ? { "aria-labelledby": params.ariaLabelledBy }
          : {}),
        ...(params.placeholder !== undefined
          ? { "data-placeholder": params.placeholder }
          : {}),
      },
    },
    onCreate: ({ editor: created }) => {
      isProgrammaticSyncRef.current = true;
      try {
        const sanitizeTr = createRemoveUnsafeLinksTransaction(created.state);
        if (sanitizeTr !== null) {
          created.view.dispatch(sanitizeTr);
        }
        prosemirrorValueRef.current =
          initialModeRef.current === "wysiwyg" ? params.value : null;
        lastEmittedRef.current = params.value;
        hydratedDocumentKeyRef.current = params.documentKey;
        historyNeedsResetRef.current = false;
        pendingEmittedValuesRef.current = [];
      } finally {
        isProgrammaticSyncRef.current = false;
      }
    },
    onUpdate: ({ editor: current }) => {
      if (isProgrammaticSyncRef.current) {
        return;
      }
      const serialized = current.getMarkdown();
      if (serialized === lastEmittedRef.current) {
        return;
      }
      lastEmittedRef.current = serialized;
      prosemirrorValueRef.current = serialized;
      emissionSeqRef.current += 1;
      const capturedSeq = emissionSeqRef.current;
      pendingEmittedValuesRef.current.push(serialized);
      if (serialized === lastPropValueRef.current) {
        queueMicrotask(() => {
          if (
            emissionSeqRef.current === capturedSeq &&
            prosemirrorValueRef.current === lastPropValueRef.current
          ) {
            pendingEmittedValuesRef.current = [];
          }
        });
      }
      onChangeRef.current(serialized);
    },
  });

  useEffect(() => {
    if (editor === null || editor.isDestroyed) {
      return;
    }
    const nextEditable = !params.disabled && !params.readOnly;
    if (editor.isEditable !== nextEditable) {
      editor.setEditable(nextEditable, false);
    }
    if (params.disabled) {
      editor.view.dom.setAttribute("aria-disabled", "true");
    } else {
      editor.view.dom.removeAttribute("aria-disabled");
    }
    if (params.readOnly) {
      editor.view.dom.setAttribute("aria-readonly", "true");
    } else {
      editor.view.dom.removeAttribute("aria-readonly");
    }
  }, [editor, params.disabled, params.readOnly]);

  useEffect(() => {
    if (editor === null || editor.isDestroyed) {
      return;
    }
    const documentChanged =
      params.documentKey !== hydratedDocumentKeyRef.current;
    if (params.effectiveMode !== "wysiwyg") {
      if (documentChanged) {
        hydratedDocumentKeyRef.current = params.documentKey;
        historyNeedsResetRef.current = true;
        prosemirrorValueRef.current = null;
        lastEmittedRef.current = params.value;
        pendingEmittedValuesRef.current = [];
      } else if (params.value !== prosemirrorValueRef.current) {
        prosemirrorValueRef.current = null;
        lastEmittedRef.current = params.value;
        pendingEmittedValuesRef.current = [];
      }
      return;
    }
    if (documentChanged) {
      hydratedDocumentKeyRef.current = params.documentKey;
      pendingEmittedValuesRef.current = [];
      syncEditorMarkdownContent(editor, params.value, {
        resetHistory: true,
        isProgrammaticSyncRef,
        prosemirrorValueRef,
        lastEmittedRef,
        historyNeedsResetRef,
      });
      return;
    }
    if (prosemirrorValueRef.current === null) {
      pendingEmittedValuesRef.current = [];
      syncEditorMarkdownContent(editor, params.value, {
        resetHistory: historyNeedsResetRef.current,
        isProgrammaticSyncRef,
        prosemirrorValueRef,
        lastEmittedRef,
        historyNeedsResetRef,
      });
      return;
    }
    if (params.value === prosemirrorValueRef.current) {
      pendingEmittedValuesRef.current = [];
      return;
    }
    const echoIndex = pendingEmittedValuesRef.current.indexOf(params.value);
    if (echoIndex !== -1) {
      pendingEmittedValuesRef.current = pendingEmittedValuesRef.current.slice(
        echoIndex + 1,
      );
      return;
    }
    pendingEmittedValuesRef.current = [];
    syncEditorMarkdownContent(editor, params.value, {
      resetHistory: false,
      isProgrammaticSyncRef,
      prosemirrorValueRef,
      lastEmittedRef,
      historyNeedsResetRef,
    });
  }, [editor, params.documentKey, params.effectiveMode, params.value]);

  const wysiwygAdapter = useMemo<TextEditorAdapter | undefined>(() => {
    if (editor === null || editor.isDestroyed) {
      return undefined;
    }
    return createTiptapTriggerAdapter({
      editor,
      isProgrammaticSync,
    });
  }, [editor, isProgrammaticSync]);

  const recordRawValue = useCallback((next: string) => {
    lastEmittedRef.current = next;
    prosemirrorValueRef.current = null;
    pendingEmittedValuesRef.current = [];
  }, []);

  const syncIntoWysiwyg = useCallback(
    (markdown: string) => {
      if (editor === null || editor.isDestroyed) {
        return;
      }
      pendingEmittedValuesRef.current = [];
      syncEditorMarkdownContent(editor, markdown, {
        resetHistory: historyNeedsResetRef.current,
        isProgrammaticSyncRef,
        prosemirrorValueRef,
        lastEmittedRef,
        historyNeedsResetRef,
      });
    },
    [editor],
  );

  return { editor, wysiwygAdapter, recordRawValue, syncIntoWysiwyg };
}

function MarkdownEditorBody({
  mode,
  editor,
  value,
  lossyReason,
  id,
  ariaLabel,
  ariaLabelledBy,
  placeholder,
  disabled,
  readOnly,
  maxLength,
  minHeightClassName,
  editorClassName,
  bindRawField,
  onRawChange,
  onRawKeyDown,
}: {
  readonly mode: MarkdownEditorMode;
  readonly editor: Editor | null;
  readonly value: string;
  readonly lossyReason: LossyMarkdownReason | null;
  readonly id?: string | undefined;
  readonly ariaLabel?: string | undefined;
  readonly ariaLabelledBy?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly maxLength?: number | undefined;
  readonly minHeightClassName: string;
  readonly editorClassName?: string | undefined;
  readonly bindRawField: (node: HTMLTextAreaElement | null) => void;
  readonly onRawChange: (next: string) => void;
  readonly onRawKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  if (mode === "raw") {
    return (
      <Textarea
        ref={bindRawField}
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        readOnly={readOnly}
        maxLength={maxLength}
        onKeyDown={onRawKeyDown}
        onChange={(event) => {
          const rawValue = event.target.value;
          const next =
            lossyReason === "crlf"
              ? rawValue.replace(/\r?\n/g, "\r\n")
              : rawValue;
          onRawChange(next);
        }}
        className={cn(
          "rounded-none border-0 bg-transparent font-mono text-xs shadow-none hover:bg-transparent focus-visible:bg-transparent focus-visible:ring-0",
          minHeightClassName,
          editorClassName,
        )}
      />
    );
  }

  return (
    <div
      data-slot="markdown-editor-surface"
      data-empty={value.trim().length === 0 ? "" : undefined}
      className={cn(
        "relative bg-background",
        WYSIWYG_PROSE_CLASSES,
        minHeightClassName,
        editorClassName,
      )}
    >
      {placeholder !== undefined && value.length === 0 ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-2.5 left-3 text-sm text-muted-foreground"
        >
          {placeholder}
        </span>
      ) : null}
      <EditorContent editor={editor} />
    </div>
  );
}

/** Geist WYSIWYG Markdown editor backed by Tiptap v3 with raw Markdown fallback, URL safety, and @ TriggerMenu mentions. */
export function MarkdownEditor({
  value,
  onChange,
  documentKey = "default",
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  placeholder,
  disabled = false,
  readOnly = false,
  maxLength,
  toolbar = "full",
  defaultMode,
  mentions,
  onSubmitShortcut,
  className,
  editorClassName,
  minHeightClassName = "min-h-40",
  toolbarExtra,
}: MarkdownEditorProps) {
  const lossyReason = useMemo(() => detectLossyMarkdown(value), [value]);
  const [modeLatch, setModeLatch] = useState<{
    readonly key: string;
    readonly mode: MarkdownEditorMode;
  } | null>(null);
  const [lossyConfirmOpen, setLossyConfirmOpen] = useState(false);
  const [mentionController] = useState(createTriggerMenuController);
  const [rawAdapter, setRawAdapter] = useState<TextEditorAdapter | undefined>(
    undefined,
  );
  const rawTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const effectiveMode: MarkdownEditorMode =
    modeLatch !== null && modeLatch.key === documentKey
      ? modeLatch.mode
      : (defaultMode ?? (lossyReason !== null ? "raw" : "wysiwyg"));

  const latchMode = useCallback(
    (mode: MarkdownEditorMode) => {
      setModeLatch((prev) =>
        prev !== null && prev.key === documentKey && prev.mode === mode
          ? prev
          : { key: documentKey, mode },
      );
    },
    [documentKey],
  );

  const handleWysiwygChange = useCallback(
    (next: string) => {
      latchMode("wysiwyg");
      onChange(next);
    },
    [latchMode, onChange],
  );

  const { editor, wysiwygAdapter, recordRawValue, syncIntoWysiwyg } =
    useMarkdownTiptapEditor({
      value,
      documentKey,
      effectiveMode,
      disabled,
      readOnly,
      id,
      ariaLabel,
      ariaLabelledBy,
      placeholder,
      maxLength,
      onChange: handleWysiwygChange,
      onSubmitShortcut,
    });

  const bindRawField = useCallback((node: HTMLTextAreaElement | null) => {
    rawTextareaRef.current = node;
    setRawAdapter((prev) => {
      if (node === null) {
        return undefined;
      }
      return prev?.element === node
        ? prev
        : createCodeSafeTextFieldAdapter(node);
    });
  }, []);

  const confirmSwitchToWysiwyg = () => {
    setLossyConfirmOpen(false);
    syncIntoWysiwyg(value);
    latchMode("wysiwyg");
  };

  const handleModeToggle = () => {
    const nextMode: MarkdownEditorMode =
      effectiveMode === "raw" ? "wysiwyg" : "raw";
    if (nextMode === "wysiwyg") {
      if (lossyReason !== null) {
        setLossyConfirmOpen(true);
        return;
      }
      syncIntoWysiwyg(value);
    }
    latchMode(nextMode);
  };

  const handleRawKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (disabled || readOnly || onSubmitShortcut === undefined) {
      return;
    }
    if (
      isSubmitShortcutEvent({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        repeat: event.repeat,
        isComposing: event.nativeEvent.isComposing,
      })
    ) {
      event.preventDefault();
      onSubmitShortcut();
    }
  };

  const handleOpenMentions = () => {
    if (effectiveMode === "wysiwyg") {
      if (editor === null || editor.isDestroyed) {
        return;
      }
      if (!editor.isFocused) {
        editor.chain().focus("end").run();
      }
      if (isEditorSelectionInCodeOrLink(editor)) {
        return;
      }
    } else {
      const field = rawTextareaRef.current;
      if (field === null) {
        return;
      }
      field.focus();
      if (isRawCursorInCodeOrLink(field.value, field.selectionStart ?? 0)) {
        return;
      }
    }
    void mentionController.open({ trigger: "@" });
  };

  const editorBody = (
    <MarkdownEditorBody
      mode={effectiveMode}
      editor={editor}
      value={value}
      lossyReason={lossyReason}
      id={id}
      ariaLabel={ariaLabel}
      ariaLabelledBy={ariaLabelledBy}
      placeholder={placeholder}
      disabled={disabled}
      readOnly={readOnly}
      maxLength={maxLength}
      minHeightClassName={minHeightClassName}
      editorClassName={editorClassName}
      bindRawField={bindRawField}
      onRawChange={(next) => {
        latchMode("raw");
        recordRawValue(next);
        onChange(next);
      }}
      onRawKeyDown={handleRawKeyDown}
    />
  );

  return (
    <div
      data-slot="markdown-editor"
      data-mode={effectiveMode}
      data-disabled={disabled ? "" : undefined}
      className={cn(
        "overflow-hidden rounded-material-base border border-border bg-background transition-shadow focus-within:ring-2 focus-within:ring-ring data-disabled:opacity-60",
        className,
      )}
    >
      <MarkdownEditorToolbar
        editor={editor}
        toolbarVariant={toolbar}
        mode={effectiveMode}
        disabled={disabled || readOnly}
        hasMentions={mentions !== undefined}
        onModeToggle={handleModeToggle}
        onOpenMentions={handleOpenMentions}
        toolbarExtra={toolbarExtra}
      />

      {effectiveMode === "raw" && lossyReason !== null ? (
        <div
          role="status"
          data-slot="markdown-editor-lossy-notice"
          className="border-b border-border bg-amber-100/60 px-3 py-1.5 text-xs text-foreground dark:bg-amber-900/20"
        >
          {formatLossyMarkdownNotice(lossyReason)}
        </div>
      ) : null}

      {mentions !== undefined ? (
        <MarkdownMentionPopover
          mentions={mentions}
          adapter={effectiveMode === "wysiwyg" ? wysiwygAdapter : rawAdapter}
          controller={mentionController}
        >
          {editorBody}
        </MarkdownMentionPopover>
      ) : (
        editorBody
      )}

      {lossyReason !== null ? (
        <AlertDialog
          open={lossyConfirmOpen && effectiveMode === "raw" && !disabled}
          onOpenChange={setLossyConfirmOpen}
        >
          <AlertDialogBackdrop />
          <AlertDialogContent>
            <AlertDialogTitle>Switch to rich editor?</AlertDialogTitle>
            <AlertDialogDescription>
              {formatLossySwitchWarning(lossyReason)}
            </AlertDialogDescription>
            <div className="flex items-center justify-end gap-2">
              <AlertDialogClose variant="outline">
                Stay in raw Markdown
              </AlertDialogClose>
              <Button type="button" onClick={confirmSwitchToWysiwyg}>
                Switch to rich editor
              </Button>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
}
