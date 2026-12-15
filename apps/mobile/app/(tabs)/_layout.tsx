import { Link, Tabs } from "expo-router";
import { Pressable, StyleSheet, Text } from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { MOBILE_TAB_DESCRIPTORS } from "@/lib/navigation";
import { useMobileTheme } from "@/theme/theme-context";

function AccountHeaderButton() {
  const { session } = useMobileAuth();
  const { tokens } = useMobileTheme();
  return (
    <Link href="/login" asChild>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={session !== null ? "Account" : "Sign in"}
        style={StyleSheet.flatten([
          styles.accountButton,
          {
            borderColor: tokens.colors.border,
            backgroundColor: tokens.colors.surfaceRaised,
            borderRadius: tokens.radii.small,
          },
        ])}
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
      {MOBILE_TAB_DESCRIPTORS.map((tab) => (
        <Tabs.Screen
          key={tab.id}
          name={tab.routeName}
          options={{ title: tab.title }}
        />
      ))}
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
