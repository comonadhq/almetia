import { Link } from "expo-router";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { useMobileTheme } from "@/theme/theme-context";

interface MoreRowDescriptor {
  readonly href:
    | "/share"
    | "/notes"
    | "/highlights"
    | "/projects"
    | "/search"
    | "/settings"
    | "/login";
  readonly title: string;
  readonly subtitle: string;
}

const MORE_ITEMS: readonly MoreRowDescriptor[] = [
  {
    href: "/share",
    title: "+ Save link or passage",
    subtitle: "Capture articles, passages, or images into your Space",
  },
  {
    href: "/notes",
    title: "Notes",
    subtitle: "Evergreen Notes with WYSIWYG Markdown and backlinks",
  },
  {
    href: "/highlights",
    title: "Highlights",
    subtitle: "Document and standalone Highlights with notes",
  },
  {
    href: "/projects",
    title: "Projects",
    subtitle: "Organize reading lists, notes, and learning pauses",
  },
  {
    href: "/search",
    title: "Search",
    subtitle: "Hybrid online and offline search across your Space",
  },
  {
    href: "/settings",
    title: "Settings",
    subtitle: "Appearance theme and offline cache controls",
  },
];

export default function MobileMoreScreen() {
  const { session, userEmail } = useMobileAuth();
  const { preference, scheme, tokens } = useMobileTheme();

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
      contentContainerStyle={styles.content}
    >
      <Text style={[styles.heading, { color: tokens.colors.text }]}>More</Text>

      <View
        style={[
          styles.group,
          {
            backgroundColor: tokens.colors.surface,
            borderColor: tokens.colors.border,
            borderRadius: tokens.radii.medium,
          },
        ]}
      >
        {MORE_ITEMS.map((item, index) => (
          <Link key={item.href} href={item.href} asChild>
            <Pressable
              accessibilityRole="button"
              style={StyleSheet.flatten([
                styles.row,
                index > 0 && {
                  borderTopWidth: 1,
                  borderTopColor: tokens.colors.separator,
                },
              ])}
            >
              <View style={styles.rowText}>
                <Text style={[styles.rowTitle, { color: tokens.colors.text }]}>
                  {item.title}
                </Text>
                <Text
                  style={[styles.rowSub, { color: tokens.colors.textMuted }]}
                >
                  {item.subtitle}
                </Text>
              </View>
              <Text
                style={[styles.chevron, { color: tokens.colors.textFaint }]}
              >
                ›
              </Text>
            </Pressable>
          </Link>
        ))}
      </View>

      <Link href="/login" asChild>
        <Pressable
          accessibilityRole="button"
          style={StyleSheet.flatten([
            styles.accountCard,
            {
              backgroundColor: tokens.colors.surface,
              borderColor: tokens.colors.border,
              borderRadius: tokens.radii.medium,
            },
          ])}
        >
          <View style={styles.rowText}>
            <Text style={[styles.rowTitle, { color: tokens.colors.text }]}>
              {session !== null ? (userEmail ?? "Signed in") : "Sign in"}
            </Text>
            <Text style={[styles.rowSub, { color: tokens.colors.textMuted }]}>
              Theme: {preference} ({scheme})
            </Text>
          </View>
          <Text style={[styles.chevron, { color: tokens.colors.accent }]}>
            Manage
          </Text>
        </Pressable>
      </Link>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  heading: { fontSize: 22, fontWeight: "700" },
  group: { borderWidth: 1, overflow: "hidden" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 10,
  },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { fontSize: 15, fontWeight: "600" },
  rowSub: { fontSize: 12 },
  chevron: { fontSize: 15, fontWeight: "600" },
  accountCard: {
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 13,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
});
