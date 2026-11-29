import type { ReviewRating } from "@almetia/schemas";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { getMobileSpaceStore } from "@/lib/local-db";
import { queueOfflineReview } from "@/lib/mobile-sync";

interface DueCard {
  readonly id: string;
  readonly front: string;
  readonly back: string | null;
  readonly document_title: string | null;
}

const RATINGS: readonly {
  readonly value: ReviewRating;
  readonly label: string;
}[] = [
  { value: 1, label: "Again" },
  { value: 2, label: "Hard" },
  { value: 3, label: "Good" },
  { value: 4, label: "Easy" },
];

export default function MobileRecallScreen() {
  const [cards, setCards] = useState<readonly DueCard[]>([]);

  const reload = useCallback(() => {
    const store = getMobileSpaceStore();
    setCards(store.listDueRecallCards(new Date().toISOString(), 15));
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const current = cards[0];

  function handleRate(rating: ReviewRating) {
    if (current === undefined) return;
    const store = getMobileSpaceStore();
    queueOfflineReview(store, {
      id: `review:${current.id}:${Date.now()}`,
      cardId: current.id,
      rating,
    });
    setCards((prev) => prev.slice(1));
  }

  return (
    <View style={styles.container}>
      {current ? (
        <View style={styles.card}>
          <Text style={styles.source}>
            {current.document_title ?? "Almetia Space"}
          </Text>
          <Text style={styles.front}>{current.front}</Text>
          {current.back ? (
            <Text style={styles.back}>{current.back}</Text>
          ) : null}
          <View style={styles.row}>
            {RATINGS.map((r) => (
              <Pressable
                key={r.value}
                style={[styles.button, r.value === 3 && styles.goodButton]}
                onPress={() => handleRate(r.value)}
              >
                <Text
                  style={[
                    styles.buttonText,
                    r.value === 3 && styles.goodButtonText,
                  ]}
                >
                  {r.label}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : (
        <Text style={styles.empty}>All caught up for today.</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#faf8f4", padding: 16 },
  card: {
    backgroundColor: "#ffffff",
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#e4ded2",
    padding: 18,
    gap: 12,
  },
  source: { fontSize: 12, fontWeight: "600", color: "#1d5b79" },
  front: { fontSize: 18, lineHeight: 26, color: "#1a1c1e" },
  back: { fontSize: 14, color: "#5f6368" },
  row: { flexDirection: "row", gap: 8, marginTop: 8 },
  button: {
    flex: 1,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#e4ded2",
    paddingVertical: 10,
    alignItems: "center",
  },
  goodButton: { backgroundColor: "#2d6a4f", borderColor: "#2d6a4f" },
  buttonText: { fontSize: 13, fontWeight: "600", color: "#1a1c1e" },
  goodButtonText: { color: "#ffffff" },
  empty: { marginTop: 48, textAlign: "center", color: "#5f6368" },
});
