import {
  RemovalPreviewSchema,
  type RemovalAction,
  type RemovalCounts,
} from "@almetia/schemas";
import {
  createClientOpId,
  type LocalLearningEnrolmentRow,
} from "@almetia/sqlite-sync";
import { useEffect, useRef, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import {
  applyHighlightAction,
  type HighlightActionPlan,
} from "@/lib/mobile-highlight-actions";
import { DEFAULT_MOBILE_API_URL } from "@/lib/auth/supabase";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  type MobileRemovalDecision,
  planRemoval,
  queueRemoval,
  readRemoval,
} from "@/lib/mobile-removal";
import { removalLabel } from "@/lib/removal-outbox";
import { resolveAuthorizedMobileSpaceId } from "@/lib/mobile-space-view";
import {
  resolveModalAnimationType,
  useReducedMotion,
} from "@/lib/use-reduced-motion";
import { useMobileTheme } from "@/theme/theme-context";

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function impactText(action: RemovalAction, counts: RemovalCounts) {
  const passages = plural(counts.highlightCount, "Highlight");
  const cards = plural(counts.cardCount, "card");
  switch (action.kind) {
    case "end_learning":
      return `Retire ${cards}. Keep the text, pins and review history. New practice starts with a fresh schedule.`;
    case "delete_document":
      if (!counts.highlightCount) return "This Document has no Highlights.";
      if (action.includeHighlights)
        return `Delete ${passages} and retire ${cards}.`;
      return `Keep ${passages} as ${counts.highlightCount === 1 ? "a standalone passage" : "standalone passages"}. Keep ${cards}.`;
    case "delete_note":
    case "delete_highlight":
      return `Remove this item from your library and Projects. Retire ${cards}. Other Notes keep their text.`;
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

interface RemovalSheetProps {
  readonly action: RemovalAction;
  readonly sessionUserId: string;
  readonly draft?:
    Extract<HighlightActionPlan, { kind: "delete_highlight" }> | undefined;
  readonly replaces?: string;
  readonly enrolment?: LocalLearningEnrolmentRow;
  readonly onClose: () => void;
  readonly onSaved: (id: string, status: "queued" | "review") => void;
}

export function MobileRemovalSheet({
  action,
  sessionUserId,
  replaces,
  enrolment,
  draft,
  onClose,
  onSaved,
}: RemovalSheetProps) {
  const { session } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const { colors } = tokens;
  const reduce = useReducedMotion();
  const [initial] = useState(() => {
    const scope = { sessionUserId, getStore: getMobileSpaceStore };
    const target =
      action.kind === "delete_document"
        ? { ...action, includeHighlights: false }
        : action;
    const clientOpId = createClientOpId();
    const owner = resolveAuthorizedMobileSpaceId(scope);
    const read =
      replaces || draft
        ? null
        : readRemoval(scope, { action: target, clientOpId });
    const stale =
      enrolment &&
      (enrolment.space_id !== owner ||
        !read?.ok ||
        !read.value.rows?.some(
          (row) =>
            row.kind === "enrolment" &&
            row.id === enrolment.id &&
            row.syncSeq === enrolment.sync_seq,
        ));
    return { owner, sessionUserId, clientOpId, target, read, stale };
  });
  const [target, setTarget] = useState(initial.target);
  const [selection, setSelection] = useState<MobileRemovalDecision | null>(
    () => (initial.read?.ok ? planRemoval(initial.read.value) : null),
  );
  const [error, setError] = useState(
    initial.read && !initial.read.ok ? initial.read.error.message : null,
  );
  const [busy, setBusy] = useState(false);
  const committed = useRef(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const scope = { sessionUserId, getStore: getMobileSpaceStore };
  const label = removalLabel(target);
  const available =
    !initial.stale &&
    !!initial.owner &&
    initial.sessionUserId === sessionUserId &&
    initial.owner === resolveAuthorizedMobileSpaceId(scope);

  async function preview(next: RemovalAction) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    setSelection(null);
    try {
      if (
        !session ||
        session.user.id !== sessionUserId ||
        initial.owner !== resolveAuthorizedMobileSpaceId(scope)
      ) {
        setError("Open the original Space to continue.");
        return;
      }
      const response = await fetch(
        DEFAULT_MOBILE_API_URL + "/v1/removal/preview",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${session.access_token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: next }),
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(
          response.status === 404
            ? "This item is no longer available."
            : "Could not check the selection. Sync and try again.",
        );
        return;
      }
      const fresh = RemovalPreviewSchema.parse(await response.json());
      if (controller.signal.aborted) return;
      const read = readRemoval(scope, {
        action: next,
        clientOpId: initial.clientOpId,
        preview: fresh,
        ...(replaces ? { replaces } : {}),
      });
      if (!read.ok || read.value.spaceId !== initial.owner) {
        setError(
          "The selection changed. Close this window and check the source.",
        );
        return;
      }
      setSelection(planRemoval(read.value));
    } catch {
      if (!controller.signal.aborted)
        setError("Connect to Almetia to check this selection.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function toggle() {
    if (target.kind !== "delete_document" || !selection) return;
    const next = { ...target, includeHighlights: !target.includeHighlights };
    setTarget(next);
    if (selection.preview) void preview(next);
    else setSelection({ ...selection, action: next });
  }

  async function confirmDraft() {
    if (!draft || committed.current || !available) return;
    committed.current = true;
    const result = await applyHighlightAction(scope, draft);
    if (!result.ok) {
      committed.current = false;
      setError(result.error.message);
      return;
    }
    onSaved(draft.clientOpId, "queued");
  }

  function confirm() {
    if (!selection || committed.current || !available) return;
    committed.current = true;
    const result = queueRemoval(scope, selection);
    if (!result.ok) {
      committed.current = false;
      if (result.error.kind !== "storage_error") {
        setSelection(null);
        setTarget(initial.target);
      }
      setError(result.error.message);
      return;
    }
    onSaved(result.value.clientOpId, result.value.kind);
  }

  const destructive = target.kind !== "end_learning";
  const ready = !!selection?.basis || !!draft;
  const confirmLabel = ready ? "Confirm " + label : "Review after sync";
  return (
    <Modal
      transparent
      visible
      animationType={resolveModalAnimationType(reduce)}
      onRequestClose={onClose}
    >
      <View style={[styles.scrim, { backgroundColor: colors.scrim }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss removal"
          style={StyleSheet.absoluteFill}
          onPress={onClose}
        />
        <View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: colors.surface,
              borderRadius: tokens.radii.medium,
            },
          ]}
        >
          <Text
            accessibilityRole="header"
            style={[styles.title, { color: colors.text }]}
          >
            {label}
          </Text>
          <ScrollView
            style={styles.body}
            contentContainerStyle={styles.content}
          >
            {!available ? (
              <Text style={{ color: colors.text }}>
                {initial.stale
                  ? "Practice changed. Open the current question again."
                  : "Open the original Space to continue."}
              </Text>
            ) : draft ? (
              <>
                <Text
                  style={[styles.source, { color: colors.text }]}
                  numberOfLines={4}
                >
                  {draft.target.text}
                </Text>
                <Text style={[styles.text, { color: colors.textMuted }]}>
                  Delete this new passage after sync. Keep any matching passage
                  already in your library.
                </Text>
              </>
            ) : selection ? (
              <>
                <Text
                  style={[styles.source, { color: colors.text }]}
                  numberOfLines={4}
                >
                  {selection.title}
                </Text>
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.text, { color: colors.textMuted }]}
                >
                  {ready
                    ? impactText(target, selection.counts)
                    : "Sync to see everything this change affects. You will confirm it separately."}
                </Text>
                {target.kind === "delete_document" &&
                selection.counts.highlightCount > 0 &&
                ready ? (
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityLabel="Also delete Highlights"
                    accessibilityState={{ checked: target.includeHighlights }}
                    onPress={toggle}
                    style={styles.option}
                  >
                    <View
                      style={[
                        styles.check,
                        {
                          borderColor: colors.border,
                          backgroundColor: target.includeHighlights
                            ? colors.danger
                            : colors.surfaceRaised,
                        },
                      ]}
                    >
                      <Text style={{ color: colors.onAccent }}>
                        {target.includeHighlights ? "✓" : ""}
                      </Text>
                    </View>
                    <Text style={[styles.text, { color: colors.text }]}>
                      Also delete Highlights
                    </Text>
                  </Pressable>
                ) : null}
                {ready ? (
                  <Text style={{ color: colors.textMuted }}>
                    Pending until sync. If the selection changes, Almetia will
                    ask again.
                  </Text>
                ) : null}
              </>
            ) : (
              <Text style={[styles.text, { color: colors.textMuted }]}>
                {busy
                  ? "Checking the current selection…"
                  : "Check the current source and counts before you confirm."}
              </Text>
            )}
            {error ? (
              <Text accessibilityRole="alert" style={{ color: colors.danger }}>
                {error}
              </Text>
            ) : null}
          </ScrollView>
          <View style={styles.buttons}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel removal"
              onPress={onClose}
              style={styles.button}
            >
              <Text style={[styles.action, { color: colors.text }]}>
                Cancel
              </Text>
            </Pressable>
            {available ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  selection || draft ? confirmLabel : "Check current details"
                }
                disabled={busy}
                accessibilityState={{ disabled: busy }}
                onPress={
                  draft
                    ? () => void confirmDraft()
                    : selection
                      ? confirm
                      : () => void preview(target)
                }
                style={[
                  styles.button,
                  {
                    backgroundColor:
                      ready && destructive ? colors.danger : colors.accent,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <Text style={[styles.action, { color: colors.onAccent }]}>
                  {selection || draft
                    ? ready
                      ? label
                      : confirmLabel
                    : "Check current details"}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
}
const styles = StyleSheet.create({
  scrim: {
    flex: 1,
    justifyContent: "flex-end",
    alignItems: "center",
    padding: 16,
    paddingBottom: 32,
  },
  sheet: {
    width: "100%",
    maxWidth: 520,
    maxHeight: "90%",
    padding: 20,
    gap: 14,
  },
  title: { fontSize: 20, fontWeight: "600" },
  body: { flexShrink: 1 },
  content: { gap: 12 },
  source: { fontSize: 17, fontWeight: "500" },
  text: { fontSize: 16, flexShrink: 1 },
  option: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    gap: 10,
  },
  check: {
    borderRadius: 5,
    borderWidth: 1,
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  buttons: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 8,
  },
  button: {
    minHeight: 46,
    paddingVertical: 12,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 1,
  },
  action: { fontWeight: "600", fontSize: 16 },
});
