import {
  type ApiScope,
  DEFAULT_GAME_ROUNDS,
  DEFAULT_PODCAST_MINUTES,
  MCP_PROMPT_NAMES,
  type McpPromptName,
  principalCanAccessMcpPrompt,
  type SpacedRetrievalGameArgs,
  SpacedRetrievalGameArgsSchema,
  SpacedRetrievalGameArgsShape,
  type StudyPodcastBriefArgs,
  StudyPodcastBriefArgsSchema,
  StudyPodcastBriefArgsShape,
} from "@almetia/schemas";

export interface RenderedPromptMessage {
  readonly role: "user";
  readonly content: {
    readonly type: "text";
    readonly text: string;
  };
}

export interface RenderedRecipePrompt {
  readonly description: string;
  readonly messages: readonly RenderedPromptMessage[];
}

export interface McpRecipePromptSpec {
  readonly name: McpPromptName;
  readonly title: string;
  readonly description: string;
  readonly argsShape:
    typeof SpacedRetrievalGameArgsShape | typeof StudyPodcastBriefArgsShape;
  readonly argsSchema:
    typeof SpacedRetrievalGameArgsSchema | typeof StudyPodcastBriefArgsSchema;
}

export const MCP_RECIPE_PROMPTS: Readonly<
  Record<McpPromptName, McpRecipePromptSpec>
> = {
  almetia_spaced_retrieval_game: {
    name: "almetia_spaced_retrieval_game",
    title: "Almetia Spaced Retrieval Game",
    description:
      "Runs a cited active-recall quiz over due Recall Cards and enrolled Highlights, logging observed evidence via review_record_events.",
    argsShape: SpacedRetrievalGameArgsShape,
    argsSchema: SpacedRetrievalGameArgsSchema,
  },
  almetia_study_podcast_brief: {
    name: "almetia_study_podcast_brief",
    title: "Almetia Study Podcast Brief",
    description:
      "Builds a cited spoken study brief from shared library material without moving FSRS state.",
    argsShape: StudyPodcastBriefArgsShape,
    argsSchema: StudyPodcastBriefArgsSchema,
  },
};

export type PromptArguments =
  | {
      readonly name: "almetia_spaced_retrieval_game";
      readonly args: SpacedRetrievalGameArgs;
    }
  | {
      readonly name: "almetia_study_podcast_brief";
      readonly args: StudyPodcastBriefArgs;
    };

export function eligibleMcpRecipePrompts(
  scopes: readonly ApiScope[],
): readonly McpRecipePromptSpec[] {
  return MCP_PROMPT_NAMES.filter((name) =>
    principalCanAccessMcpPrompt(scopes, name),
  ).map((name) => MCP_RECIPE_PROMPTS[name]);
}

function buildSpacedRetrievalGamePrompt(
  args: SpacedRetrievalGameArgs,
  scopes: readonly ApiScope[],
): RenderedRecipePrompt {
  const has = (scope: ApiScope) => scopes.includes(scope);
  const rounds = args.rounds ?? DEFAULT_GAME_ROUNDS;
  const lines: string[] = [
    `Run an interactive ${String(rounds)}-round Almetia spaced-retrieval game grounded strictly in the user's shared library.`,
    "",
    "1. Load study material:",
  ];

  if (args.projectId !== undefined && has("projects:read")) {
    lines.push(
      `   - Call \`review_daily\` with \`projectId: "${args.projectId}"\` and \`recallLimit: ${String(rounds)}\` to fetch due Recall Cards and enrolled subjects.`,
      `   - Call \`projects_get\` with \`id: "${args.projectId}"\` to inspect member Documents, Notes, and Highlights, then call \`highlights_list\` with \`highlightId\` or \`documentId\` when you need verbatim passage context.`,
    );
  } else {
    if (has("projects:read")) {
      lines.push(
        `   - Call \`projects_list\` (and \`projects_get\` with \`id\`) if the user asks to pick a specific Project, then call \`review_daily\` with \`recallLimit: ${String(rounds)}\`.`,
      );
    } else {
      lines.push(
        `   - Call \`review_daily\` with \`recallLimit: ${String(rounds)}\` (results already respect this connection).`,
      );
    }
    lines.push(
      "   - Call `highlights_list` with `highlightId` or `documentId` when you need the full verbatim passage behind a Highlight.",
    );
  }

  if (has("brain:read") && has("documents:read")) {
    lines.push(
      "   - Optionally call `brain_related_highlights` with `documentId` after a round to connect related Highlights.",
    );
  }

  lines.push(
    "",
    "2. Run one round at a time:",
    "   - Present one Recall Card question or Cloze prompt without revealing the answer first.",
    "   - Wait for the user's answer before revealing the answer or grading.",
    "   - Quote passages verbatim and cite every source using the exact `citation` returned by the tools (title, author or provenance, locator, and anchor).",
    "   - Never fabricate quotes or claim access to unshared Projects.",
    "",
    "3. Record observed review results via `review_record_events`:",
    "   - Generate a fresh UUID `clientEventId` and ISO-8601 `reviewedAt` timestamp for each round.",
    '   - For every graded Recall Card (`mode: "recall"`), include `cardId`, `rating` (1=Again, 2=Hard, 3=Good, 4=Easy), and mandatory `evidence`: `{ prompt, userResponse, rationale, confidence }`.',
    '   - Set `evidence.confidence` to `"clear"` only when the user\'s answer is unmistakably correct or clearly missed (folds FSRS immediately).',
    '   - Set `evidence.confidence` to `"unclear"` whenever the answer is partial, ambiguous, or hard to score; Almetia holds it as `pending_confirmation` for owner review on `/review` without changing FSRS.',
    '   - For open reflection turns with no Recall Card grade, you may log `mode: "reflect"` with `subject` (zero FSRS change).',
    '   - Never submit `mode: "rediscover"`.',
  );

  if (
    has("capture:write") &&
    (has("projects:read") || args.projectId !== undefined)
  ) {
    lines.push(
      "   - If the user asks to save a takeaway as an Evergreen Note, call `notes_create` with an allowed `projectId` for a Project connection. Omit it for an unfiled library save.",
    );
  }

  return {
    description: MCP_RECIPE_PROMPTS.almetia_spaced_retrieval_game.description,
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: lines.join("\n"),
        },
      },
    ],
  };
}

