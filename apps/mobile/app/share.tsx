import { createClientOpId } from "@almetia/sqlite-sync";
import { File } from "expo-file-system";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useShareIntentContext } from "expo-share-intent";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { DEFAULT_MOBILE_API_URL, getMobileSession } from "@/lib/auth/supabase";
import { getMobileSpaceStore } from "@/lib/local-db";
import { isTrustedOfflineCache } from "@/lib/mobile-space-view";
import {
  type SaveSharedContentResult,
  type SharedContentPayload,
  saveSharedContent,
} from "@/lib/share-capture";
import { classifySharedText } from "@/lib/share-classify";
import {
  buildShareIntentFingerprint,
  createShareIntentGuard,
  extractSharedIntentDraft,
  type ShareIntentImageFile,
} from "@/lib/share-intent-guard";
import { useMobileTheme } from "@/theme/theme-context";

interface ProjectChoice {
  readonly id: string;
  readonly name: string;
}

interface ShareStatusBanner {
  readonly tone: "success" | "error";
  readonly text: string;
}

interface ScopedShareStatusBanner extends ShareStatusBanner {
  readonly fingerprint: string | null;
}

type SubmittedShareDraft =
  | {
      readonly kind: "image";
      readonly imagePath: string;
      readonly bytes: Uint8Array | null;
      readonly title: string;
      readonly caption: string;
      readonly projectId: string | null;
    }
  | {
      readonly kind: "text";
      readonly rawText: string;
      readonly title: string;
      readonly note: string;
      readonly sourceUrl: string | null;
      readonly projectId: string | null;
    };

function normalizeLocalFileUri(rawPath: string): string {
  const trimmed = rawPath.trim();
  return trimmed.startsWith("/") ? `file://${trimmed}` : trimmed;
}

function readTrustedActiveProjects(
  sessionUserId: string | null,
): readonly ProjectChoice[] {
  if (sessionUserId === null) {
    return [];
  }
  const store = getMobileSpaceStore();
  if (!isTrustedOfflineCache(store, sessionUserId)) {
    return [];
  }
  return store
    .listProjects()
    .filter((project) => project.status === "active")
    .map((project) => ({ id: project.id, name: project.name.trim() }))
    .filter((project) => project.name.length > 0);
}

