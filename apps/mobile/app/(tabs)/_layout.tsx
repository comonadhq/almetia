import { Link, Tabs } from "expo-router";
import { Pressable, StyleSheet, Text } from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { useMobileTheme } from "@/theme/theme-context";

function AccountHeaderButton() {
  const { session } = useMobileAuth();
  const { tokens } = useMobileTheme();
  return (
    <Link href="/login" asChild>
      <Pressable
        style={[
          styles.accountButton,
          {
            borderColor: tokens.colors.border,
            backgroundColor: tokens.colors.surfaceRaised,
            borderRadius: tokens.radii.small,
          },
        ]}
      >
        <Text style={[styles.accountText, { color: tokens.colors.accent }]}>
          {session !== null ? "Account" : "Sign in"}
        </Text>
      </Pressable>
    </Link>
  );
}

export default function TabsLayout() {
  const { tokens } = useMobileTheme();
  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: tokens.colors.surface },
        headerTitleStyle: { color: tokens.colors.text, fontWeight: "600" },
        tabBarStyle: {
          backgroundColor: tokens.colors.surface,
          borderTopColor: tokens.colors.border,
        },
        tabBarActiveTintColor: tokens.colors.accent,
        tabBarInactiveTintColor: tokens.colors.textMuted,
        headerRight: () => <AccountHeaderButton />,
      }}
    >
      <Tabs.Screen name="index" options={{ title: "Library" }} />
      <Tabs.Screen name="notes" options={{ title: "Notes" }} />
      <Tabs.Screen name="recall" options={{ title: "Daily Recall" }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  accountButton: {
    marginRight: 14,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: 1,
  },
  accountText: { fontSize: 13, fontWeight: "600" },
});
