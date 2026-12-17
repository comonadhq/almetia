import { serializeNoteReference } from "@almetia/schemas";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import type { MobileNoteLinkCandidate } from "@/lib/mobile-notes";
import { useMobileTheme } from "@/theme/theme-context";
import {
  buildMobileTiptapWebViewHtml,
  buildWebViewCommandScript,
  detectLossyMarkdown,
  type EditorActiveMarks,
  type EditorCommandName,
  EMPTY_EDITOR_ACTIVE_MARKS,
  formatLossyMarkdownNotice,
  formatLossySwitchWarning,
  isAllowedMarkdownUrl,
  parseAlmetiaMarkdownUri,
  parseWebViewMessage,
  resolveWebViewSyncDecision,
  shouldAllowWebViewNavigation,
  transformMarkdownUrl,
  type WebViewSyncState,
} from "./markdown-helpers";
import { MOBILE_EDITOR_WEBVIEW_JS } from "./tiptap-webview-bundle.generated";

export interface MobileMarkdownEditorProps {
  readonly value: string;
  readonly onChange: (nextMarkdown: string) => void;
  readonly documentKey: string;
  readonly placeholder?: string | undefined;
  readonly variant?: "full" | "compact" | undefined;
  readonly minHeight?: number | undefined;
  readonly maxLength?: number | undefined;
  readonly editable?: boolean | undefined;
  readonly linkCandidates?: readonly MobileNoteLinkCandidate[] | undefined;
  readonly accessibilityLabel?: string | undefined;
}

interface ToolbarAction {
  readonly id: EditorCommandName;
  readonly label: string;
  readonly activeKey?: keyof EditorActiveMarks | undefined;
}

const COMPACT_ACTIONS: readonly ToolbarAction[] = [
  { id: "bold", label: "B", activeKey: "bold" },
  { id: "italic", label: "I", activeKey: "italic" },
  { id: "code", label: "</>", activeKey: "code" },
  { id: "bulletList", label: "• List", activeKey: "bulletList" },
];

const FULL_EXTRA_ACTIONS: readonly ToolbarAction[] = [
  { id: "strike", label: "S", activeKey: "strike" },
  { id: "heading2", label: "H2", activeKey: "heading2" },
  { id: "heading3", label: "H3", activeKey: "heading3" },
  { id: "orderedList", label: "1.", activeKey: "orderedList" },
  { id: "blockquote", label: "Quote", activeKey: "blockquote" },
  { id: "codeBlock", label: "Code", activeKey: "codeBlock" },
  { id: "insertTable", label: "Table" },
];

