import type { PracticeQuestion } from "@almetia/schemas";
import { useRouter } from "expo-router";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useMobileTheme } from "@/theme/theme-context";
import { MobileMarkdownContent } from "./markdown/MobileMarkdownContent";

export function MobileReviewQuestion({
  question,
  revealed,
}: {
  readonly question: PracticeQuestion;
  readonly revealed: boolean;
}) {
  const { tokens } = useMobileTheme();
  const router = useRouter();
  const { subject, documentId, mode, front, back } = question;
  const source = [question.title, question.author].filter(Boolean).join(" · ");
  function openSource() {
    if (subject.kind === "note") {
      router.push({ pathname: "/notes/[id]", params: { id: subject.noteId } });
    } else if (documentId) {
      router.push({
        pathname: "/document/[id]",
        params: { id: documentId, highlightId: subject.highlightId },
      });
    } else {
      router.push({
        pathname: "/highlights",
        params: { highlightId: subject.highlightId },
      });
    }
  }
  return (
    <>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={source ? `Open source, ${source}` : "Open source"}
        onPress={openSource}
        style={styles.source}
      >
        <Text style={{ color: tokens.colors.accent }}>
          {source || "Open source"}
        </Text>
      </Pressable>
      <MobileMarkdownContent
        markdown={front}
        clozeMode={
          mode === "cloze" ? (revealed ? "revealed" : "masked") : undefined
        }
      />
      {revealed && mode === "qa" && back !== null ? (
        <View
          style={[
            styles.answer,
            {
              backgroundColor: tokens.colors.surfaceRaised,
              borderColor: tokens.colors.border,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <MobileMarkdownContent markdown={back} />
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  source: { minHeight: 44, justifyContent: "center" },
  answer: { borderWidth: 1, padding: 12 },
});
