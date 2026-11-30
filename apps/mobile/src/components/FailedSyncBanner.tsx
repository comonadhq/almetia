import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  type FailedOutboxEntry,
  getFailedOutboxControlState,
} from "@/lib/failed-outbox";

export interface FailedSyncBannerProps {
  readonly items: readonly FailedOutboxEntry[];
  readonly busyId: string | null;
  readonly isSyncing?: boolean;
  readonly onRetry: (id: string) => void;
  readonly onDiscard: (id: string) => void;
}

export function FailedSyncBanner({
  items,
  busyId,
  isSyncing = false,
  onRetry,
  onDiscard,
}: FailedSyncBannerProps) {
  if (items.length === 0) {
    return null;
  }

  return (
    <View style={styles.banner}>
      <Text style={styles.heading}>
        {items.length} failed sync {items.length === 1 ? "change" : "changes"}
      </Text>
      {items.map((item) => {
        const { isRetrying, isDisabled } = getFailedOutboxControlState(
          item.id,
          busyId,
          isSyncing,
        );
        return (
          <View key={item.id} style={styles.itemCard}>
            <Text style={styles.itemLabel}>{item.label}</Text>
            {item.detail !== null ? (
              <Text style={styles.itemDetail} numberOfLines={2}>
                {item.detail}
              </Text>
            ) : null}
            <Text style={styles.itemReason}>{item.reason}</Text>
            <View style={styles.actions}>
              <Pressable
                style={[
                  styles.retryButton,
                  isDisabled && styles.disabledButton,
                ]}
                disabled={isDisabled}
                onPress={() => onRetry(item.id)}
              >
                <Text style={styles.retryText}>
                  {isRetrying ? "Retrying..." : "Retry"}
                </Text>
              </Pressable>
              <Pressable
                style={[
                  styles.discardButton,
                  isDisabled && styles.disabledButton,
                ]}
                disabled={isDisabled}
                onPress={() => onDiscard(item.id)}
              >
                <Text style={styles.discardText}>Discard</Text>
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
    backgroundColor: "#fef2f2",
    borderColor: "#fecaca",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 10,
    marginBottom: 12,
  },
  heading: {
    fontSize: 14,
    fontWeight: "600",
    color: "#991b1b",
  },
  itemCard: {
    backgroundColor: "#ffffff",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#fecaca",
    padding: 10,
    gap: 4,
  },
  itemLabel: {
    fontSize: 13,
    fontWeight: "600",
    color: "#1a1c1e",
  },
  itemDetail: {
    fontSize: 12,
    color: "#5f6368",
  },
  itemReason: {
    fontSize: 12,
    color: "#991b1b",
  },
  actions: {
    flexDirection: "row",
    gap: 8,
    marginTop: 6,
  },
  retryButton: {
    backgroundColor: "#1d5b79",
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  retryText: {
    fontSize: 12,
    fontWeight: "600",
    color: "#ffffff",
  },
  discardButton: {
    backgroundColor: "#faf8f4",
    borderWidth: 1,
    borderColor: "#e4ded2",
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  discardText: {
    fontSize: 12,
    fontWeight: "600",
    color: "#991b1b",
  },
  disabledButton: {
    opacity: 0.6,
  },
});
