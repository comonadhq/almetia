import { Link, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import { readVerifiedMobileSearchView } from "@/lib/mobile-parity";
import { subscribeMobileSpaceView } from "@/lib/mobile-space-view";
import { useMobileTheme } from "@/theme/theme-context";

export default function MobileSearchScreen() {
  const { session, userEmail } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const [query, setQuery] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  const bump = useCallback(() => {
    setRefreshTick((prev) => prev + 1);
  }, []);

  useEffect(() => subscribeMobileSpaceView(bump), [bump]);

  useFocusEffect(
    useCallback(() => {
      bump();
    }, [bump]),
  );

  const results = useMemo(() => {
    void refreshTick;
    return readVerifiedMobileSearchView({
      sessionUserId,
      getStore: getMobileSpaceStore,
      query,
    });
  }, [query, refreshTick, sessionUserId]);

  const totalMatches =
    results.documents.length +
    results.highlights.length +
    results.notes.length +
    results.projects.length;

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search Documents, Highlights, Notes, Projects..."
        placeholderTextColor={tokens.colors.textFaint}
        autoFocus
        accessibilityLabel="Search local Space"
        style={[
          styles.searchInput,
          {
            borderColor: tokens.colors.border,
            backgroundColor: tokens.colors.surface,
            color: tokens.colors.text,
            borderRadius: tokens.radii.small,
          },
        ]}
      />

      {query.trim().length === 0 ? (
        <Text style={[styles.hint, { color: tokens.colors.textMuted }]}>
          Type to search your offline Space instantly.
        </Text>
      ) : totalMatches === 0 ? (
        <Text style={[styles.hint, { color: tokens.colors.textMuted }]}>
          No matches for "{query.trim()}".
        </Text>
      ) : (
        <>
          {results.documents.length > 0 ? (
            <View style={styles.group}>
              <Text
                style={[styles.sectionTitle, { color: tokens.colors.text }]}
              >
                Documents ({String(results.documents.length)})
              </Text>
              {results.documents.map((doc) => (
                <Link key={doc.id} href={`/document/${doc.id}`} asChild>
                  <Pressable
                    style={[
                      styles.card,
                      {
                        backgroundColor: tokens.colors.surface,
                        borderColor: tokens.colors.border,
                        borderRadius: tokens.radii.medium,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.title, { color: tokens.colors.text }]}
                      numberOfLines={2}
                    >
                      {doc.title}
                    </Text>
                    {doc.author ? (
                      <Text
                        style={[
                          styles.meta,
                          { color: tokens.colors.textMuted },
                        ]}
                      >
                        {doc.author}
                      </Text>
                    ) : null}
                  </Pressable>
                </Link>
              ))}
            </View>
          ) : null}

          {results.highlights.length > 0 ? (
            <View style={styles.group}>
              <Text
                style={[styles.sectionTitle, { color: tokens.colors.text }]}
              >
                Highlights ({String(results.highlights.length)})
              </Text>
              {results.highlights.map((hl) => (
                <View
                  key={hl.id}
                  style={[
                    styles.card,
                    {
                      backgroundColor: tokens.colors.surface,
                      borderColor: tokens.colors.border,
                      borderRadius: tokens.radii.medium,
                    },
                  ]}
                >
                  <Text
                    style={[styles.body, { color: tokens.colors.text }]}
                    numberOfLines={3}
                  >
                    {hl.text}
                  </Text>
                  {hl.note !== null && hl.note.trim().length > 0 ? (
                    <MobileMarkdownContent markdown={hl.note} compact />
                  ) : null}
                  <Text
                    style={[styles.meta, { color: tokens.colors.textMuted }]}
                  >
                    {hl.sourceTitle}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {results.notes.length > 0 ? (
            <View style={styles.group}>
              <Text
                style={[styles.sectionTitle, { color: tokens.colors.text }]}
              >
                Notes ({String(results.notes.length)})
              </Text>
              {results.notes.map((note) => (
                <Link
                  key={note.id}
                  href={{ pathname: "/notes/[id]", params: { id: note.id } }}
                  asChild
                >
                  <Pressable
                    style={[
                      styles.card,
                      {
                        backgroundColor: tokens.colors.surface,
                        borderColor: tokens.colors.border,
                        borderRadius: tokens.radii.medium,
                      },
                    ]}
                  >
                    <Text style={[styles.title, { color: tokens.colors.text }]}>
                      {note.title}
                    </Text>
                    <Text
                      style={[styles.meta, { color: tokens.colors.textMuted }]}
                    >
                      /{note.slug}
                    </Text>
                  </Pressable>
                </Link>
              ))}
            </View>
          ) : null}

          {results.projects.length > 0 ? (
            <View style={styles.group}>
              <Text
                style={[styles.sectionTitle, { color: tokens.colors.text }]}
              >
                Projects ({String(results.projects.length)})
              </Text>
              {results.projects.map((project) => (
                <Link
                  key={project.id}
                  href={{
                    pathname: "/projects/[id]",
                    params: { id: project.id },
                  }}
                  asChild
                >
                  <Pressable
                    style={[
                      styles.card,
                      {
                        backgroundColor: tokens.colors.surface,
                        borderColor: tokens.colors.border,
                        borderRadius: tokens.radii.medium,
                      },
                    ]}
                  >
                    <Text style={[styles.title, { color: tokens.colors.text }]}>
                      {project.name}
                    </Text>
                  </Pressable>
                </Link>
              ))}
            </View>
          ) : null}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  searchInput: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  hint: { fontSize: 13 },
  group: { gap: 8 },
  sectionTitle: { fontSize: 15, fontWeight: "700" },
  card: { borderWidth: 1, padding: 12, gap: 4 },
  title: { fontSize: 15, fontWeight: "600" },
  body: { fontSize: 14, lineHeight: 20 },
  meta: { fontSize: 12 },
});
