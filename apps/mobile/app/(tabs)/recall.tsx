import type { ReviewRating } from "@almetia/schemas";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  getMobileSpaceVerificationState,
  readAuthorizedRecallCards,
  type RecallDueCardRow,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import { queueOfflineReview } from "@/lib/mobile-sync";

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
  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  sessionUserIdRef.current = sessionUserId;
  const lastUserIdRef = useRef<string | null>(sessionUserId);
  const [cards, setCards] = useState<readonly RecallDueCardRow[]>([]);

  const reload = useCallback(() => {
    const nextCards = readAuthorizedRecallCards({
      sessionUserId: sessionUserIdRef.current,
      previousUserId: lastUserIdRef.current,
      getStore: getMobileSpaceStore,
    });
    setCards(nextCards);
  }, []);

  useEffect(() => subscribeMobileSpaceView(reload), [reload]);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  useEffect(() => {
    if (sessionUserId === null) {
      setCards([]);
      lastUserIdRef.current = null;
      return;
    }
    if (
      lastUserIdRef.current !== null &&
      lastUserIdRef.current !== sessionUserId
    ) {
      setCards([]);
    }
    reload();
    lastUserIdRef.current = sessionUserId;
  }, [sessionUserId, reload]);

  const current = cards[0];

  function handleRate(rating: ReviewRating) {
    if (current === undefined || sessionUserIdRef.current === null) return;
    const verification = getMobileSpaceVerificationState();
    if (verification.status === "blocked") return;
    const store = getMobileSpaceStore();
    queueOfflineReview(store, {
      id: `review:${current.id}:${Date.now()}`,
      cardId: current.id,
      rating,
      ...(verification.status === "verified"
        ? { spaceId: verification.spaceId }
        : {}),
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
