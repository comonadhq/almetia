import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { getMobileSpaceStore } from "@/lib/local-db";
import { captureSharedLink } from "@/lib/share-capture";

export default function ShareExtensionScreen() {
  const params = useLocalSearchParams<{ url?: string }>();
  const [text, setText] = useState(
    typeof params.url === "string" ? params.url : "",
  );
  const [status, setStatus] = useState<string | null>(null);

  async function handleSave() {
    try {
      const result = await captureSharedLink({
        rawText: text,
        store: getMobileSpaceStore(),
        apiBaseUrl: process.env.EXPO_PUBLIC_API_URL ?? "http://127.0.0.1:3602",
        authToken: "",
      });
      setStatus(
        result.mode === "uploaded"
          ? `Saved ${result.url}`
          : `Queued offline: ${result.url}`,
      );
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not capture URL");
    }
  }

  return (
    <View style={styles.container}>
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
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#faf8f4", padding: 18, gap: 12 },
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
