import { ClientEventIdSchema, type ReviewRating } from "@almetia/schemas";
import { createReviewEventId } from "@almetia/sqlite-sync";
import * as Linking from "expo-linking";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { GEIST_MOBILE_PALETTES } from "@/components/reader/geist-theme";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  advanceMobileReviewSession,
  appendMobileReflectCitation,
  clearMobileReflectDraftForItem,
  consumeWidgetExposureOpening,
  EMPTY_MOBILE_REFLECT_DRAFT,
  EMPTY_WIDGET_EXPOSURE_TRACKER_STATE,
  formatMobileClozePrompt,
  formatMobileNextInterval,
  type MobileRecallItem,
  type MobileReflectDraftState,
  type MobileReviewQueueItem,
  mobileReviewOwnerKey,
  previewMobileRecallGrade,
  readMobileReflectDraftForItem,
  readVerifiedMobileReviewSession,
  receiveWidgetExposureRouteParams,
  receiveWidgetExposureUrl,
  reconcileMobileReflectDraft,
  recordMobileReviewEvent,
  recordMobileWidgetExposure,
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

const LIGHT_GEIST = GEIST_MOBILE_PALETTES.light;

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
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

const EMPTY_SESSION: VerifiedMobileReviewSession = {
  authorized: false,
  spaceId: null,
  projectId: null,
  projectPaused: false,
  projects: [],
  totalDueRecall: 0,
  rediscover: [],
  recall: [],
  reflect: [],
  items: [],
  activeEnrolmentKeys: new Set(),
  linkCandidates: [],
  pendingReviewEventCount: 0,
};

