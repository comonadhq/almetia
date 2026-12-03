import {
  type BrainState,
  type DigestCadence,
  type DigestChannel,
  type DigestPreviewItem,
  type DigestSettings,
  isValidIanaTimeZone,
  MAX_DIGEST_ITEMS,
  MIN_DIGEST_ITEMS,
  type TriageState,
} from "@almetia/schemas";
import { isUnreadNoneDocument } from "./scheduler";

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096 as const;
const DEFAULT_APP_BASE_URL = "https://app.almetia.com";
const MS_PER_DAY = 86_400_000;

export interface DigestCandidate {
  readonly subjectKey: string;
  readonly kind: "highlight" | "note";
  readonly id: string;
  readonly enrolled: boolean;
  readonly pausedByProject?: boolean;
  readonly projectIds?: readonly string[];
  readonly documentReadingStatus?: TriageState | string | null;
  readonly documentBrainStatus?: BrainState | string | null;
  readonly isFavorite?: boolean;
  readonly lastSeenAt: Date | null;
  readonly createdAt: Date;
  readonly title: string | null;
  readonly author: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly documentId: string | null;
}

export interface DigestPlanInput {
  readonly preferences: DigestSettings;
  readonly candidates: readonly DigestCandidate[];
  readonly digestDate: string;
  readonly now: Date;
  readonly appBaseUrl?: string;
  readonly maxItemsOverride?: number;
  readonly projectIdOverride?: string | null;
}

export interface DigestDeliveryPlan {
  readonly digestDate: string;
  readonly cadence: DigestCadence;
  readonly timezone: string;
  readonly projectId: string | null;
  readonly subject: string;
  readonly items: readonly DigestPreviewItem[];
  readonly telegramItems: readonly DigestPreviewItem[];
  readonly html: string;
  readonly plainText: string;
  readonly telegramText: string;
}

export interface RenderedTelegramDigest {
  readonly text: string;
  readonly includedItems: readonly DigestPreviewItem[];
}

export interface LocalScheduleSlot {
  readonly digestDate: string;
  readonly localHour: number;
  readonly localDayOfWeek: number;
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function sanitizeBaseUrl(raw?: string): string {
  const candidate = raw?.trim();
  if (candidate === undefined || candidate.length === 0) {
    return DEFAULT_APP_BASE_URL;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return DEFAULT_APP_BASE_URL;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return DEFAULT_APP_BASE_URL;
  }
}

export function escapeDigestHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function deterministicUnitHash(seed: number, key: string): number {
  let hash = (seed ^ 0x811c9dc5) >>> 0;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash / 0x100000000;
}

function fnv1a32(seed: number, input: string): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/** Computes a deterministic RFC 4122 UUID for one digest exposure event. */
export function computeDigestExposureEventId(
  spaceId: string,
  digestDate: string,
  channel: DigestChannel,
  subjectKey: string,
): string {
  const material = `almetia:digest-exposure:v1:${spaceId}:${digestDate}:${channel}:${subjectKey}`;
  const w0 = fnv1a32(0x811c9dc5, `0:${material}`);
  const w1 = fnv1a32(0x9e3779b9, `1:${material}`);
  const w2 = fnv1a32(0x85ebca6b, `2:${material}`);
  const w3 = fnv1a32(0xc2b2ae35, `3:${material}`);

  const p1 = w0.toString(16).padStart(8, "0");
  const p2 = ((w1 >>> 16) & 0xffff).toString(16).padStart(4, "0");
  const p3 = ((w1 & 0x0fff) | 0x5000).toString(16).padStart(4, "0");
  const p4 = (((w2 >>> 16) & 0x3fff) | 0x8000).toString(16).padStart(4, "0");
  const p5 =
    (w2 & 0xffff).toString(16).padStart(4, "0") +
    w3.toString(16).padStart(8, "0");

  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

/** Resolves local calendar date, hour (0..23), and weekday (0..6) in a Space timezone. */
export function resolveLocalScheduleSlot(
  now: Date,
  timezone: string,
): LocalScheduleSlot {
  const safeTz = isValidIanaTimeZone(timezone) ? timezone.trim() : "UTC";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(now);

  let year = "1970";
  let month = "01";
  let day = "01";
  let localHour = 0;
  let localDayOfWeek = 0;

  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") {
      const parsed = Number.parseInt(part.value, 10);
      localHour = Number.isFinite(parsed) ? parsed % 24 : 0;
    } else if (part.type === "weekday") {
      localDayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
    }
  }

