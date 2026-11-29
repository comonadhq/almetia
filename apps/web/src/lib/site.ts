export const SITE = {
  name: "Almetia",
  domain: "almetia.com",
  url: "https://almetia.com",
  portalUrl: "https://app.almetia.com",
  apiUrl: "https://api.almetia.com",
  openApiUrl: "https://api.almetia.com/v1/openapi.json",
  mcpUrl: "https://api.almetia.com/mcp",
  tagline: "Read deliberately. Keep what lasts.",
  description:
    "A personal reading inbox, Kindle highlight archive, dual-track FSRS recall deck, and Evergreen Second Brain with open REST and MCP doors.",
} as const;

export type WorkflowStageId = "triage" | "reader" | "recall" | "brain";

export type ClozeSegment =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "cloze"; readonly index: number; readonly answer: string };

const CLOZE_RE = /\{\{c(\d+)::([^}]+)\}\}/g;

export function parseClozeTemplate(template: string): readonly ClozeSegment[] {
  const segments: ClozeSegment[] = [];
  let cursor = 0;
  CLOZE_RE.lastIndex = 0;

  let match = CLOZE_RE.exec(template);
  while (match !== null) {
    if (match.index > cursor) {
      segments.push({
        kind: "text",
        value: template.slice(cursor, match.index),
      });
    }
    const rawIndex = match[1];
    const answer = match[2];
    if (rawIndex !== undefined && answer !== undefined) {
      segments.push({
        kind: "cloze",
        index: Number.parseInt(rawIndex, 10),
        answer,
      });
    }
    cursor = match.index + match[0].length;
    match = CLOZE_RE.exec(template);
  }

  if (cursor < template.length) {
    segments.push({ kind: "text", value: template.slice(cursor) });
  }

  return segments;
}

export type RecallRating = "again" | "hard" | "good" | "easy";

export interface RecallSchedulePreview {
  readonly rating: RecallRating;
  readonly label: string;
  readonly nextInterval: string;
  readonly stabilityDelta: string;
}

const RECALL_RATING_MAP: Record<RecallRating, RecallSchedulePreview> = {
  again: {
    rating: "again",
    label: "Again",
    nextInterval: "10 min",
    stabilityDelta: "Relearn",
  },
  hard: {
    rating: "hard",
    label: "Hard",
    nextInterval: "2 days",
    stabilityDelta: "×1.2 stability",
  },
  good: {
    rating: "good",
    label: "Good",
    nextInterval: "6 days",
    stabilityDelta: "90% retention",
  },
  easy: {
    rating: "easy",
    label: "Easy",
    nextInterval: "14 days",
    stabilityDelta: "×2.4 stability",
  },
};

export const RECALL_RATINGS: readonly RecallSchedulePreview[] = [
  RECALL_RATING_MAP.again,
  RECALL_RATING_MAP.hard,
  RECALL_RATING_MAP.good,
  RECALL_RATING_MAP.easy,
];

export function nextScheduleForRating(
  rating: RecallRating,
): RecallSchedulePreview {
  switch (rating) {
    case "again":
      return RECALL_RATING_MAP.again;
    case "hard":
      return RECALL_RATING_MAP.hard;
    case "good":
      return RECALL_RATING_MAP.good;
    case "easy":
      return RECALL_RATING_MAP.easy;
    default: {
      const exhaustive: never = rating;
      throw new Error(`Unhandled rating: ${String(exhaustive)}`);
    }
  }
}

export interface WorkflowStageMeta {
  readonly id: WorkflowStageId;
  readonly step: string;
  readonly label: string;
  readonly summary: string;
}

export const WORKFLOW_STAGES: readonly WorkflowStageMeta[] = [
  {
    id: "triage",
    step: "01",
    label: "Triage Queue",
    summary:
      "Separate reading queue state from long-term knowledge so clutter never leaks into search.",
  },
  {
    id: "reader",
    step: "02",
    label: "Reader & Highlights",
    summary:
      "Read clean extracted essays, import Kindle & Readwise archives, and promote key passages.",
  },
  {
    id: "recall",
    step: "03",
    label: "Dual-Track FSRS",
    summary:
      "Keep passive highlight serendipity at 82% retention and active cloze mastery at 90%.",
  },
  {
    id: "brain",
    step: "04",
    label: "Second Brain & MCP",
    summary:
      "Search Evergreen knowledge with hybrid FTS + pgvector RRF from the web, API, or any MCP agent.",
  },
];

export const SAMPLE_CLOZE_PROMPT =
  "Almetia keeps {{c1::reading_status}} separate from {{c2::brain_status}} so an unread bookmark never pollutes Second Brain retrieval.";
