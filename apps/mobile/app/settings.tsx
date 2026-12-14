import { Link, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import { createExpoMediaFileBackend } from "@/lib/mobile-media-fs";
import {
  applyReading,
  readVerifiedOfflineCacheSnapshot,
  type VerifiedOfflineCacheSnapshot,
} from "@/lib/mobile-space-view";
import { describeReadingState } from "@/lib/reading-states";
import { useMobileTheme } from "@/theme/theme-context";
import type { MobileThemePreference } from "@/theme/theme-preference";
import { SegmentedPicker } from "@/ui/native/controls";

const THEME_OPTIONS: readonly {
  readonly value: MobileThemePreference;
  readonly label: string;
}[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function MobileSettingsScreen() {
  const { session, userEmail } = useMobileAuth();
  const { preference, scheme, tokens, setPreference } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const [snapshot, setSnapshot] = useState<VerifiedOfflineCacheSnapshot>(() =>
    readVerifiedOfflineCacheSnapshot({
      sessionUserId,
      getStore: getMobileSpaceStore,
    }),
  );
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  const [busyCache, setBusyCache] = useState(false);

  const refreshCache = useCallback(() => {
    setSnapshot(
      readVerifiedOfflineCacheSnapshot({
        sessionUserId,
        getStore: getMobileSpaceStore,
      }),
    );
  }, [sessionUserId]);

  useFocusEffect(
    useCallback(() => {
      refreshCache();
    }, [refreshCache]),
  );

  const handleClearUnpinned = useCallback(async () => {
    if (sessionUserId === null) {
      return;
    }
    setBusyCache(true);
    setCacheNotice(null);
    try {
      const result = await applyReading({
        kind: "clear_unpinned_cache",
        sessionUserId,
        getStore: getMobileSpaceStore,
        fileBackend: createExpoMediaFileBackend(),
      });
      refreshCache();
      if (!result.ok) {
        setCacheNotice(result.error.reason);
      } else {
        const evictedCount = result.value.evictedCount ?? 0;
        setCacheNotice(
          evictedCount > 0
            ? `Cleared ${String(evictedCount)} unpinned cached Document(s).`
            : "No evictable read unpinned cache entries found.",
        );
      }
    } finally {
      setBusyCache(false);
    }
  }, [refreshCache, sessionUserId]);

  const handleUnpin = useCallback(
    async (documentId: string) => {
      if (sessionUserId === null) {
        return;
      }
      setBusyCache(true);
      setCacheNotice(null);
      try {
        const result = await applyReading({
          kind: "unpin_offline",
          documentId,
          sessionUserId,
          getStore: getMobileSpaceStore,
          fileBackend: createExpoMediaFileBackend(),
        });
        refreshCache();
        setCacheNotice(
          result.ok ? "Removed offline pin." : result.error.reason,
        );
      } finally {
        setBusyCache(false);
      }
    },
    [refreshCache, sessionUserId],
  );

  const cacheStateBadge = describeReadingState(
    snapshot.breakdown.autoCachePaused ? "offline" : "synced",
    {
      scheme,
      detail: snapshot.breakdown.autoCachePaused
        ? "Auto-caching paused until space frees under 500 MB."
        : "Offline cache is within budget.",
    },
  );

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
      contentContainerStyle={styles.content}
    >
      <Text style={[styles.heading, { color: tokens.colors.text }]}>
        Settings
      </Text>

      <View
        style={[
          styles.card,
          {
            backgroundColor: tokens.colors.surface,
            borderColor: tokens.colors.border,
            borderRadius: tokens.radii.medium,
          },
        ]}
      >
        <Text style={[styles.cardTitle, { color: tokens.colors.text }]}>
          Appearance
        </Text>
        <Text style={[styles.cardBody, { color: tokens.colors.textMuted }]}>
          Active theme: {scheme}. Reader also offers Sepia inside its typography
          sheet.
        </Text>
        <SegmentedPicker
          label="App theme appearance"
          options={THEME_OPTIONS}
          value={preference}
          colorScheme={scheme}
          onChange={(next) => void setPreference(next)}
        />
      </View>

      <View
        style={[
          styles.card,
          {
            backgroundColor: tokens.colors.surface,
            borderColor: tokens.colors.border,
            borderRadius: tokens.radii.medium,
          },
        ]}
      >
        <View style={styles.rowBetween}>
          <Text style={[styles.cardTitle, { color: tokens.colors.text }]}>
            Offline Cache
          </Text>
          <View
            accessibilityRole={cacheStateBadge.accessibilityRole}
            accessibilityLiveRegion={cacheStateBadge.accessibilityLiveRegion}
            style={[
              styles.statusPill,
              {
                backgroundColor: cacheStateBadge.backgroundColor,
                borderColor: cacheStateBadge.borderColor,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text
              style={[
                styles.statusPillText,
                { color: cacheStateBadge.textColor },
              ]}
            >
              {snapshot.breakdown.autoCachePaused ? "Cap paused" : "Healthy"}
            </Text>
          </View>
        </View>
        <Text style={[styles.cardBody, { color: tokens.colors.textMuted }]}>
          Used {formatMegabytes(snapshot.breakdown.totalBytes)} of{" "}
          {formatMegabytes(snapshot.breakdown.capBytes)} (
          {formatMegabytes(snapshot.breakdown.pinnedBytes)} pinned ·{" "}
          {formatMegabytes(snapshot.breakdown.unpinnedBytes)} unpinned ·{" "}
          {String(snapshot.snapshotCount)} snapshots ·{" "}
          {formatMegabytes(snapshot.mediaBytes)} media ·{" "}
          {String(snapshot.evictedCount)} evicted)
        </Text>
        <Text style={[styles.cardBody, { color: tokens.colors.textMuted }]}>
          {cacheStateBadge.defaultMessage}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Clear unpinned offline cache"
          disabled={busyCache || !snapshot.authorized}
          onPress={() => void handleClearUnpinned()}
          style={[
            styles.secondaryButton,
            {
              borderColor: tokens.colors.border,
              backgroundColor: tokens.colors.surfaceRaised,
              borderRadius: tokens.radii.small,
              opacity: busyCache || !snapshot.authorized ? 0.5 : 1,
            },
          ]}
        >
          <Text style={[styles.buttonText, { color: tokens.colors.accent }]}>
            {busyCache ? "Clearing..." : "Clear read unpinned cache"}
          </Text>
        </Pressable>
        {cacheNotice !== null ? (
          <Text style={[styles.noticeText, { color: tokens.colors.accent }]}>
            {cacheNotice}
          </Text>
        ) : null}
        {snapshot.pinnedDocs.length > 0 ? (
          <View style={styles.pinnedSection}>
            <Text style={[styles.subTitle, { color: tokens.colors.text }]}>
              Pinned offline ({String(snapshot.pinnedDocs.length)})
            </Text>
            {snapshot.pinnedDocs.map((doc) => (
              <View
                key={doc.id}
                style={[
                  styles.pinnedRow,
                  { borderTopColor: tokens.colors.separator },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.pinnedTitle, { color: tokens.colors.text }]}
                >
                  {doc.title}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Unpin ${doc.title}`}
                  disabled={busyCache}
                  onPress={() => void handleUnpin(doc.id)}
                >
                  <Text
                    style={[styles.unpinText, { color: tokens.colors.danger }]}
                  >
                    Unpin
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
      </View>

      <View
        style={[
          styles.card,
          {
            backgroundColor: tokens.colors.surface,
            borderColor: tokens.colors.border,
            borderRadius: tokens.radii.medium,
          },
        ]}
      >
        <Text style={[styles.cardTitle, { color: tokens.colors.text }]}>
          Account
        </Text>
        <Text style={[styles.cardBody, { color: tokens.colors.textMuted }]}>
          {session !== null ? (userEmail ?? "Signed in") : "Signed out"}
        </Text>
        <Link href="/login" asChild>
          <Pressable
            accessibilityRole="button"
            style={StyleSheet.flatten([
              styles.secondaryButton,
              {
                borderColor: tokens.colors.border,
                backgroundColor: tokens.colors.surfaceRaised,
                borderRadius: tokens.radii.small,
              },
            ])}
          >
            <Text style={[styles.buttonText, { color: tokens.colors.accent }]}>
              {session !== null ? "Manage Account" : "Sign in"}
            </Text>
          </Pressable>
        </Link>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  heading: { fontSize: 22, fontWeight: "700" },
  card: { borderWidth: 1, padding: 14, gap: 10 },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitle: { fontSize: 16, fontWeight: "600" },
  subTitle: { fontSize: 13, fontWeight: "600" },
  cardBody: { fontSize: 13, lineHeight: 19 },
  statusPill: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  statusPillText: { fontSize: 11, fontWeight: "600" },
  noticeText: { fontSize: 12, fontWeight: "600" },
  pinnedSection: { gap: 6, marginTop: 4 },
  pinnedRow: {
    borderTopWidth: 1,
    paddingTop: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  pinnedTitle: { flex: 1, fontSize: 13 },
  unpinText: { fontSize: 12, fontWeight: "600" },
  secondaryButton: {
    borderWidth: 1,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  buttonText: { fontSize: 14, fontWeight: "600" },
});