function buildStudyPodcastBriefPrompt(
  args: StudyPodcastBriefArgs,
  scopes: readonly ApiScope[],
): RenderedRecipePrompt {
  const has = (scope: ApiScope) => scopes.includes(scope);
  const minutes = args.minutes ?? DEFAULT_PODCAST_MINUTES;
  const lines: string[] = [
    `Prepare a cited ${String(minutes)}-minute spoken study podcast brief using only material this Almetia connection can access.`,
  ];

  if (args.topic !== undefined) {
    lines.push(`Episode focus topic: ${JSON.stringify(args.topic)}.`);
  }

  lines.push("", "1. Gather source material:");
  if (args.projectId !== undefined) {
    lines.push(
      `   - Call \`projects_get\` with \`id: "${args.projectId}"\` to load the granted Project's Documents, Notes, and Highlights, then call \`highlights_list\` (optionally with \`documentId\` or \`highlightId\`) for verbatim passages and citations.`,
    );
  } else {
    lines.push(
      "   - Call `projects_list` (and `projects_get` with `id`) to inspect available Projects. Call `highlights_list` for passages and citations even when there are no Projects.",
    );
  }

  if (has("recall:read")) {
    lines.push(
      args.projectId !== undefined
        ? `   - Call \`review_daily\` with \`projectId: "${args.projectId}"\` to prioritize due concepts for spoken reinforcement.`
        : "   - Call `review_daily` to prioritize due concepts for spoken reinforcement.",
    );
  }

  if (has("brain:read") && has("documents:read")) {
    lines.push(
      "   - Call `brain_related_highlights` with `documentId` to weave cross-source links between related passages.",
    );
  }

  if (has("documents:read") && has("source:read")) {
    lines.push(
      "   - Call `documents_get` with `documentId` when you need full Snapshot context around a Highlight.",
    );
  } else if (has("documents:read")) {
    lines.push(
      "   - You may call `documents_get` with `documentId` for Document metadata and citations; full Snapshot text stays redacted because `source:read` is not granted.",
    );
  }

  lines.push(
    "",
    "2. Structure the spoken brief:",
    `   - Pace the script for roughly ${String(minutes)} minutes (~${String(minutes * 140)} words): opening hook, 3 to 5 thematic beats, short spoken synthesis, and closing takeaway.`,
    "   - Quote passages verbatim and read out exact citations from each tool's `citation` object (title, author or provenance, and locator).",
    "   - Never fabricate quotes or cite ungranted Projects.",
    "",
    "3. Logging and FSRS safety (ADR 0008):",
  );

  if (has("recall:write")) {
    lines.push(
      '   - After delivering the brief, log each featured Highlight or Note via `review_record_events` using `mode: "exposure"` and `surface: "agent"` with a fresh UUID `clientEventId`.',
      '   - Passive listening must never alter FSRS scheduling: never submit `mode: "recall"` from a podcast brief.',
    );
  } else {
    lines.push(
      "   - This grant is read-only for review history (`recall:write` is not granted). Deliver the cited brief without logging review events and leave FSRS untouched.",
    );
  }

  return {
    description: MCP_RECIPE_PROMPTS.almetia_study_podcast_brief.description,
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: lines.join("\n"),
        },
      },
    ],
  };
}

export function buildRecipePrompt(
  prompt: PromptArguments,
  scopes: readonly ApiScope[],
): RenderedRecipePrompt {
  switch (prompt.name) {
    case "almetia_spaced_retrieval_game":
      return buildSpacedRetrievalGamePrompt(prompt.args, scopes);
    case "almetia_study_podcast_brief":
      return buildStudyPodcastBriefPrompt(prompt.args, scopes);
    default: {
      const unreachable: never = prompt;
      return unreachable;
    }
  }
}