export default function MobileRecallScreen() {
  const router = useRouter();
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
  const [reviewSession, setReviewSession] =
    useState<VerifiedMobileReviewSession>(EMPTY_SESSION);
  const [revealedCardKey, setRevealedCardKey] = useState<string | null>(null);
  const [reflectDraft, setReflectDraft] = useState<MobileReflectDraftState>(
    EMPTY_MOBILE_REFLECT_DRAFT,
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const previousOwnerKeyRef = useRef<string | null>(null);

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
    (projectOverride?: string | null) => {
      const activeUserId = sessionUserIdRef.current;
      if (activeUserId === null) {
        setReviewSession(EMPTY_SESSION);
        setReflectDraft(EMPTY_MOBILE_REFLECT_DRAFT);
        return;
      }
      const next = readVerifiedMobileReviewSession({
        sessionUserId: activeUserId,
        getStore: getMobileSpaceStore,
        projectId:
          projectOverride !== undefined ? projectOverride : selectedProjectId,
      });
      setReviewSession(next);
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

  const visibleItems = useMemo<readonly MobileReviewQueueItem[]>(() => {
    if (modeFilter === "all") {
      return reviewSession.items;
    }
    return reviewSession.items.filter((item) => item.kind === modeFilter);
  }, [modeFilter, reviewSession.items]);

  const currentItem = visibleItems[0] ?? null;
  const visibleDraft = readMobileReflectDraftForItem(
    reflectDraft,
    activeOwnerKey,
    currentItem?.kind === "reflect" ? currentItem.key : null,
  );
  const isRevealed =
    currentItem !== null &&
    currentItem.kind === "recall" &&
    revealedCardKey === currentItem.key;

  const recallPreviews = useMemo(() => {
    if (
      currentItem === null ||
      currentItem.kind !== "recall" ||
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
  }, [currentItem, reviewSession.spaceId]);

  const handleSync = useCallback(async () => {
    const activeUserId = sessionUserIdRef.current;
    if (activeUserId === null) {
      return;
    }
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
      if (outcome.syncError !== null) {
        setErrorMessage(outcome.syncError);
      } else {
        setStatusMessage("Synced offline review queue.");
      }
    } finally {
      setRefreshing(false);
    }
  }, [reloadSession]);

  function handleRediscoverContinue() {
    if (
      currentItem === null ||
      currentItem.kind !== "rediscover" ||
      sessionUserId === null
    ) {
      return;
    }
    setErrorMessage(null);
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

  function handleRateRecall(item: MobileRecallItem, rating: ReviewRating) {
    if (sessionUserId === null) return;
    setErrorMessage(null);
    const reviewedAt = new Date().toISOString();
    const outcome = recordMobileReviewEvent({
      sessionUserId,
      getStore: getMobileSpaceStore,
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
      setStatusMessage(`Recall graded (${nextLabel}). Queued for sync.`);
      setReviewSession((prev) => advanceMobileReviewSession(prev, item.key));
    } else if (outcome.kind === "invalid") {
      setErrorMessage(outcome.message);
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
        "Saved Reflect Evergreen Note and queued reflect event offline.",
      );
      setReviewSession((prev) =>
        advanceMobileReviewSession(prev, completedKey),
      );
    } else if (outcome.kind === "invalid") {
      setErrorMessage(outcome.message);
    }
  }

  function handleToggleEnrolment(enrol: boolean) {
    if (currentItem === null || sessionUserId === null) return;
    setErrorMessage(null);
    const outcome = toggleMobileLearningEnrolment({
      sessionUserId,
      getStore: getMobileSpaceStore,
      subject: currentItem.subject,
      status: enrol ? "active" : "paused",
    });
    if (outcome.kind === "ok") {
      setRevealedCardKey(null);
      setStatusMessage(
        enrol
          ? "Item enrolled in learning."
          : "Item paused from learning offline.",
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
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => void handleSync()}
        />
      }
    >
      <View style={styles.headerRow}>
        <View style={styles.headerText}>
          <Text style={styles.heading}>Daily Review</Text>
          <Text style={styles.subheading}>
            Rediscover ({reviewSession.rediscover.length}) · Recall (
            {reviewSession.recall.length}) · Reflect (
            {reviewSession.reflect.length})
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Sync queued reviews"
          style={styles.syncButton}
          onPress={() => void handleSync()}
        >
          <Text style={styles.syncButtonText}>
            {reviewSession.pendingReviewEventCount > 0
              ? `Sync (${String(reviewSession.pendingReviewEventCount)})`
              : "Sync"}
          </Text>
        </Pressable>
      </View>

      {reviewSession.projects.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.pillRow}
        >
          <Pressable
            accessibilityRole="button"
            style={[
              styles.pill,
              selectedProjectId === null && styles.pillActive,
            ]}
            onPress={() => {
              setSelectedProjectId(null);
              setRevealedCardKey(null);
            }}
          >
            <Text
              style={[
                styles.pillText,
                selectedProjectId === null && styles.pillTextActive,
              ]}
            >
              All Space
            </Text>
          </Pressable>
          {reviewSession.projects.map((project) => {
            const active = selectedProjectId === project.id;
            return (
              <Pressable
                key={project.id}
                accessibilityRole="button"
                style={[styles.pill, active && styles.pillActive]}
                onPress={() => {
                  setSelectedProjectId(project.id);
                  setRevealedCardKey(null);
                }}
              >
                <Text
                  style={[styles.pillText, active && styles.pillTextActive]}
                >
                  {project.learningPaused
                    ? `${project.name} (Paused)`
                    : project.name}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      <View style={styles.modeRow}>
        {MODE_TABS.map((tab) => {
          const active = modeFilter === tab.value;
          return (
            <Pressable
              key={tab.value}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              style={[styles.modeTab, active && styles.modeTabActive]}
              onPress={() => setModeFilter(tab.value)}
            >
              <Text
                style={[styles.modeTabText, active && styles.modeTabTextActive]}
              >
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {statusMessage !== null ? (
        <View style={styles.noticeBanner}>
          <Text style={styles.noticeText}>{statusMessage}</Text>
        </View>
      ) : null}

      {errorMessage !== null ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>{errorMessage}</Text>
        </View>
      ) : null}

      {reviewSession.projectPaused ? (
        <View style={styles.card}>
          <Text style={styles.badge}>Project learning paused</Text>
          <Text style={styles.front}>Learning is paused for this Project.</Text>
          <Text style={styles.back}>
            Resume Project learning or switch back to All Space to continue
            reviewing.
          </Text>
        </View>
      ) : currentItem === null ? (
        <View style={styles.card}>
          <Text style={styles.emptyTitle}>All caught up for today.</Text>
          <Text style={styles.emptyBody}>
            Enrol Highlights or Evergreen Notes to populate Rediscover, Recall,
            and Reflect offline.
          </Text>
        </View>
      ) : (
        <View style={styles.card}>
          <View style={styles.cardTopRow}>
            <Text style={styles.badge}>
              {currentItem.kind === "rediscover"
                ? "Rediscover"
                : currentItem.kind === "recall"
                  ? currentItem.mode === "cloze"
                    ? "Cloze Recall"
                    : "Q&A Recall"
                  : "Reflect"}
            </Text>
            <View style={styles.enrolRow}>
              <Text style={styles.enrolLabel}>Enrol in learning</Text>
              <Switch
                accessibilityLabel="Enrol in learning"
                value={currentItem.enrolled}
                onValueChange={handleToggleEnrolment}
              />
            </View>
          </View>

          {currentItem.kind === "rediscover" ? (
            <>
              <Text style={styles.source}>
                {currentItem.title ?? "Almetia Space"}
              </Text>
              <Text style={styles.front}>{currentItem.text}</Text>
              {currentItem.note !== null ? (
                <Text style={styles.back}>{currentItem.note}</Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                style={styles.primaryButton}
                onPress={handleRediscoverContinue}
              >
                <Text style={styles.primaryButtonText}>Continue</Text>
              </Pressable>
            </>
          ) : currentItem.kind === "recall" ? (
            <>
              <Text style={styles.source}>
                {currentItem.sourceTitle ?? "Almetia Space"}
              </Text>
              <Text style={styles.front}>
                {currentItem.mode === "cloze"
                  ? formatMobileClozePrompt(currentItem.front, isRevealed)
                  : currentItem.front}
              </Text>
              {isRevealed &&
              currentItem.mode === "qa" &&
              currentItem.back !== null ? (
                <Text style={styles.answerBox}>{currentItem.back}</Text>
              ) : null}
              {!isRevealed ? (
                <Pressable
                  accessibilityRole="button"
                  style={styles.primaryButton}
                  onPress={() => setRevealedCardKey(currentItem.key)}
                >
                  <Text style={styles.primaryButtonText}>Reveal Answer</Text>
                </Pressable>
              ) : (
                <View style={styles.ratingRow}>
                  {RATINGS.map((rating) => {
                    const previewLabel = recallPreviews?.get(rating.value);
                    return (
                      <Pressable
                        key={rating.value}
                        accessibilityRole="button"
                        style={[
                          styles.ratingButton,
                          rating.value === 3 && styles.goodButton,
                        ]}
                        onPress={() =>
                          handleRateRecall(currentItem, rating.value)
                        }
                      >
                        <Text
                          style={[
                            styles.ratingButtonText,
                            rating.value === 3 && styles.goodButtonText,
                          ]}
                        >
                          {rating.label}
                        </Text>
                        {previewLabel !== undefined ? (
                          <Text
                            style={[
                              styles.ratingSubtext,
                              rating.value === 3 && styles.goodButtonText,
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
              <Text style={styles.source}>
                {currentItem.title ?? "Reflect Prompt"}
              </Text>
              <Text style={styles.front}>{currentItem.text}</Text>
              <TextInput
                accessibilityLabel="Reflect Note title"
                style={styles.input}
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
                placeholderTextColor={LIGHT_GEIST.textMuted}
              />
              <TextInput
                accessibilityLabel="Reflect Note body"
                style={[styles.input, styles.multilineInput]}
                value={visibleDraft.body}
                onChangeText={(nextBody) => {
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
                multiline
                placeholder="Synthesize in your own words and cite Highlights below..."
                placeholderTextColor={LIGHT_GEIST.textMuted}
              />
              {highlightCandidates.length > 0 ? (
                <View style={styles.citeSection}>
                  <Text style={styles.citeHeading}>Cite Highlight</Text>
                  <View style={styles.citeWrap}>
                    {highlightCandidates.map((candidate) => (
                      <Pressable
                        key={candidate.entityId}
                        accessibilityRole="button"
                        style={styles.citeChip}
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
                                  "supports",
                                ),
                              },
                            );
                          });
                        }}
                      >
                        <Text style={styles.citeChipText} numberOfLines={1}>
                          + {candidate.label}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}
              <Pressable
                accessibilityRole="button"
                style={styles.primaryButton}
                onPress={handleSaveReflect}
              >
                <Text style={styles.primaryButtonText}>Save Reflect Note</Text>
              </Pressable>
            </>
          )}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: LIGHT_GEIST.background },
  content: { padding: 16, gap: 12 },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  headerText: { flex: 1, gap: 2 },
  heading: { fontSize: 22, fontWeight: "700", color: LIGHT_GEIST.text },
  subheading: { fontSize: 12, color: LIGHT_GEIST.textMuted },
  syncButton: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    backgroundColor: LIGHT_GEIST.surface,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  syncButtonText: {
    fontSize: 13,
    fontWeight: "600",
    color: LIGHT_GEIST.text,
  },
  pillRow: { gap: 8, paddingVertical: 2 },
  pill: {
    borderRadius: 999,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    backgroundColor: LIGHT_GEIST.surface,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  pillActive: {
    backgroundColor: LIGHT_GEIST.text,
    borderColor: LIGHT_GEIST.text,
  },
  pillText: { fontSize: 12, fontWeight: "600", color: LIGHT_GEIST.text },
  pillTextActive: { color: LIGHT_GEIST.surface },
  modeRow: { flexDirection: "row", gap: 6 },
  modeTab: {
    flex: 1,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    backgroundColor: LIGHT_GEIST.surface,
    paddingVertical: 8,
    alignItems: "center",
  },
  modeTabActive: {
    backgroundColor: LIGHT_GEIST.accent,
    borderColor: LIGHT_GEIST.accent,
  },
  modeTabText: {
    fontSize: 12,
    fontWeight: "600",
    color: LIGHT_GEIST.text,
  },
  modeTabTextActive: { color: "#ffffff" },
  noticeBanner: {
    borderRadius: 10,
    backgroundColor: "#e6f4ea",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  noticeText: { fontSize: 13, color: "#1d5b37" },
  errorBanner: {
    borderRadius: 10,
    backgroundColor: "#fdecea",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  errorText: { fontSize: 13, color: "#9c2b23" },
  card: {
    backgroundColor: LIGHT_GEIST.surface,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    padding: 18,
    gap: 12,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  badge: {
    fontSize: 12,
    fontWeight: "700",
    color: LIGHT_GEIST.accent,
    textTransform: "uppercase",
  },
  enrolRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  enrolLabel: { fontSize: 12, color: LIGHT_GEIST.textMuted },
  source: { fontSize: 12, fontWeight: "600", color: LIGHT_GEIST.accent },
  front: { fontSize: 18, lineHeight: 26, color: LIGHT_GEIST.text },
  back: { fontSize: 14, lineHeight: 20, color: LIGHT_GEIST.textMuted },
  answerBox: {
    borderRadius: 10,
    backgroundColor: "#f3f6f4",
    padding: 12,
    fontSize: 15,
    color: LIGHT_GEIST.text,
  },
  primaryButton: {
    borderRadius: 10,
    backgroundColor: "#2d6a4f",
    paddingVertical: 12,
    alignItems: "center",
  },
  primaryButtonText: { fontSize: 14, fontWeight: "600", color: "#ffffff" },
  ratingRow: { flexDirection: "row", gap: 8, marginTop: 4 },
  ratingButton: {
    flex: 1,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    paddingVertical: 10,
    alignItems: "center",
    gap: 2,
  },
  goodButton: { backgroundColor: "#2d6a4f", borderColor: "#2d6a4f" },
  ratingButtonText: {
    fontSize: 13,
    fontWeight: "600",
    color: LIGHT_GEIST.text,
  },
  ratingSubtext: { fontSize: 11, color: LIGHT_GEIST.textMuted },
  goodButtonText: { color: "#ffffff" },
  input: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    backgroundColor: LIGHT_GEIST.background,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: LIGHT_GEIST.text,
  },
  multilineInput: { minHeight: 100, textAlignVertical: "top" },
  citeSection: { gap: 6 },
  citeHeading: {
    fontSize: 12,
    fontWeight: "600",
    color: LIGHT_GEIST.textMuted,
  },
  citeWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  citeChip: {
    maxWidth: "100%",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: LIGHT_GEIST.border,
    backgroundColor: LIGHT_GEIST.background,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  citeChipText: { fontSize: 12, color: LIGHT_GEIST.text },
  emptyTitle: {
    fontSize: 16,
    fontWeight: "600",
    color: LIGHT_GEIST.text,
    textAlign: "center",
  },
  emptyBody: {
    fontSize: 13,
    color: LIGHT_GEIST.textMuted,
    textAlign: "center",
  },
});
