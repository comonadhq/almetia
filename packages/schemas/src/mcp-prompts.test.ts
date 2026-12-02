import { describe, expect, test } from "bun:test";
import {
  MCP_PROMPT_NAMES,
  principalCanAccessMcpPrompt,
  SpacedRetrievalGameArgsSchema,
  StudyPodcastBriefArgsSchema,
} from "./mcp-prompts";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

describe("MCP recipe prompt schemas (B22/S1)", () => {
  test("parses string-encoded MCP arguments and rejects invalid bounds, floats, non-UUIDs, and unknown keys", () => {
    expect(MCP_PROMPT_NAMES).toEqual([
      "almetia_spaced_retrieval_game",
      "almetia_study_podcast_brief",
    ]);

    expect(SpacedRetrievalGameArgsSchema.parse({})).toEqual({});
    expect(
      SpacedRetrievalGameArgsSchema.parse({
        projectId: PROJECT_ID,
        rounds: "8",
      }),
    ).toEqual({
      projectId: PROJECT_ID,
      rounds: 8,
    });
    expect(
      SpacedRetrievalGameArgsSchema.safeParse({ rounds: "0" }).success,
    ).toBe(false);
    expect(
      SpacedRetrievalGameArgsSchema.safeParse({ rounds: "21" }).success,
    ).toBe(false);
    expect(
      SpacedRetrievalGameArgsSchema.safeParse({ rounds: "3.5" }).success,
    ).toBe(false);
    expect(
      SpacedRetrievalGameArgsSchema.safeParse({ rounds: "" }).success,
    ).toBe(false);
    expect(
      SpacedRetrievalGameArgsSchema.safeParse({ projectId: "not-a-uuid" })
        .success,
    ).toBe(false);
    expect(
      SpacedRetrievalGameArgsSchema.safeParse({ extra: "nope" }).success,
    ).toBe(false);

    expect(StudyPodcastBriefArgsSchema.parse({})).toEqual({});
    expect(
      StudyPodcastBriefArgsSchema.parse({
        projectId: PROJECT_ID,
        minutes: "15",
        topic: "  Retrieval practice  ",
      }),
    ).toEqual({
      projectId: PROJECT_ID,
      minutes: 15,
      topic: "Retrieval practice",
    });
    expect(
      StudyPodcastBriefArgsSchema.safeParse({ minutes: "2" }).success,
    ).toBe(false);
    expect(
      StudyPodcastBriefArgsSchema.safeParse({ minutes: "61" }).success,
    ).toBe(false);
    expect(
      StudyPodcastBriefArgsSchema.safeParse({ topic: "   " }).success,
    ).toBe(false);
    expect(
      StudyPodcastBriefArgsSchema.safeParse({ unknown: "1" }).success,
    ).toBe(false);
  });

  test("gates each recipe strictly on its required Agent Grant operations", () => {
    expect(
      principalCanAccessMcpPrompt(
        ["recall:read", "highlights:read"],
        "almetia_spaced_retrieval_game",
      ),
    ).toBe(false);
    expect(
      principalCanAccessMcpPrompt(
        ["recall:read", "highlights:read", "recall:write"],
        "almetia_spaced_retrieval_game",
      ),
    ).toBe(true);
    expect(
      principalCanAccessMcpPrompt(
        ["highlights:read"],
        "almetia_study_podcast_brief",
      ),
    ).toBe(false);
    expect(
      principalCanAccessMcpPrompt(
        ["highlights:read", "projects:read"],
        "almetia_study_podcast_brief",
      ),
    ).toBe(true);
  });
});
