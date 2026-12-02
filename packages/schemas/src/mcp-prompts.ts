import { z } from "zod";
import type { ApiScope } from "./grants";

export const McpPromptNameSchema = z.enum([
  "almetia_spaced_retrieval_game",
  "almetia_study_podcast_brief",
]);
export type McpPromptName = z.infer<typeof McpPromptNameSchema>;
export const MCP_PROMPT_NAMES = McpPromptNameSchema.options;

function boundedIntString(min: number, max: number, label: string) {
  return z
    .string()
    .trim()
    .regex(
      /^[0-9]+$/,
      `${label} must be a whole number between ${min} and ${max}`,
    )
    .transform((value) => Number.parseInt(value, 10))
    .pipe(
      z
        .number()
        .int()
        .min(min, `${label} must be at least ${min}`)
        .max(max, `${label} must be at most ${max}`),
    );
}

export const DEFAULT_GAME_ROUNDS = 5;
export const DEFAULT_PODCAST_MINUTES = 10;

export const SpacedRetrievalGameArgsShape = {
  projectId: z
    .uuid()
    .optional()
    .describe(
      "Optional Project UUID to focus the retrieval game (requires projects:read).",
    ),
  rounds: boundedIntString(1, 20, "rounds")
    .optional()
    .describe(
      "Number of retrieval rounds to run (integer string 1 to 20, default 5).",
    ),
} as const;

export const SpacedRetrievalGameArgsSchema = z.strictObject(
  SpacedRetrievalGameArgsShape,
);
export type SpacedRetrievalGameArgs = z.infer<
  typeof SpacedRetrievalGameArgsSchema
>;

export const StudyPodcastBriefArgsShape = {
  projectId: z
    .uuid()
    .optional()
    .describe("Optional Project UUID to build the study podcast brief from."),
  minutes: boundedIntString(3, 60, "minutes")
    .optional()
    .describe(
      "Target spoken episode length in minutes (integer string 3 to 60, default 10).",
    ),
  topic: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Optional topic or guiding question for the episode brief."),
} as const;

export const StudyPodcastBriefArgsSchema = z.strictObject(
  StudyPodcastBriefArgsShape,
);
export type StudyPodcastBriefArgs = z.infer<typeof StudyPodcastBriefArgsSchema>;

export const MCP_RECIPE_REQUIRED_SCOPES: Readonly<
  Record<McpPromptName, readonly ApiScope[]>
> = {
  almetia_spaced_retrieval_game: [
    "recall:read",
    "highlights:read",
    "recall:write",
  ],
  almetia_study_podcast_brief: ["highlights:read", "projects:read"],
};

export function principalCanAccessMcpPrompt(
  scopes: readonly ApiScope[],
  promptName: McpPromptName,
): boolean {
  const required = MCP_RECIPE_REQUIRED_SCOPES[promptName];
  return required.every((scope) => scopes.includes(scope));
}
