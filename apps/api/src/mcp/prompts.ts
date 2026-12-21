import {
  type ApiScope,
  DEFAULT_GAME_ROUNDS,
  DEFAULT_PODCAST_MINUTES,
  type GrantScopeKind,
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

export interface PracticeContext {
  readonly grantScopeKind?: GrantScopeKind | undefined;
  readonly reviewUrl?: string;
}

const citationGuide =
  "Quote the saved words and cite the returned `citation`. Use the returned `appUrl` to open the passage. If it is absent or null, omit the link. Never guess a parent or position.";
const questionGuide =
  "Ask one question at a time. Wait for the reader to answer before showing the answer or its source.";
const quoteGuide =
  "   - Use `highlights_list` with the returned `highlightId` to check the exact words before quoting a Highlight.";

function gradeGuide({
  grantScopeKind,
  reviewUrl = "/review",
}: PracticeContext) {
  const unclear =
    grantScopeKind === undefined
      ? `Do not submit an unclear grade. Ask the reader to grade the card in ${reviewUrl}.`
      : `For an ambiguous answer, set \`evidence.confidence\` to "unclear". For \`pending_confirmation\`, send the reader to ${reviewUrl} to check the grade. The schedule stays unchanged until approval. Do not submit a second grade.`;
  return `Use \`review_record_events\` to record each observed answer once. If the reply is lost, retry the identical event with the same \`clientEventId\` and \`reviewedAt\`. ${unclear}`;
}

function searchGuide(projectId?: string) {
  const filter =
    projectId === undefined ? "" : ` and \`projectIds: ["${projectId}"]\``;
  return `Use \`library_search\` with a \`query\`${filter} to find supporting passages. ${citationGuide}`;
}

export function mcpInstructions(
  tools: ReadonlySet<string>,
  practice: PracticeContext,
) {
  const lines = [
    "Use only the tools and prompts available to this connection.",
  ];
  if (tools.has("library_search")) lines.push(searchGuide());
  if (tools.has("documents_list"))
    lines.push("Use `documents_list` to browse Documents.");
  if (tools.has("projects_list"))
    lines.push("Use `projects_list` to find a shared Project.");
  if (tools.has("review_daily"))
    lines.push(`Use \`review_daily\` for due Recall Cards. ${questionGuide}`);
  if (tools.has("review_record_events")) lines.push(gradeGuide(practice));
  if (tools.has("agent_requests_propose"))
    lines.push(
      "Use `agent_requests_propose` only when asked to delete saved content or stop practice. A pending request changes nothing. Repeat the same operation ID and action to see the decision.",
    );
  lines.push(
    "Leave deletion, access changes and approvals to the reader in Almetia.",
  );
  return lines.join(" ");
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
  practice: PracticeContext,
): RenderedRecipePrompt {
  const has = (scope: ApiScope) => scopes.includes(scope);
  const rounds = args.rounds ?? DEFAULT_GAME_ROUNDS;
  const lines: string[] = [
    `Run an interactive ${String(rounds)}-round Almetia spaced-retrieval game grounded strictly in the user's shared library.`,
    "",
    "1. Find study material",
    `   - ${searchGuide(has("projects:read") ? args.projectId : undefined)}`,
  ];

  if (args.projectId !== undefined && has("projects:read")) {
    lines.push(
      `   - Call \`review_daily\` with \`projectId: "${args.projectId}"\` and \`recallLimit: ${String(rounds)}\` to fetch due Recall Cards and enrolled subjects.`,
      `   - Call \`projects_get\` with \`id: "${args.projectId}"\` to inspect shared material.`,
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
  }
  lines.push(quoteGuide);

  if (has("brain:read") && has("documents:read")) {
    lines.push(
      "   - Optionally call `brain_related_highlights` with `documentId` after a round to connect related Highlights.",
    );
  }

  lines.push(
    "",
    "2. Practise due Recall Cards",
    `   - ${questionGuide}`,
    "   - Use the card question or Cloze prompt. Never grade a skipped question or a search result.",
    "",
    "3. Record the answer",
    `   - ${gradeGuide(practice)}`,
    "   - Give each new answer a fresh UUID `clientEventId` and ISO-8601 timestamp `reviewedAt`.",
    '   - Send one event in `events` with `mode: "recall"`, `cardId`, `rating` (1=Again, 2=Hard, 3=Good, 4=Easy) and `evidence`.',
    '   - Include the actual `prompt`, verbatim `userResponse`, `rationale` and `confidence` in `evidence`. Use "clear" only for an unambiguous grade.',
  );

  if (has("capture:write")) {
    if (practice.grantScopeKind === "entire_library") {
      lines.push(
        "   - If the reader requests an unfiled Evergreen Note, use `notes_create` without `projectId`.",
      );
    } else if (
      practice.grantScopeKind === "selected_projects" &&
      has("projects:read")
    ) {
      lines.push(
        "   - If the reader requests an Evergreen Note, use `notes_create` with a shared `projectId`.",
      );
    }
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

  lines.push(
    "",
    "1. Gather source material",
    `   - ${searchGuide(args.projectId)}`,
  );
  if (args.projectId !== undefined) {
    lines.push(
      `   - Call \`projects_get\` with \`id: "${args.projectId}"\` to inspect shared material.`,
    );
  } else {
    lines.push(
      "   - Use `projects_list` to find Projects. Use `projects_get` with a returned `id` to inspect shared material.",
    );
  }

  lines.push(quoteGuide);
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
      "   - Use `documents_get` with `documentId` for Document metadata and citations. This connection lacks `source:read`, so Almetia hides Snapshot text.",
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
  practice: PracticeContext = {},
): RenderedRecipePrompt {
  switch (prompt.name) {
    case "almetia_spaced_retrieval_game":
      return buildSpacedRetrievalGamePrompt(prompt.args, scopes, practice);
    case "almetia_study_podcast_brief":
      return buildStudyPodcastBriefPrompt(prompt.args, scopes);
    default: {
      const unreachable: never = prompt;
      return unreachable;
    }
  }
}
