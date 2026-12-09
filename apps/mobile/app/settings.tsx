import { Link, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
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
  const [cacheStats, setCacheStats] = useState(() =>
    getMobileSpaceStore().getSnapshotCacheStats(),
  );

  useFocusEffect(
    useCallback(() => {
      setCacheStats(getMobileSpaceStore().getSnapshotCacheStats());
    }, []),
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
        <Text style={[styles.cardTitle, { color: tokens.colors.text }]}>
          Offline Cache
        </Text>
        <Text style={[styles.cardBody, { color: tokens.colors.textMuted }]}>
          Used {formatMegabytes(cacheStats.totalBytes)} of{" "}
          {formatMegabytes(cacheStats.maxBytes)} (
          {String(cacheStats.snapshotCount)} snapshots ·{" "}
          {formatMegabytes(cacheStats.mediaBytes)} media ·{" "}
          {String(cacheStats.evictedCount)} evicted)
        </Text>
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
            style={[
              styles.secondaryButton,
              {
                borderColor: tokens.colors.border,
                backgroundColor: tokens.colors.surfaceRaised,
                borderRadius: tokens.radii.small,
              },
            ]}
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
  cardTitle: { fontSize: 16, fontWeight: "600" },
  cardBody: { fontSize: 13, lineHeight: 19 },
  secondaryButton: {
    borderWidth: 1,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  buttonText: { fontSize: 14, fontWeight: "600" },
});
