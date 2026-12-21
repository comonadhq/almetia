import type { RemovalAction } from "@almetia/schemas";
import { useState } from "react";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import { removalFromOutbox, removalLabel } from "@/lib/removal-outbox";
import { discardPendingRemoval } from "@/lib/mobile-removal";
import { withAuthorizedMobileSpaceSnapshot } from "@/lib/mobile-space-view";
import { MobileRemovalSheet } from "./MobileRemovalSheet";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  type FailedOutboxEntry,
  getFailedOutboxControlState,
} from "@/lib/failed-outbox";
import { useMobileTheme } from "@/theme/theme-context";

export interface FailedSyncBannerProps {
  readonly items: readonly FailedOutboxEntry[];
  readonly busyId: string | null;
  readonly isSyncing?: boolean;
  readonly onRetry: (id: string) => void;
  readonly onDiscard: (id: string) => void;
}

export function PendingRemovals({
  sessionUserId,
}: {
  sessionUserId: string | null;
}) {
  const { tokens } = useMobileTheme();
  const scope = { sessionUserId, getStore: getMobileSpaceStore };
  const pending = withAuthorizedMobileSpaceSnapshot(
    scope,
    () => [],
    (store, spaceId) =>
      store.listOutbox({ spaceId, status: "queued" }).flatMap((item, index) => {
        const action = removalFromOutbox(item);
        if (!action) return [];
        const source =
          action.kind !== "end_learning"
            ? store.getPendingDeletionTitle(spaceId, item.id, action)
            : action.subject.kind === "highlight"
              ? store.getHighlightById(action.subject.highlightId, spaceId)
                  ?.text
              : store.getNoteById(action.subject.noteId)?.title;
        const title = source?.trim() || "Unavailable item " + (index + 1);
        const included =
          action.kind === "delete_document" && action.includeHighlights
            ? " and Highlights"
            : "";
        return [
          {
            id: item.id,
            label: removalLabel(action) + included,
            title,
            discard: removalLabel(action, "discard") + included,
            canDiscard:
              item.dispatched === 0 &&
              item.attempt_count === 0 &&
              !store.isOutboxInFlight(item.id),
          },
        ];
      }),
  );
  if (!pending.length) return null;
  return (
    <View
      style={[
        styles.banner,
        {
          backgroundColor: tokens.colors.surface,
          borderColor: tokens.colors.border,
          borderRadius: tokens.radii.medium,
        },
      ]}
    >
      <Text style={[styles.heading, { color: tokens.colors.text }]}>
        Pending sync
      </Text>
      {pending.map((item) => (
        <View key={item.id} style={styles.pendingRow}>
          <View style={styles.pendingSource}>
            <Text style={[styles.itemLabel, { color: tokens.colors.text }]}>
              {item.label}
            </Text>
            <Text
              numberOfLines={2}
              style={[styles.itemDetail, { color: tokens.colors.textMuted }]}
            >
              {item.title}
            </Text>
          </View>
          {item.canDiscard ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={item.discard + ", " + item.title}
              onPress={() => discardPendingRemoval(scope, item.id)}
              style={[
                styles.discardButton,
                styles.pendingDiscard,
                {
                  borderColor: tokens.colors.border,
                  borderRadius: tokens.radii.small,
                },
              ]}
            >
              <Text
                style={[styles.discardText, { color: tokens.colors.accent }]}
              >
                Discard
              </Text>
            </Pressable>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function ReviewRemoval({ id, disabled }: { id: string; disabled: boolean }) {
  const { tokens } = useMobileTheme();
  const { session } = useMobileAuth();
  const sessionUserId = session?.user.id ?? null;
  const [choice, setChoice] = useState<RemovalAction | null>(null);
  const action = withAuthorizedMobileSpaceSnapshot(
    { sessionUserId, getStore: getMobileSpaceStore },
    () => null,
    (store, spaceId) => {
      const item = store.getOutboxItem(id);
      return item?.space_id === spaceId && item.status === "failed"
        ? removalFromOutbox(item)
        : null;
    },
  );
  if (!sessionUserId || !action) return null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Review change"
        disabled={disabled}
        style={[
          styles.retryButton,
          {
            backgroundColor: tokens.colors.accent,
            borderRadius: tokens.radii.small,
          },
        ]}
        onPress={() => setChoice(action)}
      >
        <Text style={[styles.retryText, { color: tokens.colors.onAccent }]}>
          Review change
        </Text>
      </Pressable>
      {choice ? (
        <MobileRemovalSheet
          sessionUserId={sessionUserId}
          action={choice}
          replaces={id}
          onClose={() => setChoice(null)}
          onSaved={() => setChoice(null)}
        />
      ) : null}
    </>
  );
}

export function FailedSyncBanner({
  items,
  busyId,
  isSyncing = false,
  onRetry,
  onDiscard,
}: FailedSyncBannerProps) {
  const { tokens } = useMobileTheme();

  if (items.length === 0) {
    return null;
  }

  return (
    <View
      style={[
        styles.banner,
        {
          backgroundColor: tokens.colors.surface,
          borderColor: tokens.colors.danger,
          borderRadius: tokens.radii.medium,
        },
      ]}
    >
      <Text style={[styles.heading, { color: tokens.colors.danger }]}>
        {items.length} failed sync {items.length === 1 ? "change" : "changes"}
      </Text>
      {items.map((item) => {
        const { isRetrying, isDisabled } = getFailedOutboxControlState(
          item.id,
          busyId,
          isSyncing,
        );
        return (
          <View
            key={item.id}
            style={[
              styles.itemCard,
              {
                backgroundColor: tokens.colors.surfaceRaised,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text style={[styles.itemLabel, { color: tokens.colors.text }]}>
              {item.label}
            </Text>
            {item.detail !== null ? (
              <Text
                style={[styles.itemDetail, { color: tokens.colors.textMuted }]}
                numberOfLines={2}
              >
                {item.detail}
              </Text>
            ) : null}
            <Text style={[styles.itemReason, { color: tokens.colors.danger }]}>
              {item.reason}
            </Text>
            <View style={styles.actions}>
              {item.kind === "removal.confirm" ? (
                <ReviewRemoval id={item.id} disabled={isDisabled} />
              ) : null}
              {item.retryable ? (
                <Pressable
                  accessibilityRole="button"
                  style={[
                    styles.retryButton,
                    {
                      backgroundColor: tokens.colors.accent,
                      borderRadius: tokens.radii.small,
                    },
                    isDisabled && styles.disabledButton,
                  ]}
                  disabled={isDisabled}
                  onPress={() => onRetry(item.id)}
                >
                  <Text
                    style={[
                      styles.retryText,
                      { color: tokens.colors.onAccent },
                    ]}
                  >
                    {isRetrying ? "Retrying..." : "Retry"}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                style={[
                  styles.discardButton,
                  {
                    backgroundColor: tokens.colors.surface,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.small,
                  },
                  isDisabled && styles.disabledButton,
                ]}
                disabled={isDisabled}
                onPress={() => onDiscard(item.id)}
              >
                <Text
                  style={[styles.discardText, { color: tokens.colors.danger }]}
                >
                  Discard
                </Text>
              </Pressable>
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    borderWidth: 1,
    padding: 12,
    gap: 10,
    marginBottom: 12,
  },
  heading: {
    fontSize: 14,
    fontWeight: "600",
  },
  pendingRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  pendingSource: { flex: 1, gap: 2 },
  pendingDiscard: { minHeight: 44, justifyContent: "center" },
  itemCard: {
    borderWidth: 1,
    padding: 10,
    gap: 4,
  },
  itemLabel: {
    fontSize: 13,
    fontWeight: "600",
  },
  itemDetail: {
    fontSize: 12,
  },
  itemReason: {
    fontSize: 12,
  },
  actions: {
    flexDirection: "row",
    gap: 8,
    marginTop: 6,
  },
  retryButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  retryText: {
    fontSize: 12,
    fontWeight: "600",
  },
  discardButton: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  discardText: {
    fontSize: 12,
    fontWeight: "600",
  },
  disabledButton: {
    opacity: 0.6,
  },
});
