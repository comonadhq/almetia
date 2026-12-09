import * as Linking from "expo-linking";
import { useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { exchangeMobileAuthCallbackUrl } from "@/lib/auth/supabase";
import { useMobileTheme } from "@/theme/theme-context";

export default function MobileAuthCallbackScreen() {
  const router = useRouter();
  const { tokens } = useMobileTheme();
  const incomingUrl = Linking.useURL();
  const [message, setMessage] = useState("Completing sign-in...");

  useEffect(() => {
    if (!incomingUrl) return;
    let active = true;
    void exchangeMobileAuthCallbackUrl(incomingUrl)
      .then(() => {
        if (active) {
          router.replace("/");
        }
      })
      .catch((err) => {
        if (active) {
          setMessage(err instanceof Error ? err.message : "Sign-in failed");
        }
      });
    return () => {
      active = false;
    };
  }, [incomingUrl, router]);

  return (
    <View
      style={[styles.container, { backgroundColor: tokens.colors.background }]}
    >
      <Text style={[styles.text, { color: tokens.colors.text }]}>
        {message}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  text: { fontSize: 15, textAlign: "center" },
});
