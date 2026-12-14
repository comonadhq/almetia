import { Link, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { MobileMarkdownEditor } from "@/components/markdown/MobileMarkdownEditor";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  type MobileProjectsView,
  queueMobileProjectCreate,
  readVerifiedMobileProjectsView,
} from "@/lib/mobile-parity";
import { subscribeMobileSpaceView } from "@/lib/mobile-space-view";
import { useMobileTheme } from "@/theme/theme-context";

export default function MobileProjectsScreen() {
  const { session, userEmail } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);

  const [view, setView] = useState<MobileProjectsView>({
    authorized: false,
    spaceId: null,
    projects: [],
    failedItems: [],
  });
  const [composerOpen, setComposerOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [composerKey, setComposerKey] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
  }, [sessionUserId]);

  const reload = useCallback(() => {
    setView(
      readVerifiedMobileProjectsView({
        sessionUserId: sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
      }),
    );
  }, []);

  useEffect(() => subscribeMobileSpaceView(reload), [reload]);

  useFocusEffect(
    useCallback(() => {
      reload();
    }, [reload]),
  );

  useEffect(() => {
    reload();
  }, [reload, sessionUserId]);

  const handleCreate = useCallback(() => {
    const outcome = queueMobileProjectCreate({
      sessionUserId: sessionUserIdRef.current,
      getStore: getMobileSpaceStore,
      name,
      descriptionMarkdown: description,
    });
    if (outcome.kind === "ok") {
      setName("");
      setDescription("");
      setComposerKey((prev) => prev + 1);
      setComposerOpen(false);
      setNotice("Created Project offline.");
      reload();
    } else if (outcome.kind === "invalid") {
      setNotice(outcome.message);
    }
  }, [description, name, reload]);

  return (
    <View
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
    >
      <FlatList
        data={view.projects}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.listContent}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            <View style={styles.headerRow}>
              <Text style={[styles.heading, { color: tokens.colors.text }]}>
                Projects ({String(view.projects.length)})
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => setComposerOpen((open) => !open)}
                style={[
                  styles.primaryButton,
                  {
                    backgroundColor: tokens.colors.accent,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.primaryLabel,
                    { color: tokens.colors.onAccent },
                  ]}
                >
                  {composerOpen ? "Cancel" : "New Project"}
                </Text>
              </Pressable>
            </View>

            {notice !== null ? (
              <Text style={[styles.notice, { color: tokens.colors.accent }]}>
                {notice}
              </Text>
            ) : null}

            {composerOpen ? (
              <View
                style={[
                  styles.card,
                  {
                    backgroundColor: tokens.colors.surface,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.medium,
                  },
                ]}
              >
                <TextInput
                  value={name}
                  onChangeText={setName}
                  placeholder="Project name..."
                  placeholderTextColor={tokens.colors.textFaint}
                  accessibilityLabel="Project name"
                  style={[
                    styles.input,
                    {
                      borderColor: tokens.colors.border,
                      backgroundColor: tokens.colors.surfaceRaised,
                      color: tokens.colors.text,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                />
                <MobileMarkdownEditor
                  value={description}
                  onChange={setDescription}
                  documentKey={`new-project-${composerKey}`}
                  placeholder="Project description in Markdown..."
                  variant="compact"
                  minHeight={100}
                  accessibilityLabel="New Project description editor"
                />
                <Pressable
                  accessibilityRole="button"
                  onPress={handleCreate}
                  style={[
                    styles.primaryButton,
                    {
                      backgroundColor: tokens.colors.accent,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.primaryLabel,
                      { color: tokens.colors.onAccent },
                    ]}
                  >
                    Create Project Offline
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          <View
            style={[
              styles.card,
              {
                backgroundColor: tokens.colors.surface,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.medium,
              },
            ]}
          >
            <Text style={[styles.emptyTitle, { color: tokens.colors.text }]}>
              {view.authorized ? "No Projects yet" : "Sign in to view Projects"}
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <Link
            href={{ pathname: "/projects/[id]", params: { id: item.id } }}
            asChild
          >
            <Pressable
              style={StyleSheet.flatten([
                styles.card,
                {
                  backgroundColor: tokens.colors.surface,
                  borderColor: tokens.colors.border,
                  borderRadius: tokens.radii.medium,
                },
              ])}
            >
              <View style={styles.titleRow}>
                <Text
                  style={[styles.title, { color: tokens.colors.text }]}
                  numberOfLines={1}
                >
                  {item.name}
                </Text>
                {item.learningPaused ? (
                  <Text
                    style={[styles.badge, { color: tokens.colors.warning }]}
                  >
                    Paused
                  </Text>
                ) : null}
              </View>
              {item.descriptionMarkdown.trim().length > 0 ? (
                <MobileMarkdownContent
                  markdown={item.descriptionMarkdown.slice(0, 200)}
                  compact
                />
              ) : null}
              <Text style={[styles.meta, { color: tokens.colors.textMuted }]}>
                {String(item.documentCount)} docs ·{" "}
                {String(item.highlightCount)} highlights ·{" "}
                {String(item.noteCount)} notes
              </Text>
            </Pressable>
          </Link>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  listContent: { padding: 16, gap: 10, paddingBottom: 32 },
  headerBlock: { gap: 10, marginBottom: 4 },
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  heading: { fontSize: 22, fontWeight: "700" },
  primaryButton: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: "center",
  },
  primaryLabel: { fontSize: 13, fontWeight: "600" },
  notice: { fontSize: 12, fontWeight: "600" },
  input: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  card: { borderWidth: 1, padding: 12, gap: 6 },
  titleRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  title: { fontSize: 16, fontWeight: "600", flex: 1 },
  badge: { fontSize: 11, fontWeight: "700", textTransform: "uppercase" },
  emptyTitle: { fontSize: 15, fontWeight: "600" },
  meta: { fontSize: 12 },
});
