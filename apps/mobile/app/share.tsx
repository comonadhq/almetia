import { useLocalSearchParams } from "expo-router";
import { useShareIntentContext } from "expo-share-intent";
import { useEffect, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
} from "react-native";
import { DEFAULT_MOBILE_API_URL, getMobileSession } from "@/lib/auth/supabase";
import { getMobileSpaceStore } from "@/lib/local-db";
import { captureSharedLink, extractShareIntentText } from "@/lib/share-capture";
import { useMobileTheme } from "@/theme/theme-context";

export default function ShareExtensionScreen() {
  const { tokens } = useMobileTheme();
  const params = useLocalSearchParams<{ url?: string }>();
  const { hasShareIntent, shareIntent, resetShareIntent } =
    useShareIntentContext();
  const [text, setText] = useState(
    typeof params.url === "string" ? params.url : "",
  );
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    if (!hasShareIntent) return;
    const incoming = extractShareIntentText(shareIntent);
    if (incoming.length > 0) {
      setText(incoming);
    }
  }, [hasShareIntent, shareIntent]);

  async function handleSave() {
    try {
      const session = await getMobileSession();
      const authToken = session?.access_token ?? "";
      const userId = session?.user.id ?? null;
      const result = await captureSharedLink({
        rawText: text,
        store: getMobileSpaceStore(),
        apiBaseUrl: DEFAULT_MOBILE_API_URL,
        authToken,
        userId,
      });
      if (hasShareIntent && result.mode !== "space_switch_required") {
        resetShareIntent();
      }
      switch (result.mode) {
        case "uploaded":
          setStatus(`Saved ${result.url}`);
          break;
        case "sign_in_required":
          setStatus(`Sign in to sync: ${result.url}`);
          break;
        case "space_switch_required":
          setStatus(result.reason);
          break;
        case "failed":
          setStatus(`Failed to save: ${result.reason}`);
          break;
        case "queued_offline":
          setStatus(`Queued offline: ${result.url}`);
          break;
        default: {
          const unhandled: never = result;
          return unhandled;
        }
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not capture URL");
    }
  }

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.container}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={[styles.label, { color: tokens.colors.text }]}>
        Shared link from Safari or app
      </Text>
      <TextInput
        value={text}
        onChangeText={setText}
        placeholder="https://example.com/article"
        placeholderTextColor={tokens.colors.textFaint}
        autoCapitalize="none"
        accessibilityLabel="Shared URL"
        style={[
          styles.input,
          {
            borderColor: tokens.colors.border,
            backgroundColor: tokens.colors.surface,
            color: tokens.colors.text,
            borderRadius: tokens.radii.small,
          },
        ]}
      />
      <Pressable
        accessibilityRole="button"
        style={[
          styles.button,
          {
            backgroundColor: tokens.colors.accent,
            borderRadius: tokens.radii.small,
          },
        ]}
        onPress={() => void handleSave()}
      >
        <Text style={[styles.buttonText, { color: tokens.colors.onAccent }]}>
          Save to Almetia
        </Text>
      </Pressable>
      {status ? (
        <Text style={[styles.status, { color: tokens.colors.success }]}>
          {status}
        </Text>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  container: { padding: 18, gap: 12 },
  label: { fontSize: 14, fontWeight: "600" },
  input: {
    borderWidth: 1,
    padding: 12,
  },
  button: {
    paddingVertical: 12,
    alignItems: "center",
  },
  buttonText: { fontWeight: "600" },
  status: { fontSize: 13 },
});
