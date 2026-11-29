import { Link } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { getMobileSpaceStore } from "@/lib/local-db";

interface LocalDocRow {
  readonly id: string;
  readonly title: string;
  readonly author: string | null;
  readonly reading_status: string;
  readonly brain_status: string;
}

export default function LibraryScreen() {
  const [docs, setDocs] = useState<readonly LocalDocRow[]>([]);

  const reload = useCallback(() => {
    const store = getMobileSpaceStore();
    setDocs(store.listDocuments());
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  return (
    <View style={styles.container}>
      <FlatList
        data={docs}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.list}
        ListEmptyComponent={
          <Text style={styles.empty}>
            No cached Documents yet. Share a link from Safari or pull to sync.
          </Text>
        }
        renderItem={({ item }) => (
          <Link href={`/document/${item.id}`} asChild>
            <Pressable style={styles.card}>
              <Text style={styles.title}>{item.title}</Text>
              <Text style={styles.meta}>
                {item.reading_status} · {item.brain_status}
                {item.author ? ` · ${item.author}` : ""}
              </Text>
            </Pressable>
          </Link>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#faf8f4" },
  list: { padding: 16, gap: 12 },
  card: {
    backgroundColor: "#ffffff",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e4ded2",
    padding: 14,
  },
  title: { fontSize: 16, fontWeight: "600", color: "#1a1c1e" },
  meta: { marginTop: 4, fontSize: 12, color: "#5f6368" },
  empty: {
    marginTop: 40,
    textAlign: "center",
    fontSize: 14,
    color: "#5f6368",
  },
});
