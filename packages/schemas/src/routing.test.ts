import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { buildDocumentCitation, buildHighlightCitation } from "./citations";
import {
  DismissSuggestionInputSchema,
  isHydratedRoutingCitedSource,
  ProjectRoutingSuggestionSchema,
  parseRoutingTarget,
  SuggestForItemInputSchema,
  SuggestInboxItemsInputSchema,
} from "./routing";

const DOC_ID = "11111111-1111-4111-8111-111111111111";
const HL_ID = "22222222-2222-4222-8222-222222222222";
const PROJ_ID = "33333333-3333-4333-8333-333333333333";

describe("B31 routing schemas", () => {
  test("flat schemas stay ZodObject instances and coerce GET query params", () => {
    expect(SuggestForItemInputSchema instanceof z.ZodObject).toBe(true);
    expect(SuggestInboxItemsInputSchema instanceof z.ZodObject).toBe(true);
    expect(DismissSuggestionInputSchema instanceof z.ZodObject).toBe(true);

    const parsedDoc = SuggestForItemInputSchema.parse({
      documentId: DOC_ID,
      limit: "5",
    });
    expect(parsedDoc).toEqual({ documentId: DOC_ID, limit: 5 });
    expect(parseRoutingTarget(parsedDoc)).toEqual({
      kind: "document",
      documentId: DOC_ID,
    });

    const parsedInbox = SuggestInboxItemsInputSchema.parse({
      projectId: PROJ_ID,
      limit: "12",
      limitPerItem: "4",
    });
    expect(parsedInbox).toEqual({
      projectId: PROJ_ID,
      limit: 12,
      limitPerItem: 4,
    });
  });

  test("XOR target refinement rejects empty or dual targets", () => {
    expect(SuggestForItemInputSchema.safeParse({}).success).toBe(false);
    expect(
      SuggestForItemInputSchema.safeParse({
        documentId: DOC_ID,
        highlightId: HL_ID,
      }).success,
    ).toBe(false);
    expect(
      DismissSuggestionInputSchema.safeParse({ projectId: PROJ_ID }).success,
    ).toBe(false);
    expect(
      DismissSuggestionInputSchema.safeParse({
        projectId: PROJ_ID,
        documentId: DOC_ID,
        highlightId: HL_ID,
      }).success,
    ).toBe(false);
  });

  test("suggestion requires >= 1 cited source and distinguishes hydrated vs stub citations", () => {
    expect(
      ProjectRoutingSuggestionSchema.safeParse({
        projectId: PROJ_ID,
        projectName: "Databases",
        score: 0.72,
        matchMode: "hybrid",
        reasonSnippet: "PostgreSQL query planner",
        citedSources: [],
      }).success,
    ).toBe(false);

    const stubDoc = buildDocumentCitation(
      { documentId: DOC_ID, title: null, projectIds: [PROJ_ID] },
      new Set([PROJ_ID]),
    );
    expect(isHydratedRoutingCitedSource(stubDoc)).toBe(false);

    const realDoc = buildDocumentCitation(
      {
        documentId: DOC_ID,
        title: "Database Internals",
        projectIds: [PROJ_ID],
      },
      new Set([PROJ_ID]),
    );
    expect(isHydratedRoutingCitedSource(realDoc)).toBe(true);

    const stubHl = buildHighlightCitation(
      { highlightId: HL_ID, projectIds: [PROJ_ID] },
      new Set([PROJ_ID]),
    );
    expect(isHydratedRoutingCitedSource(stubHl)).toBe(false);

    const realStandaloneHl = buildHighlightCitation(
      {
        highlightId: HL_ID,
        provenance: "unverified",
        attributedWork: "Designing Data-Intensive Applications",
        projectIds: [PROJ_ID],
      },
      new Set([PROJ_ID]),
    );
    expect(isHydratedRoutingCitedSource(realStandaloneHl)).toBe(true);

    const descSource = {
      kind: "project_description" as const,
      projectId: PROJ_ID,
      projectName: "Databases",
      snippet: "Notes on PostgreSQL indexing and planner internals.",
    };
    expect(isHydratedRoutingCitedSource(descSource)).toBe(true);
    expect(
      ProjectRoutingSuggestionSchema.safeParse({
        projectId: PROJ_ID,
        projectName: "Databases",
        score: 0.72,
        matchMode: "hybrid",
        reasonSnippet: "Notes on PostgreSQL indexing and planner internals.",
        citedSources: [realDoc, descSource],
      }).success,
    ).toBe(true);
  });
});
