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
import {
  DEFAULT_MOBILE_API_URL,
  getMobileAccessToken,
} from "@/lib/auth/supabase";
import { getMobileSpaceStore } from "@/lib/local-db";
import { captureSharedLink, extractShareIntentText } from "@/lib/share-capture";

export default function ShareExtensionScreen() {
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
      const authToken = await getMobileAccessToken();
      const result = await captureSharedLink({
        rawText: text,
        store: getMobileSpaceStore(),
        apiBaseUrl: DEFAULT_MOBILE_API_URL,
        authToken,
      });
      if (hasShareIntent) {
        resetShareIntent();
      }
      setStatus(
        result.mode === "uploaded"
          ? `Saved ${result.url}`
          : result.mode === "sign_in_required"
            ? `Sign in to sync: ${result.url}`
            : result.mode === "failed"
              ? `Failed to save: ${result.reason}`
              : `Queued offline: ${result.url}`,
      );
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not capture URL");
    }
  }

  return (
    <ScrollView
      style={styles.screen}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.container}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={styles.label}>Shared link from Safari or app</Text>
      <TextInput
        value={text}
        onChangeText={setText}
        placeholder="https://example.com/article"
        autoCapitalize="none"
        style={styles.input}
      />
      <Pressable style={styles.button} onPress={() => void handleSave()}>
        <Text style={styles.buttonText}>Save to Almetia</Text>
      </Pressable>
      {status ? <Text style={styles.status}>{status}</Text> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#faf8f4" },
  container: { padding: 18, gap: 12 },
  label: { fontSize: 14, fontWeight: "600", color: "#1a1c1e" },
  input: {
    borderWidth: 1,
    borderColor: "#e4ded2",
    borderRadius: 8,
    backgroundColor: "#ffffff",
    padding: 12,
  },
  button: {
    backgroundColor: "#1d5b79",
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: "center",
  },
  buttonText: { color: "#ffffff", fontWeight: "600" },
  status: { fontSize: 13, color: "#2d6a4f" },
});