function formatSaveOutcome(result: SaveSharedContentResult): ShareStatusBanner {
  switch (result.mode) {
    case "uploaded":
      return { tone: "success", text: `Saved ${result.label}` };
    case "queued_offline":
      return { tone: "success", text: `Queued offline: ${result.label}` };
    case "sign_in_required":
      return { tone: "error", text: `Sign in to save: ${result.reason}` };
    case "billing_required":
      return {
        tone: "error",
        text: `Subscription required: ${result.reason}`,
      };
    case "space_switch_required":
      return { tone: "error", text: result.reason };
    case "failed_retryable":
      return {
        tone: "error",
        text: `Could not upload right now: ${result.reason}`,
      };
    case "failed_terminal":
      return { tone: "error", text: `Failed to save: ${result.reason}` };
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}

function classifySubmitOutcome(
  result: SaveSharedContentResult,
): "succeeded" | "failed_retryable" | "failed_terminal" {
  if (result.mode === "uploaded" || result.mode === "queued_offline") {
    return "succeeded";
  }
  return result.mode === "failed_terminal"
    ? "failed_terminal"
    : "failed_retryable";
}

function ShareDestinationPicker({
  projects,
  selectedProjectId,
  disabled,
  onSelect,
}: {
  readonly projects: readonly ProjectChoice[];
  readonly selectedProjectId: string | null;
  readonly disabled: boolean;
  readonly onSelect: (projectId: string | null) => void;
}) {
  const { tokens } = useMobileTheme();
  if (projects.length === 0) {
    return null;
  }

  return (
    <View style={styles.destinationGroup}>
      <Text style={[styles.label, { color: tokens.colors.text }]}>
        Destination
      </Text>
      <View style={styles.chipsRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Save to Inbox"
          disabled={disabled}
          onPress={() => onSelect(null)}
          style={[
            styles.chip,
            {
              borderColor:
                selectedProjectId === null
                  ? tokens.colors.accent
                  : tokens.colors.border,
              backgroundColor:
                selectedProjectId === null
                  ? tokens.colors.accent
                  : tokens.colors.surface,
              borderRadius: tokens.radii.small,
              opacity: disabled ? 0.6 : 1,
            },
          ]}
        >
          <Text
            style={[
              styles.chipText,
              {
                color:
                  selectedProjectId === null
                    ? tokens.colors.onAccent
                    : tokens.colors.text,
              },
            ]}
          >
            Inbox
          </Text>
        </Pressable>
        {projects.map((project) => {
          const selected = selectedProjectId === project.id;
          return (
            <Pressable
              key={project.id}
              accessibilityRole="button"
              accessibilityLabel={`Save to ${project.name}`}
              disabled={disabled}
              onPress={() => onSelect(selected ? null : project.id)}
              style={[
                styles.chip,
                {
                  borderColor: selected
                    ? tokens.colors.accent
                    : tokens.colors.border,
                  backgroundColor: selected
                    ? tokens.colors.accent
                    : tokens.colors.surface,
                  borderRadius: tokens.radii.small,
                  opacity: disabled ? 0.6 : 1,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.chipText,
                  {
                    color: selected
                      ? tokens.colors.onAccent
                      : tokens.colors.text,
                  },
                ]}
              >
                {project.name}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export default function ShareExtensionScreen() {
  const { tokens } = useMobileTheme();
  const { session } = useMobileAuth();
  const router = useRouter();
  const params = useLocalSearchParams<{ url?: string }>();
  const { hasShareIntent, shareIntent, resetShareIntent } =
    useShareIntentContext();

  const [guard] = useState(() => createShareIntentGuard<SubmittedShareDraft>());
  const [draftFingerprint, setDraftFingerprint] = useState<string | null>(null);
  const [pendingResetFingerprint, setPendingResetFingerprint] = useState<
    string | null
  >(null);
  const [rawText, setRawText] = useState(
    typeof params.url === "string" ? params.url : "",
  );
  const [title, setTitle] = useState("");
  const [noteOrCaption, setNoteOrCaption] = useState("");
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [imageFile, setImageFile] = useState<ShareIntentImageFile | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const [retryLocked, setRetryLocked] = useState(false);
  const [status, setStatus] = useState<ScopedShareStatusBanner | null>(null);

  const intentFingerprint = useMemo(
    () => (hasShareIntent ? buildShareIntentFingerprint(shareIntent) : null),
    [hasShareIntent, shareIntent],
  );
  const intentFingerprintRef = useRef<string | null>(intentFingerprint);
  const hasShareIntentRef = useRef<boolean>(hasShareIntent);
  useLayoutEffect(() => {
    intentFingerprintRef.current = intentFingerprint;
    hasShareIntentRef.current = hasShareIntent;
  }, [hasShareIntent, intentFingerprint]);
  const activeProjects = useMemo(
    () => readTrustedActiveProjects(session?.user.id ?? null),
    [session?.user.id],
  );
  const textClassification = useMemo(
    () => (imageFile === null ? classifySharedText(rawText) : null),
    [imageFile, rawText],
  );

  useEffect(() => {
    if (pendingResetFingerprint !== null) {
      setPendingResetFingerprint(null);
      if (hasShareIntent && intentFingerprint === pendingResetFingerprint) {
        resetShareIntent();
        setDraftFingerprint(null);
        return;
      }
    }
    if (!hasShareIntent) {
      guard.shouldHydrateDraft(null);
      return;
    }
    if (!guard.shouldHydrateDraft(intentFingerprint)) {
      return;
    }
    const draft = extractSharedIntentDraft(shareIntent);
    setDraftFingerprint(intentFingerprint);
    setSelectedProjectId(null);
    setStatus(null);
    setRetryLocked(false);
    if (draft.kind === "image") {
      setImageFile(draft.file);
      setRawText("");
      setTitle(draft.title);
      setNoteOrCaption(draft.caption);
      setSourceUrl(null);
      return;
    }
    if (draft.kind === "url") {
      setImageFile(null);
      setRawText(draft.url);
      setTitle(draft.title);
      setNoteOrCaption("");
      setSourceUrl(null);
      return;
    }
    if (draft.kind === "passage") {
      setImageFile(null);
      setRawText(draft.text);
      setTitle(draft.sourceTitle);
      setNoteOrCaption("");
      setSourceUrl(draft.sourceUrl);
    }
  }, [
    guard,
    hasShareIntent,
    intentFingerprint,
    pendingResetFingerprint,
    resetShareIntent,
    retryLocked,
    saving,
    shareIntent,
  ]);

  function handleCancel() {
    if (saving) {
      return;
    }
    const { shouldResetIntent } = guard.cancelDraft(
      intentFingerprintRef.current,
    );
    setPendingResetFingerprint(null);
    setDraftFingerprint(null);
    setSelectedProjectId(null);
    setRetryLocked(false);
    if (!shouldResetIntent) {
      return;
    }
    if (hasShareIntentRef.current) {
      resetShareIntent();
    }
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace("/");
    }
  }

  async function handleSave() {
    const currentDraft: SubmittedShareDraft =
      imageFile !== null
        ? {
            kind: "image",
            imagePath: imageFile.path,
            bytes: null,
            title,
            caption: noteOrCaption,
            projectId: selectedProjectId,
          }
        : {
            kind: "text",
            rawText,
            title,
            note: noteOrCaption,
            sourceUrl,
            projectId: selectedProjectId,
          };
    const started = guard.beginSubmit(
      draftFingerprint,
      createClientOpId,
      currentDraft,
    );
    if (!started.ok) {
      return;
    }
    setSaving(true);
    setStatus(null);

    try {
      const currentSession = await getMobileSession();
      const submitted = started.payload;
      let payload: SharedContentPayload;
      if (submitted.kind === "image") {
        const bytes =
          submitted.bytes ??
          (await new File(normalizeLocalFileUri(submitted.imagePath)).bytes());
        if (submitted.bytes === null) {
          guard.cacheActivePayload({ ...submitted, bytes });
        }
        payload = {
          kind: "image",
          bytes,
          title: submitted.title,
          caption: submitted.caption,
          projectId: submitted.projectId,
        };
      } else {
        payload = {
          kind: "text",
          rawText: submitted.rawText,
          title: submitted.title,
          note: submitted.note,
          sourceUrl: submitted.sourceUrl,
          projectId: submitted.projectId,
        };
      }

      const result = await saveSharedContent({
        payload,
        idempotencyKey: started.idempotencyKey,
        store: getMobileSpaceStore(),
        apiBaseUrl: DEFAULT_MOBILE_API_URL,
        authToken: currentSession?.access_token ?? "",
        userId: currentSession?.user.id ?? null,
      });

      const finished = guard.finishSubmit(
        classifySubmitOutcome(result),
        intentFingerprintRef.current,
      );
      if (finished.shouldResetIntent && draftFingerprint !== null) {
        setPendingResetFingerprint(draftFingerprint);
      }
      if (finished.appliesToCurrentIntent || guard.hasPendingRetry()) {
        setStatus({
          ...formatSaveOutcome(result),
          fingerprint: draftFingerprint,
        });
      }
    } catch (err) {
      guard.finishSubmit("failed_retryable", intentFingerprintRef.current);
      setStatus({
        tone: "error",
        text: err instanceof Error ? err.message : "Could not capture share",
        fingerprint: draftFingerprint,
      });
    } finally {
      setRetryLocked(guard.hasPendingRetry());
      setSaving(false);
    }
  }

  const inputStyle = [
    styles.input,
    {
      borderColor: tokens.colors.border,
      backgroundColor: tokens.colors.surface,
      color: tokens.colors.text,
      borderRadius: tokens.radii.small,
    },
  ];
  const inputsLocked = saving || retryLocked;
  const visibleStatus =
    status !== null &&
    (!hasShareIntent || intentFingerprint === status.fingerprint || retryLocked)
      ? status
      : null;
  const isPassage = textClassification?.kind === "passage";
  const modeHint =
    imageFile !== null
      ? "Saves as Image Document"
      : isPassage
        ? "Saves as Standalone Highlight (unverified)"
        : textClassification?.kind === "url"
          ? "Saves as Web Document"
          : "Paste a link or passage";

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.container}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={[styles.hint, { color: tokens.colors.textMuted }]}>
        {modeHint}
      </Text>

      {imageFile !== null ? (
        <View
          style={[
            styles.imageCard,
            {
              borderColor: tokens.colors.border,
              backgroundColor: tokens.colors.surface,
              borderRadius: tokens.radii.medium,
            },
          ]}
        >
          <Image
            source={{ uri: normalizeLocalFileUri(imageFile.path) }}
            style={styles.previewImage}
            resizeMode="contain"
            accessibilityLabel="Shared image preview"
          />
          <Text style={[styles.metaText, { color: tokens.colors.textMuted }]}>
            {imageFile.fileName}
          </Text>
        </View>
      ) : (
        <>
          <Text style={[styles.label, { color: tokens.colors.text }]}>
            Shared link or passage
          </Text>
          <TextInput
            value={rawText}
            onChangeText={setRawText}
            editable={!inputsLocked}
            placeholder="https://example.com/article or quote"
            placeholderTextColor={tokens.colors.textFaint}
            autoCapitalize="none"
            multiline
            accessibilityLabel="Shared link or passage"
            style={[...inputStyle, styles.multilineInput]}
          />
        </>
      )}

      <Text style={[styles.label, { color: tokens.colors.text }]}>
        {isPassage ? "Source title (optional)" : "Title (optional)"}
      </Text>
      <TextInput
        value={title}
        onChangeText={setTitle}
        editable={!inputsLocked}
        placeholder="Title"
        placeholderTextColor={tokens.colors.textFaint}
        accessibilityLabel="Share title"
        style={inputStyle}
      />

      {imageFile !== null || isPassage ? (
        <>
          <Text style={[styles.label, { color: tokens.colors.text }]}>
            {imageFile !== null ? "Caption (optional)" : "Note (optional)"}
          </Text>
          <TextInput
            value={noteOrCaption}
            onChangeText={setNoteOrCaption}
            editable={!inputsLocked}
            placeholder={imageFile !== null ? "Add a caption" : "Add a note"}
            placeholderTextColor={tokens.colors.textFaint}
            multiline
            accessibilityLabel={
              imageFile !== null ? "Image caption" : "Passage note"
            }
            style={[...inputStyle, styles.multilineInput]}
          />
        </>
      ) : null}

      <ShareDestinationPicker
        projects={activeProjects}
        selectedProjectId={selectedProjectId}
        disabled={inputsLocked}
        onSelect={setSelectedProjectId}
      />

      <View style={styles.actionsRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel share"
          disabled={saving}
          onPress={handleCancel}
          style={[
            styles.secondaryButton,
            {
              borderColor: tokens.colors.border,
              backgroundColor: tokens.colors.surface,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text style={[styles.buttonText, { color: tokens.colors.text }]}>
            Cancel
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Save to Almetia"
          disabled={saving}
          style={[
            styles.primaryButton,
            {
              backgroundColor: tokens.colors.accent,
              borderRadius: tokens.radii.small,
              opacity: saving ? 0.6 : 1,
            },
          ]}
          onPress={() => void handleSave()}
        >
          <Text style={[styles.buttonText, { color: tokens.colors.onAccent }]}>
            {saving
              ? "Saving..."
              : retryLocked
                ? "Retry Save"
                : "Save to Almetia"}
          </Text>
        </Pressable>
      </View>

      {visibleStatus !== null ? (
        <Text
          style={[
            styles.status,
            {
              color:
                visibleStatus.tone === "success"
                  ? tokens.colors.success
                  : tokens.colors.danger,
            },
          ]}
        >
          {visibleStatus.text}
        </Text>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  container: { padding: 18, gap: 12 },
  hint: { fontSize: 13 },
  label: { fontSize: 14, fontWeight: "600" },
  input: {
    borderWidth: 1,
    padding: 12,
  },
  multilineInput: {
    minHeight: 72,
    textAlignVertical: "top",
  },
  imageCard: {
    borderWidth: 1,
    padding: 12,
    gap: 8,
    alignItems: "center",
  },
  previewImage: {
    width: "100%",
    height: 200,
  },
  metaText: { fontSize: 12 },
  destinationGroup: { gap: 8 },
  chipsRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  chipText: {
    fontSize: 13,
    fontWeight: "500",
  },
  actionsRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
  },
  secondaryButton: {
    flex: 1,
    borderWidth: 1,
    paddingVertical: 12,
    alignItems: "center",
  },
  primaryButton: {
    flex: 2,
    paddingVertical: 12,
    alignItems: "center",
  },
  buttonText: { fontWeight: "600" },
  status: { fontSize: 13 },
});
