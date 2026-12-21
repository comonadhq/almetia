import type { PracticeQuestion } from "@almetia/schemas";
import { type ReactNode, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  mobileExtraPractice,
  type MobileReviewEnrolment,
  readVerifiedMobileReviewSession,
  type VerifiedMobileReviewSession,
} from "@/lib/mobile-review";
import { useAndroidBackLayers } from "@/lib/use-android-back-layers";
import { useMobileTheme } from "@/theme/theme-context";
import { NativeActionButton } from "@/ui/native/controls";
import { MobileReviewQuestion } from "./MobileReviewQuestion";

type PracticeRound =
  | { readonly kind: "ready" }
  | { readonly kind: "empty" }
  | { readonly kind: "finished"; readonly count: number }
  | {
      readonly kind: "active";
      readonly cardIds: readonly string[];
      readonly index: number;
      readonly revealed: boolean;
    };

function PracticeCard({
  question,
  round,
  setRound,
  end,
  children,
}: {
  readonly question: PracticeQuestion;
  readonly round: Extract<PracticeRound, { kind: "active" }>;
  readonly setRound: (next: PracticeRound) => void;
  readonly end: () => void;
  readonly children: ReactNode;
}) {
  const { tokens } = useMobileTheme();
  const { cardIds, index, revealed } = round;
  const size = cardIds.length;
  const last = index + 1 === size;
  return (
    <>
      <Text
        accessibilityLiveRegion="polite"
        style={[styles.headline, { color: tokens.colors.text }]}
      >
        Extra Practice · {index + 1} of {size}
      </Text>
      {size < 5 ? (
        <Text style={{ color: tokens.colors.textMuted }}>
          {size === 1
            ? "Only 1 question matches this selection."
            : `Only ${size} questions match this selection.`}
        </Text>
      ) : null}
      <MobileReviewQuestion question={question} revealed={revealed} />
      <Text style={{ color: tokens.colors.textMuted }}>
        No grades. Due dates stay the same.
      </Text>
      <NativeActionButton
        label={
          !revealed
            ? "Reveal Answer"
            : last
              ? "Finish practice"
              : "Next question"
        }
        onPress={() => {
          if (!revealed) setRound({ ...round, revealed: true });
          else if (last) setRound({ kind: "finished", count: size });
          else setRound({ ...round, index: index + 1, revealed: false });
        }}
      />
      <View style={styles.actions}>
        <NativeActionButton label="End practice" onPress={end} />
        {children}
      </View>
    </>
  );
}

export function MobileExtraPractice({
  session,
  sessionUserId,
  headline,
  onDone,
  renderActions,
}: {
  readonly session: VerifiedMobileReviewSession;
  readonly sessionUserId: string;
  readonly headline: string;
  readonly onDone: () => void;
  readonly renderActions: (
    entry: MobileReviewEnrolment,
    end: () => void,
  ) => ReactNode;
}) {
  const { tokens } = useMobileTheme();
  const [topic, setTopic] = useState("");
  const [round, setRound] = useState<PracticeRound>({ kind: "ready" });
  const end = () => setRound({ kind: "ready" });
  useAndroidBackLayers(
    () => [{ kind: "detail", active: true, dismiss: end }],
    round.kind === "active",
  );
  function start() {
    const latest = readVerifiedMobileReviewSession({
      sessionUserId,
      getStore: getMobileSpaceStore,
      projectId: session.projectId,
    });
    const cardIds =
      latest.scope === session.scope
        ? mobileExtraPractice(latest, topic).map((q) => q.cardId)
        : [];
    setRound(
      cardIds.length
        ? { kind: "active", cardIds, index: 0, revealed: false }
        : { kind: "empty" },
    );
  }

  if (round.kind === "active") {
    const current = session.practice.find(
      (entry) => entry.card.id === round.cardIds[round.index],
    );
    const enrolment = current && session.enrolments.get(current.subjectKey);
    if (!current || !enrolment) {
      return (
        <>
          <Text
            accessibilityLiveRegion="polite"
            style={{ color: tokens.colors.text }}
          >
            This question is no longer available.
          </Text>
          <NativeActionButton label="End practice" onPress={end} />
        </>
      );
    }
    return (
      <PracticeCard
        question={current.question}
        round={round}
        setRound={setRound}
        end={end}
      >
        {renderActions(enrolment, end)}
      </PracticeCard>
    );
  }
  return (
    <>
      <Text
        accessibilityLiveRegion="polite"
        style={[styles.headline, { color: tokens.colors.text }]}
      >
        {round.kind === "finished"
          ? `${round.count} ${round.count === 1 ? "question" : "questions"} practised`
          : headline}
      </Text>
      {session.practice.length > 0 ? (
        <View style={styles.form}>
          <Text style={{ color: tokens.colors.textMuted }}>
            Extra Practice starts with recent misses. Due dates stay the same.
          </Text>
          <TextInput
            style={[
              styles.input,
              {
                color: tokens.colors.text,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.small,
              },
            ]}
            value={topic}
            maxLength={120}
            accessibilityLabel="Topic (optional)"
            placeholder="Topic (optional)"
            placeholderTextColor={tokens.colors.textMuted}
            onChangeText={setTopic}
            onSubmitEditing={start}
          />
          {round.kind === "empty" ? (
            <Text
              accessibilityLiveRegion="polite"
              style={{ color: tokens.colors.text }}
            >
              No questions match. Try another topic or Project.
            </Text>
          ) : null}
          <NativeActionButton label="Practise five more" onPress={start} />
        </View>
      ) : (
        <Text style={{ color: tokens.colors.textMuted }}>
          No questions are available for Extra Practice.
        </Text>
      )}
      <NativeActionButton label="Done" onPress={onDone} />
    </>
  );
}

const styles = StyleSheet.create({
  headline: { fontSize: 18, fontWeight: "600" },
  form: { gap: 12 },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  input: {
    borderWidth: 1,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
  },
});
