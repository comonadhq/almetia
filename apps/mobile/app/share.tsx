import { createClientOpId } from "@almetia/sqlite-sync";
import * as Crypto from "expo-crypto";
import { File } from "expo-file-system";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useShareIntentContext } from "expo-share-intent";
import {
  useEffect,
  useEffectEvent,
  useReducer,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
import { getExpoShareKeyStore, getMobileSpaceStore } from "@/lib/local-db";
import {
  resolveAuthorizedMobileSpaceId,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import {
  describeReadingState,
  type ReadingStatusState,
} from "@/lib/reading-states";
import { readShareImage } from "@/lib/share-queue";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";
import {
  type SaveSharedContentResult,
  canRetryCapture,
  canResumeShareDraft,
  type ShareCaptureEvent,
  retryCaptureEvent,
  takeInboxNotice,
  waitForCaptureDocument,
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

const storage = getExpoShareKeyStore();

interface ShareReceipt {
  readonly spaceId: string;
  readonly key: string;
  readonly eventId?: string;
  readonly documentId?: string;
  readonly canRead: boolean;
  readonly resolvedToInbox: boolean;
}

interface ShareStatusBanner {
  readonly state: ReadingStatusState;
  readonly text: string;
  readonly receipt?: ShareReceipt;
}

interface ScopedShareStatusBanner extends ShareStatusBanner {
  readonly fingerprint: string | null;
  readonly spaceId: string | null;
}

type SubmittedShareDraft =
  | {
      readonly kind: "image";
      readonly file: ShareIntentImageFile;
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

function authorizedSpace(userId: string | null) {
  return resolveAuthorizedMobileSpaceId({
    sessionUserId: userId,
    getStore: getMobileSpaceStore,
  });
}

function formatSaveOutcome(
  result: SaveSharedContentResult,
  key: string,
  spaceId: string,
): ShareStatusBanner {
  switch (result.mode) {
    case "uploaded":
    case "queued_offline": {
      const uploaded = result.mode === "uploaded";
      const canRead = result.contentKind !== "passage";
      const receipt: ShareReceipt = {
        key,
        spaceId,
        canRead,
        ...(uploaded && result.captureEventId
          ? { eventId: result.captureEventId }
          : {}),
        ...(uploaded && canRead && result.entityId
          ? { documentId: result.entityId }
          : {}),
        resolvedToInbox: uploaded && result.resolvedToInbox === true,
      };
      return uploaded
        ? { state: "synced", text: "Saved " + result.label, receipt }
        : { state: "queued", text: "Saved offline. Waiting to sync.", receipt };
    }
    case "sign_in_required":
    case "billing_required":
    case "space_switch_required":
    case "failed_retryable":
    case "failed_terminal":
      return { state: "failed", text: result.reason };
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}

function CaptureBanner({ state, text }: ShareStatusBanner) {
  const { scheme } = useMobileTheme();
  const description = describeReadingState(state, { scheme, detail: text });
  return (
    <Text
      accessibilityRole={description.accessibilityRole}
      accessibilityLiveRegion={description.accessibilityLiveRegion}
      style={[
        styles.status,
        {
          color: description.textColor,
          backgroundColor: description.backgroundColor,
        },
      ]}
    >
      {description.defaultMessage}
    </Text>
  );
}

function CaptureAction({
  label,
  onPress,
  disabled = false,
}: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  const { tokens } = useMobileTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.chip,
        { borderColor: tokens.colors.border, borderRadius: tokens.radii.small },
      ]}
    >
      <Text
        style={[
          styles.buttonText,
          { color: disabled ? tokens.colors.textMuted : tokens.colors.accent },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function CaptureRetry({
  event,
  userId,
}: {
  readonly event: ShareCaptureEvent & {
    readonly created_at: string;
    readonly error_message: string | null;
  };
  readonly userId: string;
}) {
  const [message, setMessage] = useState<ShareStatusBanner | null>(null);
  const busy = useRef(false);
  const allowed = canRetryCapture(event);
  const when = new Date(event.created_at).toLocaleString();
  async function retry() {
    if (busy.current || allowed === false) return;
    busy.current = true;
    setMessage({ state: "loading", text: "Retrying capture..." });
    try {
      const session = await getMobileSession();
      if (
        session?.user.id !== userId ||
        authorizedSpace(userId) !== event.space_id
      )
        return;
      const updated = await retryCaptureEvent(event, {
        spaceId: event.space_id,
        authToken: session.access_token,
        apiBaseUrl: DEFAULT_MOBILE_API_URL,
      });
      if (updated === null || authorizedSpace(userId) !== event.space_id)
        return;
      setMessage({ state: "queued", text: "Retry submitted." });
      await syncActiveMobileSpace({ expectedUserId: userId });
    } catch (error) {
      setMessage({
        state: "failed",
        text:
          error instanceof Error
            ? error.message
            : "Could not retry this capture.",
      });
    } finally {
      busy.current = false;
    }
  }
  return (
    <View style={styles.destinationGroup}>
      <CaptureBanner
        {...(message ?? {
          state: "failed",
          text:
            "Capture from " +
            when +
            ". " +
            (allowed
              ? (event.error_message ?? "Capture failed.")
              : "Capture failed. No retries remain."),
        })}
      />
      <CaptureAction
        label="Retry capture"
        disabled={
          allowed === false ||
          message?.state === "loading" ||
          message?.state === "queued"
        }
        onPress={() => void retry()}
      />
    </View>
  );
}

function ReadNow({
  receipt,
  userId,
}: {
  readonly receipt: ShareReceipt;
  readonly userId: string;
}) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "waiting" | "timeout">("idle");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function open() {
    if (pending.current !== null || authorizedSpace(userId) !== receipt.spaceId)
      return;
    const controller = new AbortController();
    pending.current = controller;
    setState("waiting");
    let refresh: Promise<unknown> | null = null;
    let attempts = 0;
    const id = await waitForCaptureDocument({
      documentId: receipt.documentId ?? null,
      signal: controller.signal,
      poll() {
        if (authorizedSpace(userId) !== receipt.spaceId) {
          controller.abort();
          return null;
        }
        const row = getMobileSpaceStore()
          .listCaptureEvents()
          .find(
            (entry) =>
              entry.space_id === receipt.spaceId &&
              entry.idempotency_key === receipt.key &&
              (receipt.eventId === undefined || entry.id === receipt.eventId),
          );
        if (row?.result_document_id) return row.result_document_id;
        if (attempts++ % 4 === 0 && refresh === null) {
          refresh = syncActiveMobileSpace({ expectedUserId: userId })
            .catch(() => {
              if (pending.current === controller) {
                controller.abort();
                pending.current = null;
                setState("timeout");
              }
            })
            .finally(() => {
              refresh = null;
            });
        }
        return null;
      },
    });
    if (
      controller.signal.aborted ||
      authorizedSpace(userId) !== receipt.spaceId
    )
      return;
    pending.current = null;
    controller.abort();
    if (id === null) {
      setState("timeout");
      return;
    }
    router.replace(`/document/${id}`);
  }
  if (state === "waiting")
    return (
      <View style={styles.destinationGroup}>
        <CaptureBanner state="loading" text="Waiting for the Document..." />
        <CaptureAction
          label="Cancel wait"
          onPress={() => {
            pending.current?.abort();
            pending.current = null;
            setState("idle");
          }}
        />
      </View>
    );
  return (
    <View style={styles.destinationGroup}>
      {state === "timeout" ? (
        <CaptureBanner
          state="queued"
          text="Still processing. Check Inbox later."
        />
      ) : null}
      <CaptureAction label="Read now" onPress={() => void open()} />
    </View>
  );
}

function CaptureUpdates({
  userId,
  spaceId,
  receipt,
}: {
  readonly userId: string;
  readonly spaceId: string;
  readonly receipt: ShareReceipt | undefined;
}) {
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => subscribeMobileSpaceView(refresh), []);
  const events = useMemo(() => {
    void revision;
    return authorizedSpace(userId) === spaceId
      ? getMobileSpaceStore()
          .listCaptureEvents()
          .filter((event) => event.space_id === spaceId)
      : [];
  }, [revision, spaceId, userId]);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    const candidates =
      receipt?.eventId && receipt.resolvedToInbox
        ? [{ id: receipt.eventId, resolved_to_inbox: 1 }, ...events]
        : events;
    for (const event of candidates) {
      const next = takeInboxNotice(event, storage);
      if (next !== null) {
        setNotice(next);
        break;
      }
    }
  }, [events, receipt]);
  return (
    <>
      {notice ? <CaptureBanner state="synced" text={notice} /> : null}
      {receipt?.canRead ? (
        <ReadNow key={receipt.key} receipt={receipt} userId={userId} />
      ) : null}
      {events
        .filter((event) => event.state === "failed")
        .map((event) => (
          <CaptureRetry
            key={event.id + ":" + event.retry_count}
            event={event}
            userId={userId}
          />
        ))}
    </>
  );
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

interface HeldDraft {
  readonly payload: SubmittedShareDraft;
  readonly userId: string | null;
  readonly spaceId: string | null;
}

function useShareForm() {
  const { session } = useMobileAuth();
  const router = useRouter();
  const userId = session?.user.id ?? null;
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  useEffect(() => subscribeMobileSpaceView(refresh), []);
  const spaceId = authorizedSpace(userId);
  const [held, setHeld] = useState<HeldDraft | null>(null);
  const busy = useRef(false);
  const params = useLocalSearchParams<{ url?: string }>();
  const { hasShareIntent, shareIntent, resetShareIntent } =
    useShareIntentContext();

  const [guard] = useState(() =>
    createShareIntentGuard<SubmittedShareDraft>(storage),
  );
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
  const activeProjects = useMemo(() => {
    void revision;
    return spaceId === null
      ? []
      : getMobileSpaceStore()
          .listProjects()
          .filter(
            (project) =>
              project.status === "active" && project.name.trim().length > 0,
          );
  }, [spaceId, revision]);
  const textClassification = useMemo(
    () => (imageFile === null ? classifySharedText(rawText) : null),
    [imageFile, rawText],
  );

  useEffect(() => {
    if (held !== null || saving) return;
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
    held,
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
    setHeld(null);
    const pendingFingerprint = draftFingerprint;
    const pendingSpaceId = spaceId;
    const { shouldResetIntent } = guard.cancelDraft(
      intentFingerprintRef.current,
    );
    if (pendingFingerprint !== null && pendingSpaceId !== null) {
      void Crypto.digestStringAsync(
        Crypto.CryptoDigestAlgorithm.SHA256,
        pendingFingerprint,
      )
        .then((digest) => {
          guard.clearPendingRecord(pendingSpaceId, digest);
        })
        .catch(() => undefined);
    }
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

  function handleSave() {
    const projectId =
      activeProjects.find((project) => project.id === selectedProjectId)?.id ??
      null;
    const currentDraft: SubmittedShareDraft =
      imageFile !== null
        ? {
            kind: "image",
            file: imageFile,
            bytes: null,
            title,
            caption: noteOrCaption,
            projectId,
          }
        : {
            kind: "text",
            rawText,
            title,
            note: noteOrCaption,
            sourceUrl,
            projectId,
          };
    if (held !== null || spaceId === null || userId === null) {
      setHeld(held ?? { payload: currentDraft, userId, spaceId });
      if (userId === null) router.push("/login");
      else
        void syncActiveMobileSpace({
          expectedUserId: userId,
          confirmPendingChanges: confirmPendingSpaceSwitchChanges,
        }).catch((error: unknown) =>
          setStatus({
            state: "offline",
            text:
              error instanceof Error
                ? error.message
                : "Connect to verify your Space.",
            fingerprint: draftFingerprint,
            spaceId,
          }),
        );
      return;
    }
    void submit(currentDraft, userId, spaceId);
  }

  const resume = useEffectEvent(
    (draft: HeldDraft, owner: string, space: string) => {
      setHeld(null);
      void submit(draft.payload, owner, space);
    },
  );
  useEffect(() => {
    if (
      held !== null &&
      userId !== null &&
      spaceId !== null &&
      canResumeShareDraft(held, userId, spaceId)
    )
      resume(held, userId, spaceId);
  }, [held, userId, spaceId]);

  async function submit(
    currentDraft: SubmittedShareDraft,
    owner: string,
    space: string,
  ) {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setStatus(null);
    try {
      const digest =
        draftFingerprint === null
          ? null
          : await Crypto.digestStringAsync(
              Crypto.CryptoDigestAlgorithm.SHA256,
              draftFingerprint,
            );
      const currentSession = await getMobileSession();
      if (
        currentSession?.user.id !== owner ||
        authorizedSpace(owner) !== space
      ) {
        setStatus({
          state: "failed",
          text: "Verify your Space and try again.",
          spaceId: space,
          fingerprint: draftFingerprint,
        });
        return;
      }
      const started = guard.beginSubmit(
        draftFingerprint,
        createClientOpId,
        currentDraft,
        space,
        digest,
      );
      if (started.ok === false) {
        if (started.reason === "different_space")
          setStatus({
            state: "failed",
            text: "Return to the original Space to retry this save.",
            spaceId: space,
            fingerprint: draftFingerprint,
          });
        return;
      }
      const submitted = started.payload;
      const payload =
        submitted.kind === "image" ? await prepareImage(submitted) : submitted;
      const result = await saveSharedContent({
        payload,
        idempotencyKey: started.idempotencyKey,
        store: getMobileSpaceStore(),
        apiBaseUrl: DEFAULT_MOBILE_API_URL,
        authToken: currentSession.access_token,
        userId: owner,
        spaceId: space,
        verifyAuthorizedSpace: () => authorizedSpace(owner),
      });
      if (
        result.mode === "space_switch_required" &&
        authorizedSpace(owner) === null
      ) {
        setHeld({ payload: submitted, userId: owner, spaceId: space });
      }
      const succeeded =
        (result.mode === "uploaded" || result.mode === "queued_offline") &&
        authorizedSpace(owner) === space;
      const finished = guard.finishSubmit(
        succeeded
          ? "succeeded"
          : result.mode === "failed_terminal"
            ? "failed_terminal"
            : "failed_retryable",
        intentFingerprintRef.current,
      );
      if (finished.shouldResetIntent && draftFingerprint !== null)
        setPendingResetFingerprint(draftFingerprint);
      if (finished.appliesToCurrentIntent || guard.hasPendingRetry()) {
        setStatus({
          ...formatSaveOutcome(result, started.idempotencyKey, space),
          fingerprint: draftFingerprint,
          spaceId: space,
        });
      }
      if (result.mode === "uploaded" && authorizedSpace(owner) === space) {
        void syncActiveMobileSpace({
          expectedUserId: owner,
          confirmPendingChanges: confirmPendingSpaceSwitchChanges,
        }).catch(() => undefined);
      }
    } catch (err) {
      guard.finishSubmit("failed_retryable", intentFingerprintRef.current);
      setStatus({
        state: "failed",
        text: err instanceof Error ? err.message : "Could not capture share",
        fingerprint: draftFingerprint,
        spaceId: space,
      });
    } finally {
      busy.current = false;
      setRetryLocked(guard.hasPendingRetry());
      setSaving(false);
    }
  }

  async function prepareImage(
    submitted: Extract<SubmittedShareDraft, { kind: "image" }>,
  ) {
    const bytes =
      submitted.bytes ??
      (await readShareImage(submitted.file, (uri) => new File(uri).bytes()));
    guard.cacheActivePayload({ ...submitted, bytes });
    return { ...submitted, bytes };
  }

  const visibleStatus =
    status?.spaceId === spaceId &&
    (hasShareIntent === false ||
      intentFingerprint === status.fingerprint ||
      retryLocked)
      ? status
      : null;
  return {
    visibleStatus,
    held,
    userId,
    spaceId,
    rawText,
    title,
    noteOrCaption,
    imageFile,
    selectedProjectId,
    saving,
    retryLocked,
    activeProjects,
    textClassification,
    setRawText,
    setTitle,
    setNoteOrCaption,
    setSelectedProjectId,
    handleSave,
    handleCancel,
  };
}

type ShareForm = ReturnType<typeof useShareForm>;

function saveLabel(form: ShareForm) {
  if (form.saving) return "Saving...";
  if (form.held) return form.userId === null ? "Sign in" : "Verify Space";
  return form.retryLocked ? "Retry Save" : "Save to Almetia";
}

function captureFeedback(form: ShareForm): ShareStatusBanner | null {
  if (form.saving) return { state: "loading", text: "Saving..." };
  if (form.visibleStatus) return form.visibleStatus;
  if (form.held)
    return {
      state: "offline",
      text: "Draft held here. Saving will resume when your Space is verified.",
    };
  return form.textClassification?.kind === "empty"
    ? { state: "empty", text: "Enter a link or passage to save." }
    : null;
}

function shareHint(form: ShareForm) {
  if (form.imageFile) return "Saves as Image Document";
  if (form.textClassification?.kind === "passage")
    return "Saves as Standalone Highlight (unverified)";
  if (form.textClassification?.kind === "url") return "Saves as Web Document";
  return "Paste a link or passage";
}

function ShareActions({ form }: { readonly form: ShareForm }) {
  const { tokens } = useMobileTheme();
  const { saving, userId, spaceId, handleCancel, handleSave, visibleStatus } =
    form;
  const banner = captureFeedback(form);
  const label = saveLabel(form);
  return (
    <>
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
          accessibilityLabel={label}
          disabled={saving}
          style={[
            styles.primaryButton,
            {
              backgroundColor: tokens.colors.accent,
              borderRadius: tokens.radii.small,
              opacity: saving ? 0.6 : 1,
            },
          ]}
          onPress={handleSave}
        >
          <Text style={[styles.buttonText, { color: tokens.colors.onAccent }]}>
            {label}
          </Text>
        </Pressable>
      </View>
      {banner ? <CaptureBanner {...banner} /> : null}
      {userId !== null && spaceId !== null ? (
        <CaptureUpdates
          key={spaceId}
          userId={userId}
          spaceId={spaceId}
          receipt={visibleStatus?.receipt}
        />
      ) : null}
    </>
  );
}

export default function ShareExtensionScreen() {
  const form = useShareForm();
  const { tokens } = useMobileTheme();
  const {
    held,
    rawText,
    title,
    noteOrCaption,
    imageFile,
    selectedProjectId,
    saving,
    retryLocked,
    activeProjects,
    textClassification,
    setRawText,
    setTitle,
    setNoteOrCaption,
    setSelectedProjectId,
  } = form;
  const inputStyle = [
    styles.input,
    {
      borderColor: tokens.colors.border,
      backgroundColor: tokens.colors.surface,
      color: tokens.colors.text,
      borderRadius: tokens.radii.small,
    },
  ];
  const inputsLocked = saving || retryLocked || held !== null;
  const isPassage = textClassification?.kind === "passage";
  const modeHint = shareHint(form);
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

      <ShareActions form={form} />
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
