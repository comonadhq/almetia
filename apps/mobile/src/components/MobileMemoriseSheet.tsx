import {
  type MemoriseDraft,
  type MemoriseInput,
  type MemoriseReceipt,
  type MemoriseSource,
  missingPhrase,
  type PreviewRecallInput,
  type PreviewRecallResult,
} from "@almetia/schemas";
import { createClientOpId } from "@almetia/sqlite-sync";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AccessibilityInfo,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { DEFAULT_MOBILE_API_URL } from "@/lib/auth/supabase";
import { getOpenMobileSpaceStore } from "@/lib/local-db";
import {
  buildMobileMemoriseDraft,
  type MobileMemoriseEdits,
  postMobileMemorise,
} from "@/lib/mobile-memorise";
import {
  resolveAuthorizedMobileSpaceId,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import {
  getActiveMobileSessionUserId,
  getMobileSyncEpoch,
} from "@/lib/sync-lifecycle";
import { useAndroidBackLayers } from "@/lib/use-android-back-layers";
import {
  resolveModalAnimationType,
  useReducedMotion,
} from "@/lib/use-reduced-motion";
import { useMobileTheme } from "@/theme/theme-context";
import { SegmentedPicker } from "@/ui/native/controls";

interface MobileMemoriseSheetProps {
  readonly source: MemoriseSource;
  readonly sessionUserId: string;
  readonly onClose: () => void;
  readonly onSaved: (receipt: MemoriseReceipt) => void;
}

type Stage =
  | { readonly kind: "loading" | "failed" | "stale" | "unavailable" | "closed" }
  | { readonly kind: "ready"; readonly preview: PreviewRecallResult }
  | {
      readonly kind: "saving" | "retry";
      readonly preview: PreviewRecallResult;
      readonly input: MemoriseInput;
    };

function statusMessage(stage: Stage): string | null {
  switch (stage.kind) {
    case "loading":
      return "Loading the source. You can start typing.";
    case "unavailable":
      return "This source is unavailable. Sign in and sync your Space before trying again.";
    case "failed":
      return "Could not load the source. Reconnect and retry the preview.";
    case "stale":
      return "The source changed. Check the latest preview before adding this card.";
    case "retry":
      return "We could not confirm the save. Reconnect and retry to avoid adding a second card.";
    case "saving":
      return "Adding your card to Review.";
    case "ready":
      return stage.preview.suggestion === null
        ? "No suggestion available. Write your own card."
        : null;
    case "closed":
      return null;
    default: {
      const unhandled: never = stage;
      return unhandled;
    }
  }
}

function DraftStatus({ stage }: { readonly stage: Stage }) {
  const { tokens } = useMobileTheme();
  const message = statusMessage(stage);
  useEffect(() => {
    if (
      Platform.OS === "ios" &&
      message &&
      stage.kind !== "loading" &&
      stage.kind !== "saving"
    ) {
      AccessibilityInfo.announceForAccessibility(message);
    }
  }, [message, stage.kind]);

  return message ? (
    <Text
      accessibilityLiveRegion="polite"
      style={{ color: tokens.colors.textMuted }}
    >
      {message}
    </Text>
  ) : null;
}

function CardField({
  label,
  value,
  locked,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly locked: boolean;
  readonly onChange: (value: string) => void;
}) {
  const {
    tokens: { colors, radii },
  } = useMobileTheme();
  return (
    <View style={styles.field}>
      <Text accessible={false} style={[styles.label, { color: colors.text }]}>
        {label}
      </Text>
      <TextInput
        accessibilityLabel={label}
        multiline
        editable={!locked}
        value={value}
        onChangeText={onChange}
        style={[
          styles.input,
          {
            color: colors.text,
            backgroundColor: colors.background,
            borderColor: colors.border,
            borderRadius: radii.small,
          },
        ]}
      />
    </View>
  );
}

function DraftFields({
  mode,
  preview,
  selection,
  edits,
  draft,
  locked,
  onEdit,
}: {
  readonly mode: PreviewRecallInput["mode"];
  readonly preview: PreviewRecallResult | null;
  readonly selection: boolean;
  readonly edits: MobileMemoriseEdits;
  readonly draft: MemoriseDraft | null;
  readonly locked: boolean;
  readonly onEdit: (change: MobileMemoriseEdits) => void;
}) {
  const {
    tokens: { colors },
  } = useMobileTheme();
  const muted = { color: colors.textMuted };
  const { question = "", answer = "", phrase = "" } = edits;
  return (
    <>
      {mode === "qa" ? (
        <>
          <CardField
            label="Question"
            value={question}
            locked={locked}
            onChange={(question) => onEdit({ question })}
          />
          <CardField
            label="Answer"
            value={answer}
            locked={locked}
            onChange={(answer) => onEdit({ answer })}
          />
          {preview && question.trim() && answer.trim() && !draft ? (
            <Text style={{ color: colors.danger }}>
              Shorten the question or answer to fit on a card.
            </Text>
          ) : null}
        </>
      ) : (
        <>
          <CardField
            label="Missing phrase"
            value={phrase}
            locked={locked}
            onChange={(phrase) => onEdit({ phrase })}
          />
          <Text style={muted}>
            {preview && phrase && !draft
              ? "Choose one exact phrase from the source without braces."
              : "Enter the exact words to hide in the passage."}
          </Text>
          {draft && (
            <Text style={[styles.text, { color: colors.text }]}>
              {draft.front.replace(`{{c1::${phrase.trim()}}}`, "____")}
            </Text>
          )}
        </>
      )}
      {preview && (
        <>
          {selection && (
            <Text style={muted}>
              Add to Review saves this Highlight and one card together.
            </Text>
          )}
          {preview.paused && (
            <Text style={muted}>
              Practice is paused. Adding this card will resume it.
            </Text>
          )}
          <Text style={muted}>
            {preview.eligible
              ? "This card can appear in daily Review."
              : "This Document is unread. Mark it as read or keep it in Second Brain to include this card in daily Review."}
          </Text>
        </>
      )}
    </>
  );
}

export function MobileMemoriseSheet({
  sessionUserId,
  ...props
}: MobileMemoriseSheetProps) {
  const { session } = useMobileAuth();
  const [binding] = useState(() => {
    const store = getOpenMobileSpaceStore();
    const epoch = getMobileSyncEpoch();
    function readSpace() {
      const user = getActiveMobileSessionUserId();
      if (
        !store ||
        store !== getOpenMobileSpaceStore() ||
        (user !== undefined && user !== sessionUserId)
      )
        return null;
      return resolveAuthorizedMobileSpaceId({
        sessionUserId,
        getStore: () => store,
        currentSyncEpoch: epoch,
      });
    }
    const spaceId = readSpace();
    return {
      sessionUserId,
      isCurrent: () => spaceId !== null && readSpace() === spaceId,
    };
  });
  const verified = useSyncExternalStore(
    subscribeMobileSpaceView,
    binding.isCurrent,
  );
  const token =
    verified &&
    binding.sessionUserId === sessionUserId &&
    session?.user.id === sessionUserId
      ? session.access_token.trim()
      : "";
  return (
    <MemoriseEditor
      key={token ? JSON.stringify(props.source) : "unavailable"}
      {...props}
      token={token}
      isCurrent={binding.isCurrent}
    />
  );
}

function MemoriseEditor({
  source: initialSource,
  token,
  isCurrent,
  onSaved,
  onClose,
}: Omit<MobileMemoriseSheetProps, "sessionUserId"> & {
  readonly token: string;
  readonly isCurrent: () => boolean;
}) {
  const [source] = useState(initialSource);
  const {
    tokens: { colors, radii },
  } = useMobileTheme();
  const reduceMotion = useReducedMotion();
  const [stage, setStage] = useState<Stage>({
    kind: token ? "loading" : "unavailable",
  });
  const [mode, setMode] = useState<PreviewRecallInput["mode"]>("qa");
  const [edits, setEdits] = useState<MobileMemoriseEdits>({});
  const saving = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => saving.current?.abort(), []);
  function cancel() {
    if (saving.current) return;
    setStage({ kind: "closed" });
    onClose();
  }

  useAndroidBackLayers(
    () => [{ kind: "modal", id: "memorise", active: true, dismiss: cancel }],
    stage.kind !== "closed",
  );

  useEffect(() => {
    if (stage.kind !== "loading") return;
    if (!isCurrent()) {
      setStage({ kind: "unavailable" });
      return;
    }
    const controller = new AbortController();
    void postMobileMemorise(
      { source, mode },
      DEFAULT_MOBILE_API_URL,
      token,
      controller.signal,
    ).then((reply) => {
      if (controller.signal.aborted) return;
      if (!isCurrent() || reply.kind === "saved") {
        setStage({ kind: "unavailable" });
        return;
      }
      if (reply.kind === "ready") {
        const suggestion = reply.preview.suggestion;
        if (suggestion) {
          const defaults =
            suggestion.mode === "qa"
              ? { question: suggestion.front, answer: suggestion.back }
              : { phrase: missingPhrase(suggestion.front) ?? "" };
          setEdits((current) => ({ ...defaults, ...current }));
        }
      }
      setStage(reply);
    });
    return () => controller.abort();
  }, [mode, isCurrent, source, stage, token]);

  const preview = "preview" in stage ? stage.preview : null;
  const draft = preview && buildMobileMemoriseDraft(mode, preview, edits);
  const locked = stage.kind === "saving" || stage.kind === "retry";

  async function add() {
    if (saving.current || !preview || !draft) return;
    if (!isCurrent()) {
      setStage({ kind: "unavailable" });
      return;
    }
    const input =
      stage.kind === "retry"
        ? stage.input
        : {
            operationId: createClientOpId(),
            source,
            version: preview.version,
            draft,
          };
    const controller = new AbortController();
    saving.current = controller;
    setStage({ kind: "saving", preview, input });
    const result = await postMobileMemorise(
      input,
      DEFAULT_MOBILE_API_URL,
      token,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    saving.current = null;
    if (!isCurrent() || result.kind === "unavailable") {
      setStage({ kind: "unavailable" });
      return;
    }
    if (result.kind === "stale") {
      setStage({ kind: "stale" });
      return;
    }
    if (result.kind === "saved") {
      setStage({ kind: "closed" });
      AccessibilityInfo.announceForAccessibility("Added to Review.");
      onSaved(result.receipt);
      return;
    }
    setStage({ kind: "retry", preview, input });
  }

  if (stage.kind === "closed") return null;
  const unavailable = stage.kind === "unavailable";
  const muted = { color: colors.textMuted };
  return (
    <Modal
      transparent
      accessibilityLabel="Memorise"
      animationType={resolveModalAnimationType(reduceMotion)}
      onRequestClose={cancel}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={[styles.scrim, { backgroundColor: colors.scrim }]}
      >
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={cancel}
          style={[
            styles.sheet,
            {
              backgroundColor: colors.surface,
              borderTopLeftRadius: radii.large,
              borderTopRightRadius: radii.large,
            },
          ]}
        >
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.body}
          >
            <Text
              accessibilityRole="header"
              style={[styles.title, { color: colors.text }]}
            >
              Memorise
            </Text>
            {preview && (
              <View style={[styles.source, { borderColor: colors.accent }]}>
                <ScrollView nestedScrollEnabled style={styles.passage}>
                  <Text
                    selectable
                    style={[styles.text, { color: colors.text }]}
                  >
                    {preview.text}
                  </Text>
                </ScrollView>
                <Text style={muted}>
                  {[
                    source.kind === "note" && "Saved Note",
                    preview.title,
                    preview.author,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
            )}
            <DraftStatus stage={stage} />
            {!unavailable && (
              <>
                {!locked && (
                  <SegmentedPicker
                    label="Card type"
                    value={mode}
                    options={[
                      { value: "qa", label: "Q&A" },
                      { value: "cloze", label: "Cloze" },
                    ]}
                    onChange={(next) => {
                      if (next === mode) return;
                      setMode(next);
                      setStage({ kind: "loading" });
                    }}
                  />
                )}
                <DraftFields
                  mode={mode}
                  preview={preview}
                  selection={source.kind === "selection"}
                  edits={edits}
                  draft={draft}
                  locked={locked}
                  onEdit={(change) =>
                    setEdits((current) => ({ ...current, ...change }))
                  }
                />
              </>
            )}
          </ScrollView>
          <DraftActions
            stage={stage}
            canSubmit={draft !== null}
            onReload={() => setStage({ kind: "loading" })}
            onSubmit={() => void add()}
            onCancel={cancel}
          />
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function DraftActions({
  stage,
  canSubmit,
  onReload,
  onSubmit,
  onCancel,
}: {
  readonly stage: Stage;
  readonly canSubmit: boolean;
  readonly onReload: () => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}) {
  const {
    tokens: { colors, radii },
  } = useMobileTheme();
  const busy = stage.kind === "saving";
  const reload = stage.kind === "failed" || stage.kind === "stale";
  const action = reload
    ? "Retry preview"
    : busy
      ? "Adding…"
      : stage.kind === "retry"
        ? "Retry"
        : "Add to Review";
  const dismiss =
    stage.kind === "unavailable" || stage.kind === "retry" ? "Close" : "Cancel";
  const disabled = !reload && (!canSubmit || busy);
  return (
    <View style={[styles.actions, { borderColor: colors.separator }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={dismiss}
        disabled={busy}
        onPress={onCancel}
        style={styles.button}
      >
        <Text style={[styles.label, { color: colors.text }]}>{dismiss}</Text>
      </Pressable>
      {stage.kind !== "unavailable" && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={action}
          accessibilityState={{ busy, disabled }}
          disabled={disabled}
          style={[
            styles.button,
            {
              backgroundColor: disabled ? colors.surfaceRaised : colors.accent,
              borderRadius: radii.small,
            },
          ]}
          onPress={() => (reload ? onReload() : onSubmit())}
        >
          <Text
            style={[
              styles.label,
              { color: disabled ? colors.textMuted : colors.onAccent },
            ]}
          >
            {action}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1, alignItems: "center", justifyContent: "flex-end" },
  sheet: {
    width: "100%",
    maxWidth: 560,
    maxHeight: "92%",
    paddingBottom: Platform.OS === "ios" ? 32 : 16,
  },
  body: { padding: 20, gap: 14 },
  title: { fontSize: 22, fontWeight: "700" },
  text: { fontSize: 16, lineHeight: 24 },
  source: { borderLeftWidth: 2, paddingLeft: 12, gap: 6 },
  passage: { maxHeight: 144, flexGrow: 0 },
  field: { gap: 6 },
  label: { fontSize: 15, fontWeight: "600" },
  input: {
    fontSize: 16,
    padding: 10,
    borderWidth: 1,
    minHeight: 60,
    maxHeight: 120,
    textAlignVertical: "top",
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 20,
    paddingTop: 12,
    borderTopWidth: 1,
  },
  button: {
    minHeight: 44,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
});