  return {
    digestDate: `${year}-${month}-${day}`,
    localHour,
    localDayOfWeek,
  };
}

/** Determines whether a Space's configured digest schedule is due at `now`. */
export function isDigestDueAt(
  preferences: DigestSettings,
  now: Date,
): LocalScheduleSlot & { readonly due: boolean } {
  const slot = resolveLocalScheduleSlot(now, preferences.timezone);
  if (!preferences.enabled) {
    return { ...slot, due: false };
  }
  if (slot.localHour !== preferences.localSendHour) {
    return { ...slot, due: false };
  }
  if (
    preferences.cadence === "weekly" &&
    slot.localDayOfWeek !== preferences.weeklyDay
  ) {
    return { ...slot, due: false };
  }
  return { ...slot, due: true };
}

function buildItemOpenUrl(baseUrl: string, candidate: DigestCandidate): string {
  if (candidate.kind === "note") {
    return `${baseUrl}/notes/${encodeURIComponent(candidate.id)}`;
  }
  if (candidate.documentId !== null) {
    return `${baseUrl}/documents/${encodeURIComponent(candidate.documentId)}`;
  }
  return `${baseUrl}/highlights`;
}

function compactExcerpt(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function renderDigestEmailHtml(input: {
  readonly subject: string;
  readonly digestDate: string;
  readonly cadence: DigestCadence;
  readonly items: readonly DigestPreviewItem[];
  readonly baseUrl: string;
}): string {
  const heading =
    input.cadence === "weekly" ? "Weekly Study Digest" : "Daily Study Digest";
  const escapedHeading = escapeDigestHtml(heading);
  const escapedDate = escapeDigestHtml(input.digestDate);
  const recallHref = escapeDigestHtml(`${input.baseUrl}/recall`);

  if (input.items.length === 0) {
    return [
      "<!doctype html>",
      '<html lang="en"><body>',
      `<h1>${escapedHeading} (${escapedDate})</h1>`,
      "<p>No eligible Highlights or Evergreen Notes are ready for this digest.</p>",
      `<p><a href="${recallHref}">Open Recall in Almetia</a></p>`,
      "</body></html>",
    ].join("\n");
  }

  const itemBlocks = input.items.map((item, index) => {
    const sourceLabel = item.title
      ? item.author
        ? `${item.title} — ${item.author}`
        : item.title
      : item.kind === "note"
        ? "Evergreen Note"
        : "Highlight";
    const escapedSource = escapeDigestHtml(sourceLabel);
    const escapedText = escapeDigestHtml(compactExcerpt(item.text, 600));
    const escapedNote =
      item.note !== null && item.note.trim().length > 0
        ? `<p><em>Note:</em> ${escapeDigestHtml(compactExcerpt(item.note, 280))}</p>`
        : "";
    const escapedHref = escapeDigestHtml(item.openUrl);

    return [
      `<section data-digest-item="${String(index + 1)}">`,
      `  <h2>${String(index + 1)}. ${escapedSource}</h2>`,
      `  <blockquote>${escapedText}</blockquote>`,
      ...(escapedNote.length > 0 ? [`  ${escapedNote}`] : []),
      `  <p><a href="${escapedHref}">Open in Almetia</a></p>`,
      "</section>",
    ].join("\n");
  });

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8" />',
    `  <title>${escapeDigestHtml(input.subject)}</title>`,
    "</head>",
    "<body>",
    `  <h1>${escapedHeading} (${escapedDate})</h1>`,
    "  <p>A passive revisit from your active learning library. Viewing this digest does not change your FSRS schedule.</p>",
    ...itemBlocks,
    `  <footer><p><a href="${recallHref}">Start today&#39;s Recall session</a></p></footer>`,
    "</body>",
    "</html>",
  ].join("\n");
}

