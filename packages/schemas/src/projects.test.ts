import { describe, expect, test } from "bun:test";
import {
  EmailAllowlistRuleSchema,
  ExportProjectSchema,
  fromLearningSubjectColumns,
  fromSubjectColumns,
  parseSpaceSettings,
  ProjectCreateInputSchema,
  ProjectEmailAliasSchema,
  ProjectItemsChangeInputSchema,
  resolveProjectHighlights,
  SpaceSettingsSchema,
  toSubjectColumns,
} from "./index";

const DOC_A = "11111111-1111-4111-8111-111111111111";
const DOC_B = "22222222-2222-4222-8222-222222222222";
const HL_1 = "33333333-3333-4333-8333-333333333333";
const HL_2 = "44444444-4444-4444-8444-444444444444";
const HL_3 = "55555555-5555-4555-8555-555555555555";
const HL_4 = "66666666-6666-4666-8666-666666666666";
const NOTE_1 = "77777777-7777-4777-8777-777777777777";
const PROJECT_1 = "88888888-8888-4888-8888-888888888888";

describe("subject columns mapping", () => {
  test("round-trips each ItemSubject kind through columns", () => {
    const subjects = [
      { kind: "document", documentId: DOC_A },
      { kind: "highlight", highlightId: HL_1 },
      { kind: "note", noteId: NOTE_1 },
    ] as const;

    for (const subject of subjects) {
      expect(fromSubjectColumns(toSubjectColumns(subject))).toEqual({
        ok: true,
        value: subject,
      });
    }
  });

  test("rejects zero or multiple populated subject columns", () => {
    expect(
      fromSubjectColumns({
        documentId: null,
        highlightId: null,
        noteId: null,
      }),
    ).toEqual({ ok: false, error: "no_subject" });

    expect(
      fromSubjectColumns({
        documentId: DOC_A,
        highlightId: HL_1,
        noteId: null,
      }),
    ).toEqual({ ok: false, error: "several_subjects" });

    expect(
      fromLearningSubjectColumns({ highlightId: null, noteId: null }),
    ).toEqual({ ok: false, error: "no_subject" });

    expect(
      fromLearningSubjectColumns({ highlightId: HL_1, noteId: NOTE_1 }),
    ).toEqual({ ok: false, error: "several_subjects" });
  });
});

describe("Project schemas", () => {
  test("trims Project names and rejects whitespace-only or empty item batches", () => {
    expect(ProjectCreateInputSchema.parse({ name: "  Epics  " })).toEqual({
      name: "Epics",
      descriptionMarkdown: "",
    });
    expect(ProjectCreateInputSchema.safeParse({ name: "   " }).success).toBe(
      false,
    );
    expect(
      ProjectItemsChangeInputSchema.safeParse({
        projectId: PROJECT_1,
        items: [],
      }).success,
    ).toBe(false);

    expect(ProjectEmailAliasSchema.parse("  AI-Research  ")).toBe(
      "ai-research",
    );
    expect(ProjectEmailAliasSchema.safeParse("-bad").success).toBe(false);
    expect(ProjectEmailAliasSchema.safeParse("bad_alias").success).toBe(false);
    expect(
      ExportProjectSchema.parse({
        id: PROJECT_1,
        name: "AI",
        descriptionMarkdown: "",
        status: "active",
        learningPaused: false,
        emailAlias: "ai-research",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      }).emailAlias,
    ).toBe("ai-research");

    expect(EmailAllowlistRuleSchema.parse("  @Substack.COM ")).toBe(
      "@substack.com",
    );
    expect(EmailAllowlistRuleSchema.parse("News@Example.Org")).toBe(
      "news@example.org",
    );
    expect(EmailAllowlistRuleSchema.safeParse("not-valid").success).toBe(false);
    expect(
      SpaceSettingsSchema.parse({
        onboardingDismissed: false,
        onboardingDismissedAt: null,
        dailyRecallLimit: 15,
        timezone: null,
      }).emailAllowlist,
    ).toEqual([]);
    expect(
      parseSpaceSettings({
        emailAllowlist: ["@Substack.com", "bad-entry", "@substack.com"],
      }).emailAllowlist,
    ).toEqual(["@substack.com"]);
  });
});

describe("resolveProjectHighlights", () => {
  test("labels explicit, inherited, and explicit_and_inherited Highlights with zero duplicates [criterion:B05-INHERITED] [control:projects-inherited]", () => {
    const result = resolveProjectHighlights({
      items: [
        { kind: "document", documentId: DOC_A },
        { kind: "highlight", highlightId: HL_2 },
        { kind: "highlight", highlightId: HL_3 },
        { kind: "highlight", highlightId: HL_3 },
        { kind: "note", noteId: NOTE_1 },
      ],
      highlights: [
        { id: HL_1, documentId: DOC_A },
        { id: HL_2, documentId: DOC_A },
        { id: HL_2, documentId: DOC_A },
        { id: HL_3, documentId: null },
        { id: HL_4, documentId: DOC_B },
      ],
    });

    expect(result).toEqual([
      { highlightId: HL_1, documentId: DOC_A, membership: "inherited" },
      {
        highlightId: HL_2,
        documentId: DOC_A,
        membership: "explicit_and_inherited",
      },
      { highlightId: HL_3, documentId: null, membership: "explicit" },
    ]);
  });
});
