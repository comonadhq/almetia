import { Link, Tabs } from "expo-router";
import { Pressable, StyleSheet, Text } from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";

function AccountHeaderButton() {
  const { userEmail } = useMobileAuth();
  return (
    <Link href="/login" asChild>
      <Pressable style={styles.accountButton}>
        <Text style={styles.accountText}>
          {userEmail ? "Account" : "Sign in"}
        </Text>
      </Pressable>
    </Link>
  );
}

export default function TabsLayout() {
  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: "#faf8f4" },
        headerTitleStyle: { color: "#1a1c1e", fontWeight: "600" },
        tabBarActiveTintColor: "#1d5b79",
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
    borderRadius: 6,
    borderWidth: 1,
    borderColor: "#e4ded2",
    backgroundColor: "#ffffff",
  },
  accountText: { fontSize: 13, fontWeight: "600", color: "#1d5b79" },
});
