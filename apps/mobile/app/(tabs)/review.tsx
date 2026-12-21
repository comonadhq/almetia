import {
  ClientEventIdSchema,
  type ReviewRating,
  TODAY_REVIEW_LIMITS,
} from "@almetia/schemas";
import { createReviewEventId } from "@almetia/sqlite-sync";
import * as Linking from "expo-linking";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { MobileRemovalSheet } from "@/components/MobileRemovalSheet";
import { MobileExtraPractice } from "@/components/MobileExtraPractice";
import { MobileReviewPinQuoteButton } from "@/components/MobileReviewPinQuoteButton";
import { MobileReviewQuestion } from "@/components/MobileReviewQuestion";
import { MobileMarkdownContent } from "@/components/markdown/MobileMarkdownContent";
import { MobileMarkdownEditor } from "@/components/markdown/MobileMarkdownEditor";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  advanceMobileReviewSession,
  appendMobileReflectCitation,
  clearMobileReflectDraftForItem,
  consumeWidgetExposureOpening,
  emptyMobileReviewSession,
  EMPTY_MOBILE_REFLECT_DRAFT,
  EMPTY_WIDGET_EXPOSURE_TRACKER_STATE,
  formatMobileNextInterval,
  mobileLearningSubjectKey,
  type MobileRecallItem,
  type MobileReflectDraftState,
  type MobileReviewEnrolment,
  type MobileReviewQueueItem,
  mobileReviewOwnerKey,
  mobileReviewRemainder,
  previewMobileRecallGrade,
  readMobileReflectDraftForItem,
  readVerifiedMobileReviewSession,
  receiveWidgetExposureRouteParams,
  receiveWidgetExposureUrl,
  reconcileMobileReflectDraft,
  recordMobileReviewEvent,
  recordMobileWidgetExposure,
  resumeMobileReviewSession,
  saveMobileReflectNote,
  toggleMobileLearningEnrolment,
  updateMobileReflectDraftForItem,
  type VerifiedMobileReviewSession,
  type WidgetExposureTrackerState,
} from "@/lib/mobile-review";
import {
  refreshLibraryView,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";
import { useAndroidBackLayers } from "@/lib/use-android-back-layers";
import { useMobileTodayQuote } from "@/lib/use-mobile-quote";
import { useMobileTheme } from "@/theme/theme-context";
import { NativeActionButton } from "@/ui/native/controls";

type MobileReviewModeFilter = "all" | "rediscover" | "recall" | "reflect";

const MODE_TABS: readonly {
  readonly value: MobileReviewModeFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "All" },
  { value: "rediscover", label: "Rediscover" },
  { value: "recall", label: "Recall" },
  { value: "reflect", label: "Reflect" },
];

const RATINGS: readonly {
  readonly value: ReviewRating;
  readonly label: string;
}[] = [
  { value: 1, label: "Again" },
  { value: 2, label: "Hard" },
  { value: 3, label: "Good" },
  { value: 4, label: "Easy" },
];

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

const EMPTY_SESSION = emptyMobileReviewSession();

