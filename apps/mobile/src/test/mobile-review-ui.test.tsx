import {
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";
import { ReviewEventRecordSyncOpSchema } from "@almetia/schemas";
import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import { readVerifiedMobileTodayView } from "../lib/mobile-parity";
import { resetMobileSpaceVerificationState } from "../lib/mobile-space-view";
import { syncMobileSessionUser } from "../lib/sync-lifecycle";
import {
  act,
  cleanup,
  fireEvent,
  getRecordedRouterPushes,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setMockScreenFocused,
  setTestColorScheme,
  setTestPlatformOs,
  setTestReduceMotion,
  setTestWindowDimensions,
  triggerMockHardwareBackPress,
} from "./native";

installMobileAppTestMocks();
mock.module("expo-linking", () => ({
  createURL: (path: string) => `almetia://${path}`,
  openURL: async () => true,
  canOpenURL: async () => true,
  addEventListener: () => ({ remove: () => {} }),
}));
const { default: MobileReviewScreen } = await import("../../app/(tabs)/review");
const { MobileThemeProvider } = await import("../theme/theme-context");

const user = "mobile-review-reader";
const spaceId = "11111111-1111-4111-8111-111111111101";
const now = "2026-12-21T12:00:00.000Z";
const due = "2026-12-20T09:00:00.000Z";
const highlightId = "22222222-2222-4222-8222-222222222201";
const noteId = "22222222-2222-4222-8222-222222222202";
const firstId = "33333333-3333-4333-8333-333333333301";
const secondId = "33333333-3333-4333-8333-333333333302";
let activeStore: LocalSpaceStore | undefined;

function cardId(n: number) {
  return `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;
}

async function openReview(
  cardCount: number,
  noteQuestion?: number,
  enrolment: "confirmed" | "paused" | "pending" = "confirmed",
) {
  setSystemTime(new Date(now));
  const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  activeStore = store;
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, user);
  syncMobileSessionUser(user);
  store.applyDelta({
    cursorSeq: 50,
    hasMore: false,
    documents: [],
    snapshots: [],
    notes: noteQuestion
      ? [
          {
            id: noteId,
            spaceId,
            title: "Migration",
            bodyMarkdown: "Birds fly south",
            slug: "migration",
            syncSeq: 32,
            updatedAt: due,
            deletedAt: null,
          },
        ]
      : [],
    highlights: [
      {
        id: highlightId,
        spaceId,
        documentId: null,
        text: "A passage about birds",
        note: null,
        color: null,
        locationStart: null,
        contentHash: "birds",
        syncSeq: 1,
        updatedAt: due,
        deletedAt: null,
      },
    ],
    learningEnrolments: [
      ...(enrolment !== "pending"
        ? [
            {
              id: firstId,
              spaceId,
              highlightId,
              noteId: null,
              status:
                enrolment === "paused"
                  ? ("paused" as const)
                  : ("active" as const),
              enrolledAt: due,
              syncSeq: 2,
              updatedAt: due,
              deletedAt: null,
            },
          ]
        : []),
      ...(noteQuestion
        ? [
            {
              id: secondId,
              spaceId,
              highlightId: null,
              noteId,
              status: "active" as const,
              enrolledAt: due,
              syncSeq: 33,
              updatedAt: due,
              deletedAt: null,
            },
          ]
        : []),
    ],
    recallCards: Array.from({ length: cardCount }, (_, i) => ({
      id: cardId(i + 1),
      spaceId,
      highlightId: noteQuestion === i + 1 ? null : highlightId,
      noteId: noteQuestion === i + 1 ? noteId : null,
      mode: "qa",
      front: `Question ${i + 1}`,
      back: `Answer ${i + 1}`,
      dueAt: due,
      reps: 0,
      muted: false,
      createdAt: due,
      updatedAt: due,
      syncSeq: i + 3,
      deletedAt: null,
    })),
  });
  if (enrolment === "pending") {
    store.enqueueSyncOp(
      {
        clientOpId: "90000000-0000-4000-8000-000000000001",
        kind: "learning.enrolment.set",
        subject: { kind: "highlight", highlightId },
        status: "active",
      },
      { spaceId },
    );
  }
  setMockMobileSpaceStore(store);
  setMockMobileAuthState({
    session: { user: { id: user, app_metadata: {} }, access_token: "" },
    userEmail: null,
    configured: true,
    loading: false,
  });
  render(
    <MobileThemeProvider>
      <MobileReviewScreen />
    </MobileThemeProvider>,
  );
  return store;
}

beforeEach(resetMobileSpaceVerificationState);

afterEach(() => {
  cleanup();
  activeStore?.close();
  activeStore = undefined;
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
  setSystemTime();
});

function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function grade(n: number, rating = "Good") {
  expect(screen.getByText(`Question ${n}`).textContent).toBe(`Question ${n}`);
  press("Reveal Answer");
  expect(screen.getByText(`Answer ${n}`).textContent).toBe(`Answer ${n}`);
  press(rating);
}

test("nine grades keep the unseen and skipped cards due on Today until each is graded [criterion:REVIEW] [control:mobile-review-remainder]", async () => {
  const store = await openReview(11, 2);
  const counts = () =>
    readVerifiedMobileTodayView({
      sessionUserId: user,
      getStore: () => store,
    }).reviewCounts;
  expect(counts()).toEqual({
    recall: 10,
    totalDueRecall: 11,
    dueTotal: 11,
    rediscover: 0,
    reflect: 0,
  });
  press("Skip");
  expect(store.listOutbox()).toEqual([]);
  for (let n = 2; n <= 10; n++) grade(n);
  expect(screen.getByText("9 reviewed").textContent).toBe("9 reviewed");
  expect(screen.getByText("2 more due").textContent).toBe("2 more due");
  expect(screen.getByText("1 unseen · 1 skipped").textContent).toBe(
    "1 unseen · 1 skipped",
  );
  expect(counts()).toEqual({
    recall: 2,
    totalDueRecall: 2,
    dueTotal: 2,
    rediscover: 0,
    reflect: 0,
  });
  press("Continue");
  grade(11);
  expect(screen.getByText("0 unseen · 1 skipped").textContent).toBe(
    "0 unseen · 1 skipped",
  );
  press("Review skipped");
  grade(1);
  expect(screen.getByText("Session complete · 11 reviewed").textContent).toBe(
    "Session complete · 11 reviewed",
  );
  expect(
    store.listOutbox().map((row) => {
      const { event } = ReviewEventRecordSyncOpSchema.parse(
        JSON.parse(row.payload_json),
      );
      return event.mode === "recall"
        ? [event.cardId, event.rating]
        : event.mode;
    }),
  ).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 1].map((n) => [cardId(n), 3]));
  expect(counts().dueTotal).toBe(0);
});

test("the first ten grades leave one more due. Back hides session options and the answer without a grade", async () => {
  setTestPlatformOs("android");
  const store = await openReview(11, 11);
  expect(screen.queryByRole("tab", { name: "Reflect" })).toBeNull();
  press("Session options");
  expect(screen.getByRole("tab", { name: "Reflect" }).textContent).toBe(
    "Reflect",
  );
  act(() => {
    expect(triggerMockHardwareBackPress()).toBe(true);
  });
  expect(screen.queryByRole("tab", { name: "Reflect" })).toBeNull();
  press("Reveal Answer");
  act(() => {
    expect(triggerMockHardwareBackPress()).toBe(true);
  });
  expect(screen.queryByText("Answer 1")).toBeNull();
  expect(store.listOutbox()).toEqual([]);
  for (let n = 1; n <= 10; n++) grade(n);
  expect(screen.getByText("1 more due").textContent).toBe("1 more due");
  expect(screen.getByText("1 unseen · 0 skipped").textContent).toBe(
    "1 unseen · 0 skipped",
  );
  press("Continue");
  grade(11);
  expect(store.listOutbox()).toHaveLength(11);
});

test("skipping an entire batch still reaches the next question without hiding the skipped questions", async () => {
  const store = await openReview(11);
  for (let n = 1; n <= 10; n++) press("Skip");
  expect(screen.getByText("1 unseen · 10 skipped").textContent).toBe(
    "1 unseen · 10 skipped",
  );
  press("Continue");
  grade(11);
  expect(screen.getByText("0 unseen · 10 skipped").textContent).toBe(
    "0 unseen · 10 skipped",
  );
  press("Review skipped");
  expect(screen.getByText("Question 1").textContent).toBe("Question 1");
  expect(store.listOutbox()).toHaveLength(1);
});

test("a pending first enrolment shows a sync instruction before the reader can reveal, grade or pause", async () => {
  const store = await openReview(1, undefined, "pending");
  const before = store.listOutbox();
  expect(screen.getByText("Question 1").textContent).toBe("Question 1");
  expect(
    screen.getByText("Sync this question before grading.").textContent,
  ).toBe("Sync this question before grading.");
  for (const name of ["Reveal Answer", "Good", "Pause"]) {
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
  press("Skip");
  expect(screen.getByText("0 unseen · 1 skipped").textContent).toBe(
    "0 unseen · 1 skipped",
  );
  expect(store.listOutbox()).toEqual(before);
});

test("offline Pause and Resume bind each visible enrolment despite the clock moving backwards [control:mobile-review-resume]", async () => {
  setTestPlatformOs("android");
  const store = await openReview(2, 2);
  const before = store.listRecallCards();
  press("Pause");
  expect(screen.getByText("Question 2").textContent).toBe("Question 2");
  press("Pause");
  const subjects = [
    {
      enrolmentId: firstId,
      baseSyncSeq: 2,
      subject: { kind: "highlight", highlightId },
    },
    {
      enrolmentId: secondId,
      baseSyncSeq: 33,
      subject: { kind: "note", noteId },
    },
  ] as const;
  function expectCommands(status: "active" | "paused") {
    const outbox = store.listOutbox();
    expect(outbox.map((row): unknown => JSON.parse(row.payload_json))).toEqual(
      subjects.map((subject, index) => ({
        ...subject,
        status,
        clientOpId: outbox[index]?.id,
        kind: "learning.enrolment.set",
        baseUpdatedAt: due,
      })),
    );
  }
  expectCommands("paused");
  cleanup();
  render(<MobileReviewScreen />);
  press("Paused subjects (2)");
  expect(screen.getByText("A passage about birds").textContent).toBe(
    "A passage about birds",
  );
  act(() => {
    expect(triggerMockHardwareBackPress()).toBe(true);
  });
  expect(screen.queryByText("A passage about birds")).toBeNull();
  setSystemTime(new Date("2026-12-21T01:00:00.000Z"));
  press("Paused subjects (2)");
  press("Resume A passage about birds");
  press("Resume Migration");
  expectCommands("active");
  expect(screen.getByText("Question 1").textContent).toBe("Question 1");
  expect(store.listRecallCards()).toEqual(before);
  expect(store.listReviewEvents()).toEqual([]);
});

test("Pause in Extra Practice closes the question and preserves its scheduled grade", async () => {
  const store = await openReview(1);
  grade(1);
  const before = store.listRecallCards();
  const grades = [...store.listOutbox()];
  expect(grades.map((row) => row.kind)).toEqual(["review.event.record"]);
  press("Practise five more");
  press("Reveal Answer");
  press("Pause");
  expect(screen.queryByText("Answer 1")).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Practise five more" }),
  ).toBeNull();
  press("Paused subjects (1)");
  press("Resume A passage about birds");
  press("Practise five more");
  expect(screen.queryByText("Answer 1")).toBeNull();
  expect(screen.getByText("Question 1").textContent).toBe("Question 1");
  expect(store.listRecallCards()).toEqual(before);
  expect(
    store.listOutbox().filter((row) => row.kind === "review.event.record"),
  ).toEqual(grades);
});

test("Extra Practice starts with the recent miss, explains short sets and leaves the queue and cards unchanged [control:mobile-review-extra]", async () => {
  setTestPlatformOs("android");
  setTestColorScheme("dark");
  setTestReduceMotion(true);
  setTestWindowDimensions({ width: 320, height: 680, fontScale: 2, scale: 2 });
  const store = await openReview(6);
  for (let n = 1; n <= 5; n++) grade(n);
  grade(6, "Again");
  const snapshot = () => ({
    cards: store.listRecallCards(),
    outbox: store.listOutbox(),
    events: store.listReviewEvents(),
    counts: readVerifiedMobileTodayView({
      sessionUserId: user,
      getStore: () => store,
    }).reviewCounts,
  });
  const before = snapshot();
  expect(before.outbox).toHaveLength(6);
  expect(before.counts.totalDueRecall).toBe(0);
  press("Practise five more");
  for (const n of [6, 1, 2, 3, 4]) {
    expect(screen.getByText(`Question ${n}`).textContent).toBe(`Question ${n}`);
    expect(screen.queryByText(`Answer ${n}`)).toBeNull();
    press("Reveal Answer");
    if (n === 6) {
      fireEvent.click(screen.getByRole("link", { name: "Open source" }));
      expect(getRecordedRouterPushes()).toEqual([
        { pathname: "/highlights", params: { highlightId } },
      ]);
      act(() => setMockScreenFocused(false));
      act(() => setMockScreenFocused(true));
    }
    expect(screen.getByText(`Answer ${n}`).textContent).toBe(`Answer ${n}`);
    expect(screen.queryByRole("button", { name: "Good" })).toBeNull();
    press(n === 4 ? "Finish practice" : "Next question");
  }
  expect(screen.getByText("5 questions practised").textContent).toBe(
    "5 questions practised",
  );
  fireEvent.change(screen.getByLabelText("Topic (optional)"), {
    target: { value: "answer 5" },
  });
  press("Practise five more");
  expect(
    screen.getByText("Only 1 question matches this selection.").textContent,
  ).toBe("Only 1 question matches this selection.");
  expect(screen.getByText("Question 5").textContent).toBe("Question 5");
  act(() => {
    expect(triggerMockHardwareBackPress()).toBe(true);
  });
  expect(screen.getByText("Session complete · 6 reviewed").textContent).toBe(
    "Session complete · 6 reviewed",
  );
  expect(snapshot()).toEqual(before);
});

test.each(["confirmed", "paused"] as const)(
  "remove %s practice after preview and keep the other subject due [control:mobile-review-end]",
  async (status) => {
    const store = await openReview(3, 3, status);
    const before = store.listRecallCards();
    if (status === "paused") press("Paused subjects (1)");
    const action =
      status === "paused"
        ? "Remove from memory A passage about birds"
        : "Remove from memory";
    press(action);
    expect(screen.getByText(/Retire 2 cards/)).toBeTruthy();
    press("Cancel removal");
    expect(store.listOutbox()).toHaveLength(0);
    expect(store.listRecallCards()).toEqual(before);
    press(action);
    press("Confirm Remove from memory");
    expect(screen.getByText("Question 3")).toBeTruthy();
    expect(store.listRecallCards()).toEqual(
      before.filter((c) => c.note_id === noteId),
    );
    expect(store.getHighlightById(highlightId, spaceId)?.text).toBe(
      "A passage about birds",
    );
    expect(store.listReviewEvents()).toEqual([]);
    expect(store.listOutbox().map((row) => row.kind)).toEqual([
      "removal.confirm",
    ]);
    expect(
      readVerifiedMobileTodayView({
        sessionUserId: user,
        getStore: () => store,
        nowIso: now,
      }).reviewCounts.totalDueRecall,
    ).toBe(1);
  },
);

test("pending Pause must sync before the reader can retire that enrolment", async () => {
  await openReview(1);
  press("Pause");
  press("Paused subjects (1)");
  expect(screen.queryByLabelText(/Remove from memory/)).toBeNull();
  expect(screen.getByLabelText("Resume A passage about birds")).toBeTruthy();
});