export function MobileMarkdownEditor({
  value,
  onChange,
  documentKey,
  placeholder = "Write in Markdown...",
  variant = "full",
  minHeight = 140,
  maxLength,
  editable = true,
  linkCandidates = [],
  accessibilityLabel = "Markdown editor",
}: MobileMarkdownEditorProps) {
  const { scheme, tokens } = useMobileTheme();
  const router = useRouter();

  const initialLossy = detectLossyMarkdown(value);
  const [mode, setMode] = useState<"wysiwyg" | "raw">(
    initialLossy !== null ? "raw" : "wysiwyg",
  );
  const [activeMarks, setActiveMarks] = useState<EditorActiveMarks>(
    EMPTY_EDITOR_ACTIVE_MARKS,
  );
  const [editorHeight, setEditorHeight] = useState(minHeight);
  const [webViewReady, setWebViewReady] = useState(false);
  const [showLinkInput, setShowLinkInput] = useState(false);
  const [linkDraft, setLinkDraft] = useState("");
  const [showCitationPicker, setShowCitationPicker] = useState(false);
  const [citationQuery, setCitationQuery] = useState("");
  const [webViewBootConfig, setWebViewBootConfig] = useState(() => ({
    documentKey,
    markdown: value,
    placeholder,
    scheme,
    tokens,
    editable,
    minHeight,
    maxLength,
  }));

  const webViewRef = useRef<WebView<{}> | null>(null);
  const syncStateRef = useRef<WebViewSyncState>({
    syncedDocKey: null,
    syncedValue: null,
    pendingEmitted: [],
  });
  const latestValueRef = useRef<string>(value);
  const latestDocKeyRef = useRef<string>(documentKey);
  const latestSchemeRef = useRef(scheme);
  const latestTokensRef = useRef(tokens);
  const latestEditableRef = useRef(editable);
  const previousDocKeyRef = useRef<string>(documentKey);
  const userRichOverrideDocKeyRef = useRef<string | null>(null);

  const lossyKind = useMemo(() => detectLossyMarkdown(value), [value]);

  useEffect(() => {
    latestValueRef.current = value;
  }, [value]);

  useEffect(() => {
    latestDocKeyRef.current = documentKey;
  }, [documentKey]);

  useEffect(() => {
    latestSchemeRef.current = scheme;
    latestTokensRef.current = tokens;
  }, [scheme, tokens]);

  useEffect(() => {
    latestEditableRef.current = editable;
  }, [editable]);

  useEffect(() => {
    if (previousDocKeyRef.current !== documentKey) {
      previousDocKeyRef.current = documentKey;
      syncStateRef.current = {
        ...syncStateRef.current,
        pendingEmitted: [],
      };
      userRichOverrideDocKeyRef.current = null;
      setShowLinkInput(false);
      setShowCitationPicker(false);
      if (detectLossyMarkdown(value) !== null) {
        setWebViewReady(false);
        setMode("raw");
      } else {
        setMode("wysiwyg");
      }
    }
  }, [documentKey, value]);

  useEffect(() => {
    if (
      mode === "wysiwyg" &&
      lossyKind !== null &&
      userRichOverrideDocKeyRef.current !== documentKey
    ) {
      setWebViewReady(false);
      setMode("raw");
    }
  }, [documentKey, lossyKind, mode]);

  const sendToWebView = useCallback(
    (script: string) => {
      if (!webViewReady) return;
      webViewRef.current?.injectJavaScript(script);
    },
    [webViewReady],
  );

  useEffect(() => {
    if (mode !== "wysiwyg" || !webViewReady) return;
    const decision = resolveWebViewSyncDecision(syncStateRef.current, {
      documentKey,
      value,
    });
    syncStateRef.current = decision.nextState;
    if (!decision.shouldSync) {
      return;
    }
    sendToWebView(
      buildWebViewCommandScript({
        type: "sync",
        markdown: value,
        documentKey,
      }),
    );
  }, [documentKey, mode, sendToWebView, value, webViewReady]);

  useEffect(() => {
    if (mode !== "wysiwyg" || !webViewReady) return;
    sendToWebView(
      buildWebViewCommandScript({
        type: "theme",
        scheme,
        colors: tokens.colors,
        radii: tokens.radii,
      }),
    );
  }, [mode, scheme, sendToWebView, tokens, webViewReady]);

  useEffect(() => {
    if (mode !== "wysiwyg" || !webViewReady) return;
    sendToWebView(
      buildWebViewCommandScript({
        type: "setEditable",
        editable,
      }),
    );
  }, [editable, mode, sendToWebView, webViewReady]);

  const html = useMemo(
    () =>
      buildMobileTiptapWebViewHtml({
        initialMarkdown: webViewBootConfig.markdown,
        documentKey: webViewBootConfig.documentKey,
        placeholder: webViewBootConfig.placeholder,
        scheme: webViewBootConfig.scheme,
        tokens: webViewBootConfig.tokens,
        bundleJs: MOBILE_EDITOR_WEBVIEW_JS,
        editable: webViewBootConfig.editable,
        minHeight: webViewBootConfig.minHeight,
        maxLength: webViewBootConfig.maxLength,
      }),
    [webViewBootConfig],
  );

  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const parsed = parseWebViewMessage(event.nativeEvent.data);
      if (parsed === null) return;
      switch (parsed.type) {
        case "ready": {
          setWebViewReady(true);
          const currentValue = latestValueRef.current;
          const currentDocKey = latestDocKeyRef.current;
          syncStateRef.current = {
            syncedDocKey: currentDocKey,
            syncedValue: currentValue,
            pendingEmitted: [],
          };
          webViewRef.current?.injectJavaScript(
            buildWebViewCommandScript({
              type: "sync",
              markdown: currentValue,
              documentKey: currentDocKey,
            }),
          );
          webViewRef.current?.injectJavaScript(
            buildWebViewCommandScript({
              type: "theme",
              scheme: latestSchemeRef.current,
              colors: latestTokensRef.current.colors,
              radii: latestTokensRef.current.radii,
            }),
          );
          webViewRef.current?.injectJavaScript(
            buildWebViewCommandScript({
              type: "setEditable",
              editable: latestEditableRef.current,
            }),
          );
          break;
        }
        case "change":
          if (syncStateRef.current.syncedDocKey !== latestDocKeyRef.current) {
            break;
          }
          syncStateRef.current = {
            syncedDocKey: latestDocKeyRef.current,
            syncedValue: parsed.markdown,
            pendingEmitted: [
              ...syncStateRef.current.pendingEmitted.slice(-15),
              parsed.markdown,
            ],
          };
          onChange(parsed.markdown);
          break;
        case "selection":
          setActiveMarks(parsed.marks);
          break;
        case "height":
          setEditorHeight(
            Math.max(minHeight, Math.min(480, Math.ceil(parsed.height))),
          );
          break;
        case "linkTap": {
          const safe = transformMarkdownUrl(parsed.href);
          if (safe.length === 0) break;
          const almetia = parseAlmetiaMarkdownUri(safe);
          if (almetia !== null) {
            if (almetia.entityType === "document") {
              router.push(`/document/${almetia.entityId}`);
            } else if (almetia.entityType === "note") {
              router.push(`/notes/${almetia.entityId}`);
            } else {
              router.push("/highlights");
            }
          } else if (
            safe.startsWith("http://") ||
            safe.startsWith("https://") ||
            safe.startsWith("mailto:")
          ) {
            void Linking.openURL(safe);
          }
          break;
        }
        default: {
          const unhandled: never = parsed;
          return unhandled;
        }
      }
    },
    [minHeight, onChange, router],
  );

  const runCommand = useCallback(
    (
      name: EditorCommandName,
      payload?: { readonly href?: string; readonly label?: string },
    ) => {
      sendToWebView(
        buildWebViewCommandScript({ type: "command", name, payload }),
      );
    },
    [sendToWebView],
  );

  const toggleMode = useCallback(() => {
    if (mode === "wysiwyg") {
      setWebViewReady(false);
      setMode("raw");
      setShowLinkInput(false);
      return;
    }
    const enterRich = () => {
      userRichOverrideDocKeyRef.current = documentKey;
      setWebViewReady(false);
      setWebViewBootConfig({
        documentKey,
        markdown: value,
        placeholder,
        scheme,
        tokens,
        editable,
        minHeight,
        maxLength,
      });
      setMode("wysiwyg");
    };
    const currentLossy = detectLossyMarkdown(value);
    if (currentLossy !== null) {
      Alert.alert(
        "Switch to Rich editor?",
        formatLossySwitchWarning(currentLossy),
        [
          { text: "Stay in Raw", style: "cancel" },
          { text: "Switch to Rich", onPress: enterRich },
        ],
      );
      return;
    }
    enterRich();
  }, [
    documentKey,
    editable,
    maxLength,
    minHeight,
    mode,
    placeholder,
    scheme,
    tokens,
    value,
  ]);

  const applyLink = useCallback(() => {
    const trimmed = linkDraft.trim();
    if (trimmed.length === 0) {
      runCommand("unsetLink");
      setShowLinkInput(false);
      return;
    }
    if (!isAllowedMarkdownUrl(trimmed)) {
      Alert.alert(
        "Unsupported link",
        "Use https://, http://, mailto:, or almetia:// links.",
      );
      return;
    }
    if (mode === "wysiwyg") {
      runCommand("setLink", { href: trimmed });
    } else {
      const suffix = value.endsWith("\n") || value.length === 0 ? "" : " ";
      onChange(`${value}${suffix}[Link](${trimmed})`);
    }
    setLinkDraft("");
    setShowLinkInput(false);
  }, [linkDraft, mode, onChange, runCommand, value]);

  const insertCitation = useCallback(
    (candidate: MobileNoteLinkCandidate) => {
      const citationMarkdown = serializeNoteReference({
        label: candidate.label,
        toType: candidate.entityType,
        toId: candidate.entityId,
        relation: "supports",
      });
      if (mode === "wysiwyg") {
        const href = `almetia://${candidate.entityType}/${candidate.entityId.toLowerCase()}?rel=supports`;
        runCommand("insertCitation", { href, label: candidate.label });
      } else {
        const sep = value.length === 0 || /\s$/.test(value) ? "" : " ";
        onChange(`${value}${sep}${citationMarkdown}`);
      }
      setShowCitationPicker(false);
      setCitationQuery("");
    },
    [mode, onChange, runCommand, value],
  );

  const filteredCandidates = useMemo(() => {
    const q = citationQuery.trim().toLowerCase();
    const list =
      q.length === 0
        ? linkCandidates
        : linkCandidates.filter((item) =>
            `${item.label} ${item.subtitle ?? ""}`.toLowerCase().includes(q),
          );
    return list.slice(0, 8);
  }, [citationQuery, linkCandidates]);

  const actions =
    variant === "full"
      ? [...COMPACT_ACTIONS, ...FULL_EXTRA_ACTIONS]
      : COMPACT_ACTIONS;

  return (
    <View
      accessibilityLabel={accessibilityLabel}
      style={[
        styles.container,
        {
          borderColor: tokens.colors.border,
          backgroundColor: tokens.colors.surface,
          borderRadius: tokens.radii.medium,
        },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={[
          styles.toolbar,
          {
            borderBottomColor: tokens.colors.border,
            backgroundColor: tokens.colors.surfaceRaised,
          },
        ]}
      >
        {mode === "wysiwyg"
          ? actions.map((action) => {
              const active =
                action.activeKey !== undefined && activeMarks[action.activeKey];
              return (
                <Pressable
                  key={action.id}
                  disabled={!editable}
                  accessibilityRole="button"
                  accessibilityLabel={action.label}
                  onPress={() => runCommand(action.id)}
                  style={[
                    styles.toolButton,
                    {
                      borderColor: active
                        ? tokens.colors.accent
                        : tokens.colors.border,
                      backgroundColor: active
                        ? tokens.colors.accent
                        : tokens.colors.surface,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.toolLabel,
                      {
                        color: active
                          ? tokens.colors.onAccent
                          : tokens.colors.text,
                      },
                    ]}
                  >
                    {action.label}
                  </Text>
                </Pressable>
              );
            })
          : null}

        <Pressable
          disabled={!editable}
          accessibilityRole="button"
          accessibilityLabel="Insert link"
          onPress={() => {
            setShowLinkInput((prev) => !prev);
            setShowCitationPicker(false);
          }}
          style={[
            styles.toolButton,
            {
              borderColor:
                activeMarks.link || showLinkInput
                  ? tokens.colors.accent
                  : tokens.colors.border,
              backgroundColor:
                activeMarks.link || showLinkInput
                  ? tokens.colors.accent
                  : tokens.colors.surface,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text
            style={[
              styles.toolLabel,
              {
                color:
                  activeMarks.link || showLinkInput
                    ? tokens.colors.onAccent
                    : tokens.colors.text,
              },
            ]}
          >
            Link
          </Text>
        </Pressable>

        {linkCandidates.length > 0 ? (
          <Pressable
            disabled={
              !editable || (mode === "wysiwyg" && activeMarks.inCodeOrLink)
            }
            accessibilityRole="button"
            accessibilityLabel="Cite Almetia item"
            onPress={() => {
              setShowCitationPicker((prev) => !prev);
              setShowLinkInput(false);
            }}
            style={[
              styles.toolButton,
              {
                borderColor: showCitationPicker
                  ? tokens.colors.accent
                  : tokens.colors.border,
                backgroundColor: showCitationPicker
                  ? tokens.colors.accent
                  : tokens.colors.surface,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text
              style={[
                styles.toolLabel,
                {
                  color: showCitationPicker
                    ? tokens.colors.onAccent
                    : tokens.colors.text,
                },
              ]}
            >
              @ Link
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            mode === "wysiwyg"
              ? "Switch to raw Markdown"
              : "Switch to rich editor"
          }
          onPress={toggleMode}
          style={[
            styles.toolButton,
            {
              borderColor: tokens.colors.border,
              backgroundColor: tokens.colors.surface,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text style={[styles.toolLabel, { color: tokens.colors.accent }]}>
            {mode === "wysiwyg" ? "Raw" : "Rich"}
          </Text>
        </Pressable>
      </ScrollView>

      {mode === "raw" && lossyKind !== null ? (
        <View
          style={[
            styles.noticeBanner,
            {
              borderBottomColor: tokens.colors.border,
              backgroundColor: tokens.colors.surfaceRaised,
            },
          ]}
        >
          <Text style={[styles.noticeText, { color: tokens.colors.textMuted }]}>
            {formatLossyMarkdownNotice(lossyKind)}
          </Text>
        </View>
      ) : null}

      {showLinkInput ? (
        <View
          style={[
            styles.inlineBar,
            {
              borderBottomColor: tokens.colors.border,
              backgroundColor: tokens.colors.surfaceRaised,
            },
          ]}
        >
          <TextInput
            value={linkDraft}
            onChangeText={setLinkDraft}
            placeholder="https://... or almetia://..."
            placeholderTextColor={tokens.colors.textFaint}
            accessibilityLabel="Link URL"
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              styles.inlineInput,
              {
                borderColor: tokens.colors.border,
                backgroundColor: tokens.colors.surface,
                color: tokens.colors.text,
                borderRadius: tokens.radii.small,
              },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Apply link"
            onPress={applyLink}
            style={[
              styles.applyButton,
              {
                backgroundColor: tokens.colors.accent,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text style={[styles.applyText, { color: tokens.colors.onAccent }]}>
              Apply
            </Text>
          </Pressable>
        </View>
      ) : null}

      {showCitationPicker ? (
        <View
          style={[
            styles.citationPanel,
            {
              borderBottomColor: tokens.colors.border,
              backgroundColor: tokens.colors.surfaceRaised,
            },
          ]}
        >
          <TextInput
            value={citationQuery}
            onChangeText={setCitationQuery}
            placeholder="Search notes, highlights, or documents..."
            placeholderTextColor={tokens.colors.textFaint}
            accessibilityLabel="Search citations"
            style={[
              styles.inlineInput,
              {
                borderColor: tokens.colors.border,
                backgroundColor: tokens.colors.surface,
                color: tokens.colors.text,
                borderRadius: tokens.radii.small,
              },
            ]}
          />
          {filteredCandidates.map((item) => (
            <Pressable
              key={`${item.entityType}:${item.entityId}`}
              accessibilityRole="button"
              accessibilityLabel={`Cite ${item.label}`}
              onPress={() => insertCitation(item)}
              style={[
                styles.citationRow,
                {
                  borderColor: tokens.colors.border,
                  backgroundColor: tokens.colors.surface,
                  borderRadius: tokens.radii.small,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[styles.citationLabel, { color: tokens.colors.text }]}
              >
                {item.label}
              </Text>
              <Text
                style={[
                  styles.citationMeta,
                  { color: tokens.colors.textMuted },
                ]}
              >
                {item.entityType}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {mode === "wysiwyg" ? (
        <View style={{ height: editorHeight }}>
          <WebView<{}>
            ref={webViewRef}
            originWhitelist={["*"]}
            source={{ html, baseUrl: "" }}
            javaScriptEnabled
            domStorageEnabled={false}
            allowFileAccess={false}
            allowUniversalAccessFromFileURLs={false}
            mixedContentMode="never"
            scrollEnabled
            hideKeyboardAccessoryView={false}
            onMessage={handleMessage}
            onShouldStartLoadWithRequest={(req) =>
              shouldAllowWebViewNavigation(req.url)
            }
            style={[styles.webView, { backgroundColor: tokens.colors.surface }]}
          />
        </View>
      ) : (
        <TextInput
          value={value}
          onChangeText={onChange}
          editable={editable}
          multiline
          maxLength={maxLength}
          placeholder={placeholder}
          placeholderTextColor={tokens.colors.textFaint}
          textAlignVertical="top"
          accessibilityLabel={`${accessibilityLabel} raw Markdown`}
          style={[
            styles.rawInput,
            {
              minHeight,
              color: tokens.colors.text,
              backgroundColor: tokens.colors.surface,
            },
          ]}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { borderWidth: 1, overflow: "hidden" },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 7,
    borderBottomWidth: 1,
  },
  toolButton: {
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  toolLabel: { fontSize: 12, fontWeight: "600" },
  noticeBanner: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  noticeText: { fontSize: 12 },
  inlineBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 8,
    borderBottomWidth: 1,
  },
  inlineInput: {
    flex: 1,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  applyButton: {
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  applyText: { fontSize: 12, fontWeight: "600" },
  citationPanel: {
    padding: 8,
    gap: 6,
    borderBottomWidth: 1,
  },
  citationRow: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  citationLabel: { fontSize: 13, fontWeight: "500", flex: 1 },
  citationMeta: { fontSize: 11, textTransform: "uppercase" },
  webView: { flex: 1 },
  rawInput: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontFamily: "Courier",
    fontSize: 13,
    lineHeight: 20,
  },
});
