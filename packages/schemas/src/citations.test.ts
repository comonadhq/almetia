import { describe, expect, test } from "bun:test";
import {
  buildDocumentCitation,
  buildHighlightCitation,
  buildNoteCitation,
  citationAppUrl,
  CitationSchema,
  filterVisibleProjectIds,
  NoteCreateInputSchema,
  scopeCitation,
  StandaloneHighlightCreateInputSchema,
  visibleHighlightAnchor,
} from "./index";

const DOC_ID = "11111111-1111-4111-8111-111111111111";
const HL_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";
const SNAP_ID = "44444444-4444-4444-8444-444444444444";
const PROJECT_A = "55555555-5555-4555-8555-555555555555";
const PROJECT_B = "66666666-6666-4666-8666-666666666666";

describe("CitationSchema and agent capture input schemas", () => {
  test("strips non-visible and duplicate Project IDs deterministically", () => {
    const visible = new Set([PROJECT_A]);
    expect(
      filterVisibleProjectIds([PROJECT_B, PROJECT_A, PROJECT_A], visible),
    ).toEqual([PROJECT_A]);
  });

  test("builds canonical Document, Highlight, Standalone Highlight, and Note citations", () => {
    const visible = new Set([PROJECT_A]);

    const docCitation = CitationSchema.parse(
      buildDocumentCitation(
        {
          documentId: DOC_ID,
          title: "Seeing Like a State",
          author: "James C. Scott",
          canonicalUrl: "https://example.com/metis",
          projectIds: [PROJECT_A, PROJECT_B],
        },
        visible,
      ),
    );
    expect(docCitation).toEqual({
      kind: "document",
      documentId: DOC_ID,
      title: "Seeing Like a State",
      author: "James C. Scott",
      canonicalUrl: "https://example.com/metis",
      projectIds: [PROJECT_A],
    });

    const docHighlightCitation = CitationSchema.parse(
      buildHighlightCitation(
        {
          highlightId: HL_ID,
          documentId: DOC_ID,
          documentTitle: "Seeing Like a State",
          documentAuthor: "James C. Scott",
          canonicalUrl: "https://example.com/metis",
          locationStart: "loc 120",
          locationEnd: "loc 124",
          chapter: "Chapter 9",
          anchor: {
            snapshotId: SNAP_ID,
            exact: "Practical knowledge resists simplification.",
            prefix: "",
            suffix: "",
            startOffset: 10,
            endOffset: 53,
          },
          projectIds: [PROJECT_B, PROJECT_A],
        },
        visible,
      ),
    );
    expect(docHighlightCitation.kind).toBe("highlight");
    expect(docHighlightCitation.projectIds).toEqual([PROJECT_A]);
    if (docHighlightCitation.kind === "highlight") {
      expect(docHighlightCitation.anchor?.snapshotId).toBe(SNAP_ID);
      expect(docHighlightCitation.locationStart).toBe("loc 120");
      expect(
        visibleHighlightAnchor(docHighlightCitation.anchor, null, undefined),
      ).toBeNull();
    }

    const standaloneCitation = CitationSchema.parse(
      buildHighlightCitation(
        {
          highlightId: HL_ID,
          provenance: "verified",
          attributedTo: "James C. Scott",
          attributedWork: "Seeing Like a State",
          attributedUrl: "https://example.com/metis",
          attributedLocator: "p. 311",
          projectIds: [PROJECT_A, PROJECT_B],
        },
        visible,
      ),
    );
    expect(standaloneCitation).toMatchObject({
      kind: "highlight",
      documentId: null,
      provenance: "verified",
      attributedTo: "James C. Scott",
      attributedWork: "Seeing Like a State",
      attributedLocator: "p. 311",
      projectIds: [PROJECT_A],
    });

    const noteCitation = CitationSchema.parse(
      buildNoteCitation(
        {
          noteId: NOTE_ID,
          title: "Metis",
          slug: "metis",
          projectIds: [PROJECT_B, PROJECT_A],
        },
        visible,
      ),
    );
    expect(noteCitation).toEqual({
      kind: "note",
      noteId: NOTE_ID,
      title: "Metis",
      slug: "metis",
      projectIds: [PROJECT_A],
    });
    const portal = "https://app.almetia.test";
    expect(
      [docCitation, docHighlightCitation, standaloneCitation, noteCitation].map(
        (citation) => citationAppUrl(citation, `${portal}///`),
      ),
    ).toEqual([
      `${portal}/documents/${DOC_ID}`,
      `${portal}/documents/${DOC_ID}?highlight=${HL_ID}`,
      `${portal}/highlights/${HL_ID}`,
      `${portal}/notes/${NOTE_ID}`,
    ]);
    expect(scopeCitation(docCitation, visible)).toEqual(docCitation);
    expect(scopeCitation(docHighlightCitation, new Set())).toMatchObject({
      kind: "highlight",
      projectIds: [],
    });
    expect(scopeCitation(noteCitation, new Set())).toMatchObject({
      kind: "note",
      projectIds: [],
    });
  });

  test("validates optional projectId and idempotencyKey on standalone highlight and note capture inputs", () => {
    const hl = StandaloneHighlightCreateInputSchema.parse({
      text: "Local craft adapts faster than central blueprints.",
      provenance: "verified",
      projectId: PROJECT_A,
      idempotencyKey: "agent-hl-1",
    });
    expect(hl.projectId).toBe(PROJECT_A);
    expect(hl.idempotencyKey).toBe("agent-hl-1");

    const note = NoteCreateInputSchema.parse({
      title: "Field Note",
      bodyMarkdown: "Notes from the field.",
      projectId: PROJECT_A,
      idempotencyKey: "agent-note-1",
    });
    expect(note.projectId).toBe(PROJECT_A);
    expect(note.idempotencyKey).toBe("agent-note-1");

    expect(
      StandaloneHighlightCreateInputSchema.safeParse({
        text: "Bad project",
        projectId: "not-a-uuid",
      }).success,
    ).toBe(false);
    expect(
      NoteCreateInputSchema.safeParse({
        title: "Bad key",
        idempotencyKey: "   ",
      }).success,
    ).toBe(false);
  });
});
