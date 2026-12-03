import { describe, expect, test } from "bun:test";
import {
  ClientEventIdSchema,
  DEFAULT_DIGEST_SETTINGS,
  type DigestSettings,
} from "@almetia/schemas";
import {
  buildDigestPlan,
  computeDigestExposureEventId,
  type DigestCandidate,
  isDigestDueAt,
  renderDigestTelegram,
  resolveLocalScheduleSlot,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "./digest";

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_B = "22222222-2222-4222-8222-222222222222";
const SPACE_ID = "33333333-3333-4333-8333-333333333333";

function makeCandidate(
  index: number,
  overrides: Partial<DigestCandidate> = {},
): DigestCandidate {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  return {
    subjectKey: `highlight:${id}`,
    kind: "highlight",
    id,
    enrolled: true,
    pausedByProject: false,
    projectIds: [PROJECT_A],
    documentReadingStatus: "later",
    documentBrainStatus: "evergreen",
    isFavorite: false,
    lastSeenAt: null,
    createdAt: new Date("2026-11-01T10:00:00.000Z"),
    title: `Essay ${String(index)}`,
    author: "Author",
    text: `Excerpt number ${String(index)} about spaced retrieval.`,
    note: null,
    documentId: `99999999-9999-4999-8999-${String(index).padStart(12, "0")}`,
    ...overrides,
  };
}

describe("B27 pure digest planner and renderers [criterion:B27-ISOLATION-1] [prop:b27-digest-selection]", () => {
  test("honors maxItems (3 to 15), optional projectId filter, and excludes unread none or paused items", () => {
    const candidates: DigestCandidate[] = [
      ...Array.from({ length: 18 }, (_, i) => makeCandidate(i + 1)),
      makeCandidate(101, {
        documentReadingStatus: "inbox",
        documentBrainStatus: "none",
        text: "Unread inbox item must never appear in digest.",
      }),
      makeCandidate(102, {
        enrolled: false,
        text: "Unenrolled highlight must never appear.",
      }),
      makeCandidate(103, {
        pausedByProject: true,
        text: "Paused project highlight must not appear in unfiltered digest.",
      }),
      makeCandidate(104, {
        projectIds: [PROJECT_B],
        text: "Project B exclusive item.",
      }),
    ];

    const cappedHigh = buildDigestPlan({
      preferences: { ...DEFAULT_DIGEST_SETTINGS, enabled: true, maxItems: 15 },
      candidates,
      digestDate: "2026-12-03",
      now: new Date("2026-12-03T08:00:00.000Z"),
      maxItemsOverride: 25,
    });
    expect(cappedHigh.items).toHaveLength(15);
    expect(
      cappedHigh.items.some((item) => item.text.includes("Unread inbox")),
    ).toBe(false);
    expect(
      cappedHigh.items.some((item) => item.text.includes("Unenrolled")),
    ).toBe(false);
    expect(
      cappedHigh.items.some((item) => item.text.includes("Paused project")),
    ).toBe(false);

    const cappedLow = buildDigestPlan({
      preferences: { ...DEFAULT_DIGEST_SETTINGS, enabled: true, maxItems: 5 },
      candidates,
      digestDate: "2026-12-03",
      now: new Date("2026-12-03T08:00:00.000Z"),
      maxItemsOverride: 1,
    });
    expect(cappedLow.items).toHaveLength(3);

    const projectFiltered = buildDigestPlan({
      preferences: {
        ...DEFAULT_DIGEST_SETTINGS,
        enabled: true,
        maxItems: 5,
        projectId: PROJECT_B,
      },
      candidates,
      digestDate: "2026-12-03",
      now: new Date("2026-12-03T08:00:00.000Z"),
    });
    expect(projectFiltered.items).toHaveLength(1);
    expect(projectFiltered.items[0]?.text).toBe("Project B exclusive item.");
  });

  test("escapes HTML safely in email body and caps Telegram digest text at 4096 chars", () => {
    const longText = `<script>alert("xss")</script> ${"Spaced repetition strengthens long-term retention. ".repeat(12)}`;
    const candidates = Array.from({ length: 15 }, (_, i) =>
      makeCandidate(i + 1, {
        title: `<b>Title ${String(i + 1)}</b>`,
        author: `<img src=x onerror=alert(1)>`,
        text: longText,
        note: `<a href="javascript:evil()">note</a>`,
      }),
    );

    const plan = buildDigestPlan({
      preferences: { ...DEFAULT_DIGEST_SETTINGS, enabled: true, maxItems: 15 },
      candidates,
      digestDate: "2026-12-03",
      now: new Date("2026-12-03T08:00:00.000Z"),
    });

    expect(plan.html).not.toContain("<script>");
    expect(plan.html).not.toContain("<img ");
    expect(plan.html).toContain(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
    );
    expect(plan.html).toContain("&lt;b&gt;Title");
    expect(plan.telegramText.length).toBeLessThanOrEqual(
      TELEGRAM_MAX_MESSAGE_LENGTH,
    );
    expect(plan.items).toHaveLength(15);
    expect(plan.telegramItems.length).toBeGreaterThan(0);
    expect(plan.telegramItems.length).toBeLessThan(plan.items.length);
    for (const included of plan.telegramItems) {
      expect(plan.telegramText).toContain(included.openUrl);
    }
    const omitted = plan.items.slice(plan.telegramItems.length);
    expect(omitted.length).toBeGreaterThan(0);
    for (const excluded of omitted) {
      expect(plan.telegramText).not.toContain(excluded.openUrl);
    }
    expect(plan.telegramText).toContain(
      `…and ${String(omitted.length)} more in Almetia.`,
    );

    const prefixed = renderDigestTelegram({
      digestDate: "2026-12-03",
      cadence: "daily",
      items: plan.items,
      baseUrl: "https://app.almetia.com",
      headingPrefix: "[Test] ",
    });
    expect(prefixed.text).toStartWith("[Test] Almetia Daily Digest");
    expect(prefixed.text.length).toBeLessThanOrEqual(
      TELEGRAM_MAX_MESSAGE_LENGTH,
    );
    expect(prefixed.text).toContain(
      "Open Recall: https://app.almetia.com/recall",
    );
    expect(prefixed.includedItems.length).toBeLessThan(plan.items.length);
  });

  test("resolves IANA timezone schedule slots and produces deterministic RFC 4122 exposure UUIDs", () => {
    const nowUtc = new Date("2026-12-03T13:15:00.000Z");
    const nySlot = resolveLocalScheduleSlot(nowUtc, "America/New_York");
    expect(nySlot).toEqual({
      digestDate: "2026-12-03",
      localHour: 8,
      localDayOfWeek: 4,
    });

    const dailyPrefs: DigestSettings = {
      ...DEFAULT_DIGEST_SETTINGS,
      enabled: true,
      cadence: "daily",
      localSendHour: 8,
      timezone: "America/New_York",
    };
    expect(isDigestDueAt(dailyPrefs, nowUtc).due).toBe(true);
    expect(isDigestDueAt({ ...dailyPrefs, localSendHour: 9 }, nowUtc).due).toBe(
      false,
    );
    expect(
      isDigestDueAt({ ...dailyPrefs, cadence: "weekly", weeklyDay: 4 }, nowUtc)
        .due,
    ).toBe(true);
    expect(
      isDigestDueAt({ ...dailyPrefs, cadence: "weekly", weeklyDay: 1 }, nowUtc)
        .due,
    ).toBe(false);

    const uuidA = computeDigestExposureEventId(
      SPACE_ID,
      "2026-12-03",
      "email",
      "highlight:00000000-0000-4000-8000-000000000001",
    );
    const uuidB = computeDigestExposureEventId(
      SPACE_ID,
      "2026-12-03",
      "email",
      "highlight:00000000-0000-4000-8000-000000000001",
    );
    const uuidTelegram = computeDigestExposureEventId(
      SPACE_ID,
      "2026-12-03",
      "telegram",
      "highlight:00000000-0000-4000-8000-000000000001",
    );
    expect(ClientEventIdSchema.safeParse(uuidA).success).toBe(true);
    expect(uuidA).toBe(uuidB);
    expect(uuidA).not.toBe(uuidTelegram);
  });
});