function renderDigestPlainText(input: {
  readonly digestDate: string;
  readonly cadence: DigestCadence;
  readonly items: readonly DigestPreviewItem[];
  readonly baseUrl: string;
}): string {
  const heading =
    input.cadence === "weekly" ? "Weekly Study Digest" : "Daily Study Digest";
  if (input.items.length === 0) {
    return `${heading} (${input.digestDate})\n\nNo eligible Highlights or Evergreen Notes are ready for this digest.\n\nOpen Almetia: ${input.baseUrl}/recall`;
  }
  const lines: string[] = [
    `${heading} (${input.digestDate})`,
    "Passive revisit only. Your FSRS schedule stays unchanged.",
    "",
  ];
  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    if (item === undefined) continue;
    const header = item.title
      ? item.author
        ? `${item.title} — ${item.author}`
        : item.title
      : item.kind === "note"
        ? "Evergreen Note"
        : "Highlight";
    lines.push(`${String(i + 1)}. ${header}`);
    lines.push(compactExcerpt(item.text, 600));
    if (item.note !== null && item.note.trim().length > 0) {
      lines.push(`Note: ${compactExcerpt(item.note, 280)}`);
    }
    lines.push(item.openUrl);
    lines.push("");
  }
  lines.push(`Start Recall: ${input.baseUrl}/recall`);
  return lines.join("\n").trim();
}

/** Renders a Telegram digest strictly bounded to 4096 characters with its included item subset. */
export function renderDigestTelegram(input: {
  readonly digestDate: string;
  readonly cadence: DigestCadence;
  readonly items: readonly DigestPreviewItem[];
  readonly baseUrl?: string | undefined;
  readonly headingPrefix?: string | undefined;
}): RenderedTelegramDigest {
  const baseUrl = sanitizeBaseUrl(input.baseUrl);
  const baseHeading =
    input.cadence === "weekly"
      ? `Almetia Weekly Digest (${input.digestDate})`
      : `Almetia Daily Digest (${input.digestDate})`;
  const heading = `${input.headingPrefix ?? ""}${baseHeading}`;
  const footer = `Open Recall: ${baseUrl}/recall`;

  if (input.items.length === 0) {
    return {
      text: `${heading}\n\nNo eligible items today.\n${footer}`.slice(
        0,
        TELEGRAM_MAX_MESSAGE_LENGTH,
      ),
      includedItems: [],
    };
  }

  const sections: string[] = [heading];
  const includedItems: DigestPreviewItem[] = [];
  let currentLength = heading.length;
  const footerAdditionLength = 2 + footer.length;

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    if (item === undefined) continue;
    const header = item.title
      ? item.author
        ? `${item.title} (${item.author})`
        : item.title
      : item.kind === "note"
        ? "Evergreen Note"
        : "Highlight";
    const block = [
      `${String(i + 1)}. ${compactExcerpt(header, 120)}`,
      compactExcerpt(item.text, 280),
      item.openUrl,
    ].join("\n");

    const addition = `\n\n${block}`;
    const remainingAfter = input.items.length - i - 1;
    const reservedMoreLength =
      remainingAfter > 0
        ? `\n\n…and ${String(remainingAfter)} more in Almetia.`.length
        : 0;
    if (
      currentLength +
        addition.length +
        reservedMoreLength +
        footerAdditionLength >
      TELEGRAM_MAX_MESSAGE_LENGTH
    ) {
      const remaining = input.items.length - i;
      const moreLine = `\n\n…and ${String(remaining)} more in Almetia.`;
      if (
        currentLength + moreLine.length + footerAdditionLength <=
        TELEGRAM_MAX_MESSAGE_LENGTH
      ) {
        sections.push(moreLine.trimStart());
      }
      break;
    }
    sections.push(block);
    includedItems.push(item);
    currentLength += addition.length;
  }

  sections.push(footer);
  const result = sections.join("\n\n");
  if (result.length <= TELEGRAM_MAX_MESSAGE_LENGTH) {
    return { text: result, includedItems };
  }
  return {
    text: `${result.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH - 1)}…`,
    includedItems,
  };
}

