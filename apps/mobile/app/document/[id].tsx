import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { getMobileSpaceStore } from "@/lib/local-db";
import { queueOfflineHighlight } from "@/lib/mobile-sync";

export default function MobileDocumentReaderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const store = getMobileSpaceStore();
  const snapshot = typeof id === "string" ? store.getLatestSnapshot(id) : null;
  const [passage, setPassage] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);

  function handleSaveHighlight() {
    if (typeof id !== "string" || passage.trim().length === 0) return;
    queueOfflineHighlight(store, {
      id: `hl:${id}:${Date.now()}`,
      documentId: id,
      text: passage.trim(),
    });
    setPassage("");
    setSavedNotice(true);
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.body}>
        {snapshot
          ? snapshot.markdown_content
          : "Cached Snapshot not synced yet. Connect to sync offline reading copy."}
      </Text>

      <View style={styles.highlightBox}>
        <Text style={styles.heading}>Save Highlight (Offline Ready)</Text>
        <TextInput
          value={passage}
          onChangeText={setPassage}
          multiline
          placeholder="Capture a passage..."
          style={styles.input}
        />
        <Pressable style={styles.button} onPress={handleSaveHighlight}>
          <Text style={styles.buttonText}>Queue Highlight</Text>
        </Pressable>
        {savedNotice ? (
          <Text style={styles.notice}>Saved to offline outbox.</Text>
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#faf8f4" },
  content: { padding: 18, gap: 20 },
  body: { fontSize: 17, lineHeight: 27, color: "#1a1c1e" },
  highlightBox: {
    backgroundColor: "#ffffff",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e4ded2",
    padding: 14,
    gap: 10,
  },
  heading: { fontSize: 14, fontWeight: "600", color: "#1a1c1e" },
  input: {
    minHeight: 72,
    borderWidth: 1,
    borderColor: "#e4ded2",
    borderRadius: 8,
    padding: 10,
    color: "#1a1c1e",
  },
  button: {
    backgroundColor: "#1d5b79",
    borderRadius: 8,
    paddingVertical: 10,
    alignItems: "center",
  },
  buttonText: { color: "#ffffff", fontWeight: "600" },
  notice: { fontSize: 12, color: "#2d6a4f" },
});