function ReviewFilter({
  label,
  role,
  selected,
  onPress,
}: {
  readonly label: string;
  readonly role: "tab" | "button";
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const { tokens } = useMobileTheme();
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole={role}
      accessibilityState={{ selected }}
      style={[
        styles.filter,
        {
          backgroundColor: selected
            ? tokens.colors.accent
            : tokens.colors.surface,
          borderColor: selected ? tokens.colors.accent : tokens.colors.border,
          borderRadius: tokens.radii.small,
        },
      ]}
      onPress={onPress}
    >
      <Text
        style={[
          styles.buttonLabel,
          { color: selected ? tokens.colors.onAccent : tokens.colors.text },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function ReviewLearningActions({
  entry,
  onChange,
  onEnd,
}: {
  readonly entry: MobileReviewEnrolment;
  readonly onEnd: (entry: MobileReviewEnrolment) => void;
  readonly onChange: (entry: MobileReviewEnrolment) => void;
}) {
  const { tokens } = useMobileTheme();
  const paused = entry.status === "paused";
  return (
    <>
      {entry.canChange ? (
        <NativeActionButton
          label={paused ? "Resume" : "Pause"}
          accessibilityLabel={paused ? `Resume ${entry.label}` : "Pause"}
          onPress={() => onChange(entry)}
        />
      ) : null}
      {entry.canChange && entry.pendingOpId === null ? (
        <NativeActionButton
          label="Remove from memory"
          accessibilityLabel={
            paused ? "Remove from memory " + entry.label : "Remove from memory"
          }
          onPress={() => onEnd(entry)}
        />
      ) : null}
      {entry.pendingOpId || !entry.canChange ? (
        <Text style={{ color: tokens.colors.textMuted }}>Waiting to sync</Text>
      ) : null}
    </>
  );
}

export default function MobileReviewScreen() {
  const router = useRouter();
  const { tokens } = useMobileTheme();
  const params = useLocalSearchParams<{
    source?: string | string[];
    subjectKind?: string | string[];
    subjectId?: string | string[];
    projectId?: string | string[];
  }>();
  const widgetSource = firstParam(params.source);
  const widgetSubjectKind = firstParam(params.subjectKind);
  const widgetSubjectId = firstParam(params.subjectId);
  const initialProjectId = firstParam(params.projectId) ?? null;

  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const sessionUserIdRef = useRef<string | null>(sessionUserId);
  const [widgetTracker, setWidgetTracker] =
    useState<WidgetExposureTrackerState>(EMPTY_WIDGET_EXPOSURE_TRACKER_STATE);

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    initialProjectId,
  );
  const [modeFilter, setModeFilter] = useState<MobileReviewModeFilter>("all");
  const [panel, setPanel] = useState<"options" | "paused" | null>(null);
  const [reviewSession, setReviewSession] =
    useState<VerifiedMobileReviewSession>(EMPTY_SESSION);
  const [ending, setEnding] = useState<{
    entry: MobileReviewEnrolment;
    endRound?: () => void;
  } | null>(null);
  const [revealedCardKey, setRevealedCardKey] = useState<string | null>(null);
  const [reflectDraft, setReflectDraft] = useState<MobileReflectDraftState>(
    EMPTY_MOBILE_REFLECT_DRAFT,
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const previousOwnerKeyRef = useRef<string | null>(null);
  const todayQuote = useMobileTodayQuote({
    sessionUserId,
    spaceId: reviewSession.authorized ? reviewSession.spaceId : null,
    authToken: session?.access_token ?? null,
  });

  const activeOwnerKey = mobileReviewOwnerKey(
    sessionUserId,
    reviewSession.spaceId,
  );

  useEffect(() => {
    sessionUserIdRef.current = sessionUserId;
  }, [sessionUserId]);

  useEffect(() => {
    const previousOwnerKey = previousOwnerKeyRef.current;
    if (previousOwnerKey === activeOwnerKey) {
      return;
    }
    setReflectDraft((prev) =>
      reconcileMobileReflectDraft(prev, activeOwnerKey),
    );
    setRevealedCardKey(null);
    setStatusMessage(null);
    setErrorMessage(null);
    setPanel(null);
    setEnding(null);
    if (activeOwnerKey === null || previousOwnerKey !== null) {
      setSelectedProjectId(null);
      setWidgetTracker(EMPTY_WIDGET_EXPOSURE_TRACKER_STATE);
    }
    previousOwnerKeyRef.current = activeOwnerKey;
  }, [activeOwnerKey]);

  useEffect(() => {
    if (initialProjectId !== null) {
      setSelectedProjectId(initialProjectId);
    }
  }, [initialProjectId]);

  const reloadSession = useCallback(
    (revisit?: "unseen" | "skipped", skippedCount = 0) => {
      const activeUserId = sessionUserIdRef.current;
      if (activeUserId === null) {
        setReviewSession(EMPTY_SESSION);
        setReflectDraft(EMPTY_MOBILE_REFLECT_DRAFT);
        return;
      }
      const next = readVerifiedMobileReviewSession({
        sessionUserId: activeUserId,
        getStore: getMobileSpaceStore,
        projectId: selectedProjectId,
        limits: { recall: TODAY_REVIEW_LIMITS.recallLimit + skippedCount },
      });
      setReviewSession((previous) => {
        const resumed = resumeMobileReviewSession(previous, next);
        if (revisit !== "skipped") return resumed;
        return {
          ...resumed,
          items: [
            ...resumed.items.filter((item) =>
              resumed.skippedKeys.has(item.key),
            ),
            ...resumed.items.filter(
              (item) => !resumed.skippedKeys.has(item.key),
            ),
          ],
          skippedKeys: new Set<string>(),
        };
      });
    },
    [selectedProjectId],
  );

  useEffect(
    () => subscribeMobileSpaceView(() => reloadSession()),
    [reloadSession],
  );

  useFocusEffect(
    useCallback(() => {
      reloadSession();
    }, [reloadSession]),
  );

  useEffect(() => {
    reloadSession();
  }, [sessionUserId, selectedProjectId, reloadSession]);

  useEffect(() => {
    const subscription = Linking.addEventListener("url", ({ url }) => {
      setWidgetTracker((prev) =>
        receiveWidgetExposureUrl(prev, url, Date.now()),
      );
    });
    return () => {
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    setWidgetTracker((prev) =>
      receiveWidgetExposureRouteParams(
        prev,
        {
          source: widgetSource,
          subjectKind: widgetSubjectKind,
          subjectId: widgetSubjectId,
        },
        Date.now(),
      ),
    );
  }, [widgetSource, widgetSubjectKind, widgetSubjectId]);

  useEffect(() => {
    const opening = widgetTracker.pendingOpening;
    if (
      opening === null ||
      sessionUserId === null ||
      !reviewSession.authorized ||
      widgetTracker.lastHandledOpeningId === opening.openingId
    ) {
      return;
    }
    const outcome = recordMobileWidgetExposure({
      sessionUserId,
      getStore: getMobileSpaceStore,
      source: opening.source,
      subjectKind: opening.subjectKind,
      subjectId: opening.subjectId,
    });
    setWidgetTracker((prev) =>
      consumeWidgetExposureOpening(prev, opening.openingId),
    );
    if (outcome.kind === "recorded") {
      setStatusMessage("Opened from widget. Exposure logged without grading.");
      reloadSession();
    }
  }, [
    widgetTracker.pendingOpening,
    widgetTracker.lastHandledOpeningId,
    sessionUserId,
    reviewSession.authorized,
    reloadSession,
  ]);

  useEffect(() => {
    if (
      widgetSource === "widget" &&
      widgetTracker.pendingOpening === null &&
      widgetTracker.paramsConsumed
    ) {
      router.setParams({
        source: "",
        subjectKind: "",
        subjectId: "",
      });
    }
  }, [
    widgetSource,
    widgetTracker.pendingOpening,
    widgetTracker.paramsConsumed,
    router,
  ]);

  const available = reviewSession.items.filter(
    (item) => !reviewSession.skippedKeys.has(item.key),
  );
  const currentItem: MobileReviewQueueItem | null =
    available.find(
      (item) => modeFilter === "all" || item.kind === modeFilter,
    ) ?? null;
  const { skipped, unseen } = mobileReviewRemainder(reviewSession);
  const reviewed = reviewSession.completedKeys.size;
  const canContinue = unseen > 0 || available.length > 0;
  const hasSkipped = reviewSession.skippedKeys.size > 0;
  const currentEnrolment = currentItem
    ? reviewSession.enrolments.get(
        mobileLearningSubjectKey(currentItem.subject),
      )
    : undefined;
  const paused = [...reviewSession.enrolments.values()].filter(
    (entry) => entry.status === "paused",
  );
  const selectedProject = reviewSession.projects.find(
    (project) => project.id === selectedProjectId,
  );
  useAndroidBackLayers(() => [
    {
      kind: "reader_panel",
      active: panel !== null,
      dismiss: () => setPanel(null),
    },
    {
      kind: "detail",
      active: revealedCardKey !== null,
      dismiss: () => setRevealedCardKey(null),
    },
  ]);
  const visibleDraft = readMobileReflectDraftForItem(
    reflectDraft,
    activeOwnerKey,
    currentItem?.kind === "reflect" ? currentItem.key : null,
  );
  const isRevealed =
    currentItem !== null &&
    currentItem.kind === "recall" &&
    currentEnrolment !== undefined &&
    revealedCardKey === currentItem.key;

  const recallPreviews = useMemo(() => {
    if (
      currentItem === null ||
      currentItem.kind !== "recall" ||
      !isRevealed ||
      reviewSession.spaceId === null
    ) {
      return null;
    }
    const nowIso = new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const store = getMobileSpaceStore();
    const result = new Map<ReviewRating, string>();
    for (const rating of RATINGS) {
      const preview = previewMobileRecallGrade({
        store,
        spaceId: reviewSession.spaceId,
        card: currentItem.rawCard,
        rating: rating.value,
        reviewedAtIso: nowIso,
      });
      result.set(rating.value, formatMobileNextInterval(preview, nowMs));
    }
    return result;
  }, [currentItem, isRevealed, reviewSession.spaceId]);

  const handleSync = useCallback(async () => {
    const activeUserId = sessionUserIdRef.current;
    if (activeUserId === null) return;
    setRefreshing(true);
    setErrorMessage(null);
    try {
      const outcome = await refreshLibraryView({
        sessionUserId: activeUserId,
        getCurrentSessionUserId: () => sessionUserIdRef.current,
        getStore: getMobileSpaceStore,
        sync: () =>
          syncActiveMobileSpace({
            expectedUserId: activeUserId,
            confirmPendingChanges: confirmPendingSpaceSwitchChanges,
          }),
      });
      reloadSession();
      todayQuote.clearFeedback();
      await todayQuote.refresh({ silent: true });
      if (outcome.syncError !== null) {
        setErrorMessage(outcome.syncError);
      } else {
        setStatusMessage("Synced offline review queue.");
      }
    } finally {
      setRefreshing(false);
    }
  }, [reloadSession, todayQuote.clearFeedback, todayQuote.refresh]);

  function handleRediscoverContinue() {
    if (
      currentItem === null ||
      currentItem.kind !== "rediscover" ||
      sessionUserId === null
    ) {
      return;
    }
    setErrorMessage(null);
    todayQuote.clearFeedback();
    const outcome = recordMobileReviewEvent({
      sessionUserId,
      getStore: getMobileSpaceStore,
      event: {
        clientEventId: ClientEventIdSchema.parse(createReviewEventId()),
        mode: "rediscover",
        subject: currentItem.subject,
        reviewedAt: new Date().toISOString(),
      },
    });
    if (outcome.kind === "ok") {
      setStatusMessage("Rediscover logged offline.");
      const completedKey = currentItem.key;
      setReviewSession((prev) =>
        advanceMobileReviewSession(prev, completedKey),
      );
    } else if (outcome.kind === "invalid") {
      setErrorMessage(outcome.message);
    }
  }

  function handleSkip() {
    if (currentItem === null) return;
    setRevealedCardKey(null);
    setErrorMessage(null);
    todayQuote.clearFeedback();
    setStatusMessage("Skipped for this session. Due dates stay the same.");
    setReviewSession((previous) => ({
      ...previous,
      skippedKeys: new Set(previous.skippedKeys).add(currentItem.key),
    }));
  }

  function continueReview(revisit: "unseen" | "skipped") {
    setRevealedCardKey(null);
    setStatusMessage(null);
    setModeFilter("all");
    reloadSession(revisit, skipped);
  }

  function handleRateRecall(item: MobileRecallItem, rating: ReviewRating) {
    if (sessionUserId === null || !currentEnrolment || !isRevealed) return;
    setErrorMessage(null);
    todayQuote.clearFeedback();
    const reviewedAt = new Date().toISOString();
    const outcome = recordMobileReviewEvent({
      sessionUserId,
      getStore: getMobileSpaceStore,
      expectedRecall: {
        projectId: reviewSession.projectId,
        item,
        enrolment: currentEnrolment,
      },
      event: {
        clientEventId: ClientEventIdSchema.parse(createReviewEventId()),
        mode: "recall",
        cardId: item.cardId,
        rating,
        reviewedAt,
      },
    });
    if (outcome.kind === "ok") {
      const nextLabel =
        outcome.foldedCard !== null
          ? formatMobileNextInterval(outcome.foldedCard, Date.parse(reviewedAt))
          : "scheduled";
      setRevealedCardKey(null);
      setStatusMessage(`Grade queued. Estimated interval ${nextLabel}.`);
      setReviewSession((prev) => advanceMobileReviewSession(prev, item.key));
    } else if (outcome.kind === "invalid") {
      setErrorMessage(outcome.message);
      setRevealedCardKey(null);
      reloadSession();
    }
  }

  function handleSaveReflect() {
    if (
      currentItem === null ||
      currentItem.kind !== "reflect" ||
      sessionUserId === null ||
      activeOwnerKey === null
    ) {
      return;
    }
    setErrorMessage(null);
    todayQuote.clearFeedback();
    const resolvedTitle =
      visibleDraft.title.trim().length > 0
        ? visibleDraft.title.trim()
        : `Reflection on ${currentItem.title ?? "Highlight"}`;
    const outcome = saveMobileReflectNote({
      sessionUserId,
      getStore: getMobileSpaceStore,
      subject: currentItem.subject,
      title: resolvedTitle,
      bodyMarkdown: visibleDraft.body,
    });
    if (outcome.kind === "ok") {
      const completedKey = currentItem.key;
      setReflectDraft((prev) =>
        clearMobileReflectDraftForItem(prev, activeOwnerKey, completedKey),
      );
      setStatusMessage(
        "Saved Reflect Evergreen Note with source link and queued offline.",
      );
      setReviewSession((prev) =>
        advanceMobileReviewSession(prev, completedKey),
      );
    } else if (outcome.kind === "invalid") {
      setErrorMessage(outcome.message);
    }
  }

  function handleToggleEnrolment(entry: MobileReviewEnrolment) {
    if (sessionUserId === null) return;
    setErrorMessage(null);
    todayQuote.clearFeedback();
    const outcome = toggleMobileLearningEnrolment({
      sessionUserId,
      getStore: getMobileSpaceStore,
      subject: entry.subject,
      expected: entry,
      projectId: reviewSession.projectId,
      status: entry.status === "paused" ? "active" : "paused",
    });
    if (outcome.kind === "ok") {
      setRevealedCardKey(null);
      if (entry.status === "paused" && paused.length === 1) setPanel(null);
      setStatusMessage(
        entry.status === "paused"
          ? "Practice resumed. Waiting to sync."
          : "Practice paused. Waiting to sync.",
      );
    } else {
      setErrorMessage(
        "Practice changed. Check the current subject and try again.",
      );
      reloadSession();
    }
  }

  const highlightCandidates = useMemo(
    () =>
      reviewSession.linkCandidates
        .filter((candidate) => candidate.entityType === "highlight")
        .slice(0, 6),
    [reviewSession.linkCandidates],
  );

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      style={[styles.container, { backgroundColor: tokens.colors.background }]}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => void handleSync()}
        />
      }
    >
      {ending &&
      sessionUserId &&
      ending.entry.row.space_id === reviewSession.spaceId ? (
        <MobileRemovalSheet
          action={{ kind: "end_learning", subject: ending.entry.subject }}
          enrolment={ending.entry.row}
          sessionUserId={sessionUserId}
          onClose={() => setEnding(null)}
          onSaved={(_, status) => {
            setEnding(null);
            todayQuote.clearFeedback();
            setErrorMessage(null);
            if (status === "review") {
              setStatusMessage("Sync and review this change in Today.");
              return;
            }
            ending.endRound?.();
            setRevealedCardKey(null);
            if (ending.entry.status === "paused" && paused.length === 1)
              setPanel(null);
            setStatusMessage("Practice ended on this device. Pending sync.");
          }}
        />
      ) : null}
      <View style={styles.headerRow}>
        <View style={styles.headerText}>
          <Text
            accessibilityRole="header"
            style={[styles.heading, { color: tokens.colors.text }]}
          >
            Daily Review
          </Text>
          <Text style={[styles.subheading, { color: tokens.colors.textMuted }]}>
            {reviewSession.totalDueRecall} Recall due · {reviewed} reviewed
          </Text>
          {selectedProject ? (
            <Text style={{ color: tokens.colors.textMuted }}>
              {selectedProject.name}
            </Text>
          ) : null}
        </View>
        {reviewSession.authorized ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Session options"
            accessibilityState={{ expanded: panel === "options" }}
            onPress={() => setPanel(panel === "options" ? null : "options")}
            style={styles.optionsButton}
          >
            <Text style={[styles.buttonLabel, { color: tokens.colors.accent }]}>
              Session options
            </Text>
          </Pressable>
        ) : null}
      </View>
      {panel === "options" ? (
        <View style={styles.group}>
          <View style={styles.cardActionRow}>
            {MODE_TABS.map((tab) => (
              <ReviewFilter
                key={tab.value}
                role="tab"
                label={tab.label}
                selected={modeFilter === tab.value}
                onPress={() => {
                  setModeFilter(tab.value);
                  setPanel(null);
                  setRevealedCardKey(null);
                }}
              />
            ))}
          </View>
          {reviewSession.projects.length ? (
            <View style={styles.cardActionRow}>
              {[
                { id: null, name: "All Space", learningPaused: false },
                ...reviewSession.projects,
              ].map((project) => (
                <ReviewFilter
                  key={project.id ?? "all"}
                  role="button"
                  label={
                    project.learningPaused
                      ? `${project.name} (Paused)`
                      : project.name
                  }
                  selected={project.id === selectedProjectId}
                  onPress={() => {
                    setSelectedProjectId(project.id);
                    setPanel(null);
                    setRevealedCardKey(null);
                  }}
                />
              ))}
            </View>
          ) : null}
          <NativeActionButton
            label={
              reviewSession.pendingReviewEventCount
                ? `Sync (${reviewSession.pendingReviewEventCount})`
                : "Sync"
            }
            accessibilityLabel="Sync queued reviews"
            onPress={() => void handleSync()}
          />
        </View>
      ) : null}

      {statusMessage !== null || todayQuote.notice !== null ? (
        <View
          style={[
            styles.banner,
            {
              backgroundColor: tokens.colors.surfaceRaised,
              borderColor: tokens.colors.border,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.bannerText, { color: tokens.colors.success }]}
          >
            {todayQuote.notice ?? statusMessage}
          </Text>
        </View>
      ) : null}

      {errorMessage !== null || todayQuote.error !== null ? (
        <View
          style={[
            styles.banner,
            {
              backgroundColor: tokens.colors.surfaceRaised,
              borderColor: tokens.colors.danger,
              borderRadius: tokens.radii.small,
            },
          ]}
        >
          <Text
            accessibilityRole="alert"
            style={[styles.bannerText, { color: tokens.colors.danger }]}
          >
            {todayQuote.error ?? errorMessage}
          </Text>
        </View>
      ) : null}

      {paused.length > 0 ? (
        <View style={styles.group}>
          <NativeActionButton
            label={`Paused subjects (${paused.length})`}
            onPress={() => setPanel(panel === "paused" ? null : "paused")}
          />
          {panel === "paused"
            ? paused.map((entry) => (
                <View key={entry.row.id} style={styles.group}>
                  <Text style={{ color: tokens.colors.text }}>
                    {entry.label}
                  </Text>
                  <ReviewLearningActions
                    entry={entry}
                    onEnd={(entry) => setEnding({ entry })}
                    onChange={handleToggleEnrolment}
                  />
                </View>
              ))
            : null}
        </View>
      ) : null}
      {reviewSession.projectPaused ? (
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
          <Text style={[styles.badge, { color: tokens.colors.warning }]}>
            Project learning paused
          </Text>
          <Text style={[styles.front, { color: tokens.colors.text }]}>
            Learning is paused for this Project.
          </Text>
          <Text style={[styles.back, { color: tokens.colors.textMuted }]}>
            Resume Project learning or switch back to All Space to continue
            reviewing.
          </Text>
        </View>
      ) : currentItem === null ? (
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
          {canContinue || hasSkipped ? (
            <>
              <Text style={[styles.emptyTitle, { color: tokens.colors.text }]}>
                {reviewed} reviewed
              </Text>
              {reviewSession.totalDueRecall > 0 ? (
                <Text
                  style={[styles.emptyTitle, { color: tokens.colors.text }]}
                >
                  {reviewSession.totalDueRecall} more due
                </Text>
              ) : null}
              <Text
                accessibilityLiveRegion="polite"
                style={[styles.emptyBody, { color: tokens.colors.textMuted }]}
              >
                {reviewSession.totalDueRecall > 0
                  ? `${unseen} unseen · ${skipped} skipped`
                  : canContinue
                    ? "More to review in other modes."
                    : "Skipped for now."}
              </Text>
              {canContinue ? (
                <NativeActionButton
                  label="Continue"
                  onPress={() => continueReview("unseen")}
                />
              ) : null}
              {hasSkipped ? (
                <NativeActionButton
                  label="Review skipped"
                  onPress={() => continueReview("skipped")}
                />
              ) : null}
            </>
          ) : reviewSession.authorized && sessionUserId !== null ? (
            <MobileExtraPractice
              key={reviewSession.scope}
              session={reviewSession}
              sessionUserId={sessionUserId}
              headline={
                reviewed > 0
                  ? `Session complete · ${reviewed} reviewed`
                  : "All caught up for today."
              }
              onDone={() => router.replace("/(tabs)")}
              renderActions={(entry, end) => (
                <ReviewLearningActions
                  entry={entry}
                  onEnd={(entry) => setEnding({ entry, endRound: end })}
                  onChange={(selection) => {
                    end();
                    handleToggleEnrolment(selection);
                  }}
                />
              )}
            />
          ) : (
            <Text style={{ color: tokens.colors.text }}>
              Connect your Space to review.
            </Text>
          )}
        </View>
      ) : (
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
          <View style={styles.cardTopRow}>
            <Text style={[styles.badge, { color: tokens.colors.accent }]}>
              {currentItem.kind === "rediscover"
                ? "Rediscover"
                : currentItem.kind === "recall"
                  ? currentItem.mode === "cloze"
                    ? "Cloze Recall"
                    : "Q&A Recall"
                  : "Reflect"}
            </Text>
            {panel === "options" ? (
              <MobileReviewPinQuoteButton
                pinned={todayQuote.isSubjectPinned(currentItem.subject)}
                busy={todayQuote.busy}
                disabled={!todayQuote.canMutate}
                onToggle={() => {
                  setStatusMessage(null);
                  setErrorMessage(null);
                  void todayQuote.togglePin(currentItem.subject);
                }}
              />
            ) : null}
          </View>

          {currentItem.kind === "rediscover" ? (
            <>
              <Text style={[styles.source, { color: tokens.colors.textMuted }]}>
                {currentItem.title ?? "Almetia Space"}
              </Text>
              {currentItem.subject.kind === "note" ? (
                <MobileMarkdownContent markdown={currentItem.text} />
              ) : (
                <Text style={[styles.front, { color: tokens.colors.text }]}>
                  {currentItem.text}
                </Text>
              )}
              {currentItem.note !== null &&
              currentItem.note.trim().length > 0 ? (
                <MobileMarkdownContent markdown={currentItem.note} compact />
              ) : null}
              <Pressable
                accessibilityRole="button"
                style={[
                  styles.primaryButton,
                  {
                    backgroundColor: tokens.colors.accent,
                    borderRadius: tokens.radii.small,
                  },
                ]}
                onPress={handleRediscoverContinue}
              >
                <Text
                  style={[
                    styles.primaryButtonText,
                    { color: tokens.colors.onAccent },
                  ]}
                >
                  Continue
                </Text>
              </Pressable>
            </>
          ) : currentItem.kind === "recall" ? (
            <>
              <MobileReviewQuestion
                question={currentItem}
                revealed={isRevealed}
              />
              {!currentEnrolment ? (
                <Text style={{ color: tokens.colors.textMuted }}>
                  Sync this question before grading.
                </Text>
              ) : !isRevealed ? (
                <Pressable
                  accessibilityRole="button"
                  style={[
                    styles.primaryButton,
                    {
                      backgroundColor: tokens.colors.accent,
                      borderRadius: tokens.radii.small,
                    },
                  ]}
                  onPress={() => setRevealedCardKey(currentItem.key)}
                >
                  <Text
                    style={[
                      styles.primaryButtonText,
                      { color: tokens.colors.onAccent },
                    ]}
                  >
                    Reveal Answer
                  </Text>
                </Pressable>
              ) : (
                <View style={styles.ratingRow}>
                  {RATINGS.map((rating) => {
                    const previewLabel = recallPreviews?.get(rating.value);
                    const isGood = rating.value === 3;
                    return (
                      <Pressable
                        key={rating.value}
                        accessibilityRole="button"
                        accessibilityLabel={rating.label}
                        accessibilityHint={previewLabel}
                        style={[
                          styles.ratingButton,
                          {
                            borderColor: isGood
                              ? tokens.colors.accent
                              : tokens.colors.border,
                            backgroundColor: isGood
                              ? tokens.colors.accent
                              : tokens.colors.surfaceRaised,
                            borderRadius: tokens.radii.small,
                          },
                        ]}
                        onPress={() =>
                          handleRateRecall(currentItem, rating.value)
                        }
                      >
                        <Text
                          style={[
                            styles.ratingButtonText,
                            {
                              color: isGood
                                ? tokens.colors.onAccent
                                : tokens.colors.text,
                            },
                          ]}
                        >
                          {rating.label}
                        </Text>
                        {previewLabel !== undefined ? (
                          <Text
                            style={[
                              styles.ratingSubtext,
                              {
                                color: isGood
                                  ? tokens.colors.onAccent
                                  : tokens.colors.textMuted,
                              },
                            ]}
                          >
                            {previewLabel}
                          </Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              )}
            </>
          ) : (
            <>
              <Text style={[styles.source, { color: tokens.colors.textMuted }]}>
                {currentItem.title ?? "Reflect Prompt"}
              </Text>
              {currentItem.subject.kind === "note" ? (
                <MobileMarkdownContent markdown={currentItem.text} />
              ) : (
                <Text style={[styles.front, { color: tokens.colors.text }]}>
                  {currentItem.text}
                </Text>
              )}
              <TextInput
                accessibilityLabel="Reflect Note title"
                style={[
                  styles.input,
                  {
                    borderColor: tokens.colors.border,
                    backgroundColor: tokens.colors.surfaceRaised,
                    color: tokens.colors.text,
                    borderRadius: tokens.radii.small,
                  },
                ]}
                value={visibleDraft.title}
                onChangeText={(nextTitle) => {
                  if (activeOwnerKey === null) return;
                  const itemKey = currentItem.key;
                  setReflectDraft((prev) =>
                    updateMobileReflectDraftForItem(
                      prev,
                      activeOwnerKey,
                      itemKey,
                      { title: nextTitle },
                    ),
                  );
                }}
                placeholder={`Reflection on ${currentItem.title ?? "Highlight"}`}
                placeholderTextColor={tokens.colors.textFaint}
              />
              <MobileMarkdownEditor
                value={visibleDraft.body}
                onChange={(nextBody) => {
                  if (activeOwnerKey === null) return;
                  const itemKey = currentItem.key;
                  setReflectDraft((prev) =>
                    updateMobileReflectDraftForItem(
                      prev,
                      activeOwnerKey,
                      itemKey,
                      { body: nextBody },
                    ),
                  );
                }}
                documentKey={`reflect:${activeOwnerKey ?? "anon"}:${currentItem.key}`}
                placeholder="Synthesize in your own words. Source links automatically on save..."
                variant="full"
                minHeight={130}
                linkCandidates={reviewSession.linkCandidates}
                accessibilityLabel="Reflect Note editor"
              />
              {highlightCandidates.length > 0 ? (
                <View style={styles.citeSection}>
                  <Text
                    style={[
                      styles.citeHeading,
                      { color: tokens.colors.textMuted },
                    ]}
                  >
                    Quick cite Highlight
                  </Text>
                  <View style={styles.citeWrap}>
                    {highlightCandidates.map((candidate) => (
                      <Pressable
                        key={candidate.entityId}
                        accessibilityRole="button"
                        style={[
                          styles.citeChip,
                          {
                            borderColor: tokens.colors.border,
                            backgroundColor: tokens.colors.surfaceRaised,
                            borderRadius: tokens.radii.small,
                          },
                        ]}
                        onPress={() => {
                          if (activeOwnerKey === null) return;
                          const itemKey = currentItem.key;
                          setReflectDraft((prev) => {
                            const existing = readMobileReflectDraftForItem(
                              prev,
                              activeOwnerKey,
                              itemKey,
                            );
                            return updateMobileReflectDraftForItem(
                              prev,
                              activeOwnerKey,
                              itemKey,
                              {
                                body: appendMobileReflectCitation(
                                  existing.body,
                                  candidate,
                                ),
                              },
                            );
                          });
                        }}
                      >
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.citeChipText,
                            { color: tokens.colors.text },
                          ]}
                        >
                          + {candidate.label}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}
              <Pressable
                accessibilityRole="button"
                style={[
                  styles.primaryButton,
                  {
                    backgroundColor: tokens.colors.accent,
                    borderRadius: tokens.radii.small,
                  },
                ]}
                onPress={handleSaveReflect}
              >
                <Text
                  style={[
                    styles.primaryButtonText,
                    { color: tokens.colors.onAccent },
                  ]}
                >
                  Save Reflection Note
                </Text>
              </Pressable>
            </>
          )}
          <View style={styles.cardActionRow}>
            <NativeActionButton label="Skip" onPress={handleSkip} />
            {currentEnrolment ? (
              <ReviewLearningActions
                entry={currentEnrolment}
                onEnd={(entry) => setEnding({ entry })}
                onChange={handleToggleEnrolment}
              />
            ) : currentItem.kind !== "recall" ? (
              <Text style={{ color: tokens.colors.textMuted }}>
                Waiting to sync
              </Text>
            ) : null}
          </View>
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 36 },
  headerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 10,
  },
  headerText: { flexGrow: 1, flexShrink: 1, flexBasis: 140 },
  heading: { fontSize: 22, fontWeight: "700" },
  subheading: { fontSize: 14, marginTop: 2 },
  optionsButton: { minHeight: 44, justifyContent: "center" },
  buttonLabel: { fontSize: 14, fontWeight: "600" },
  group: { gap: 10 },
  filter: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 44,
    justifyContent: "center",
    maxWidth: "100%",
  },
  banner: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 8 },
  bannerText: { fontSize: 13, fontWeight: "500" },
  card: { borderWidth: 1, padding: 14, gap: 12 },
  cardTopRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
  },
  cardActionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  badge: {
    fontSize: 12,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  source: { fontSize: 12, fontWeight: "500" },
  front: { fontSize: 16, lineHeight: 23 },
  back: { fontSize: 14, lineHeight: 20 },
  emptyTitle: { fontSize: 16, fontWeight: "600" },
  emptyBody: { fontSize: 13, lineHeight: 19 },
  primaryButton: {
    minHeight: 44,
    justifyContent: "center",
    paddingVertical: 11,
    paddingHorizontal: 14,
    alignItems: "center",
  },
  primaryButtonText: { fontSize: 14, fontWeight: "600" },
  ratingRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  ratingButton: {
    flexGrow: 1,
    minWidth: 64,
    paddingHorizontal: 6,
    minHeight: 44,
    maxWidth: "100%",
    borderWidth: 1,
    paddingVertical: 10,
    alignItems: "center",
    gap: 2,
  },
  ratingButtonText: { fontSize: 13, fontWeight: "700" },
  ratingSubtext: { fontSize: 11 },
  input: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  citeSection: { gap: 6 },
  citeHeading: { fontSize: 12, fontWeight: "600" },
  citeWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  citeChip: {
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 5,
    maxWidth: "100%",
  },
  citeChipText: { fontSize: 12 },
});