/** Renders a Telegram digest message strictly bounded to 4096 characters. */
export function renderDigestTelegramText(input: {
  readonly digestDate: string;
  readonly cadence: DigestCadence;
  readonly items: readonly DigestPreviewItem[];
  readonly baseUrl: string;
}): string {
  return renderDigestTelegram(input).text;
}

/** Builds a deterministic, exposure-only Study Digest plan and channel renderings. */
export function buildDigestPlan(input: DigestPlanInput): DigestDeliveryPlan {
  const baseUrl = sanitizeBaseUrl(input.appBaseUrl);
  const projectId =
    input.projectIdOverride !== undefined
      ? input.projectIdOverride
      : input.preferences.projectId;
  const rawLimit = input.maxItemsOverride ?? input.preferences.maxItems;
  const maxItems = Math.min(
    MAX_DIGEST_ITEMS,
    Math.max(MIN_DIGEST_ITEMS, Math.trunc(rawLimit)),
  );
  const seed = Number.parseInt(input.digestDate.replaceAll("-", ""), 10) || 1;
  const nowMs = input.now.getTime();

  const eligibleByKey = new Map<string, DigestCandidate>();
  for (const candidate of input.candidates) {
    if (!candidate.enrolled) continue;
    if (
      isUnreadNoneDocument(
        candidate.documentReadingStatus,
        candidate.documentBrainStatus,
      )
    ) {
      continue;
    }
    if (projectId !== null) {
      if (
        candidate.projectIds === undefined ||
        !candidate.projectIds.includes(projectId)
      ) {
        continue;
      }
    } else if (candidate.pausedByProject === true) {
      continue;
    }
    if (candidate.text.trim().length === 0) continue;
    if (!eligibleByKey.has(candidate.subjectKey)) {
      eligibleByKey.set(candidate.subjectKey, candidate);
    }
  }

  const scored = [...eligibleByKey.values()].map((candidate) => {
    const recencyDays =
      candidate.lastSeenAt === null
        ? 365
        : Math.min(
            365,
            Math.max(0, (nowMs - candidate.lastSeenAt.getTime()) / MS_PER_DAY),
          );
    const favoriteBonus = candidate.isFavorite === true ? 14 : 0;
    const noise =
      deterministicUnitHash(seed, `digest:${candidate.subjectKey}`) * 21;
    return {
      candidate,
      score: recencyDays + favoriteBonus + noise,
    };
  });

  scored.sort((left, right) => {
    const delta = right.score - left.score;
    if (delta !== 0) return delta;
    if (left.candidate.subjectKey < right.candidate.subjectKey) return -1;
    if (left.candidate.subjectKey > right.candidate.subjectKey) return 1;
    return 0;
  });

  const items: DigestPreviewItem[] = scored
    .slice(0, maxItems)
    .map(({ candidate }) => ({
      subjectKey: candidate.subjectKey,
      kind: candidate.kind,
      id: candidate.id,
      title: candidate.title,
      author: candidate.author,
      text: candidate.text,
      note: candidate.note,
      documentId: candidate.documentId,
      openUrl: buildItemOpenUrl(baseUrl, candidate),
    }));

  const cadence = input.preferences.cadence;
  const subject =
    cadence === "weekly"
      ? `Almetia Weekly Digest (${input.digestDate})`
      : `Almetia Daily Digest (${input.digestDate})`;

  const telegramRendered = renderDigestTelegram({
    digestDate: input.digestDate,
    cadence,
    items,
    baseUrl,
  });

  return {
    digestDate: input.digestDate,
    cadence,
    timezone: input.preferences.timezone,
    projectId,
    subject,
    items,
    telegramItems: telegramRendered.includedItems,
    html: renderDigestEmailHtml({
      subject,
      digestDate: input.digestDate,
      cadence,
      items,
      baseUrl,
    }),
    plainText: renderDigestPlainText({
      digestDate: input.digestDate,
      cadence,
      items,
      baseUrl,
    }),
    telegramText: telegramRendered.text,
  };
}
