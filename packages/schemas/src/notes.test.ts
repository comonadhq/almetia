import { describe, expect, test } from "bun:test";
import {
  collectUniqueNoteLinks,
  extractBacklinkExcerpt,
  type KnowledgeEntityType,
  NoteBacklinkDtoSchema,
  NoteCreateInputSchema,
  NoteSlugSchema,
  NoteUpdateInputSchema,
  NoteUpsertSyncOpSchema,
  parseNoteReferences,
  serializeNoteReference,
  slugifyNoteTitle,
  type UserKnowledgeRelation,
} from "./index";

const DOC_ID = "11111111-1111-4111-8111-111111111111";
const HIGHLIGHT_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";

describe("Canonical Markdown typed references and Note schemas", () => {
  test("[control:notes-link-roundtrip] round-trips canonical links with emoji, escaped brackets, and surrounding Markdown", () => {
    const types: readonly KnowledgeEntityType[] = [
      "document",
      "highlight",
      "note",
    ];
    const ids: Record<KnowledgeEntityType, string> = {
      document: DOC_ID,
      highlight: HIGHLIGHT_ID,
      note: NOTE_ID,
    };
    const relations: readonly UserKnowledgeRelation[] = [
      "backlink",
      "supports",
      "contradicts",
    ];
    const labels = [
      "Spaced Repetition",
      "Paper [2026] \\ Notes",
      "🧪 Researcher 👩‍🔬 Inès Moreau",
      "Trailing backslash \\",
    ] as const;

    for (const toType of types) {
      for (const relation of relations) {
        for (const label of labels) {
          const serialized = serializeNoteReference({
            label,
            toType,
            toId: ids[toType],
            relation,
          });
          const doc = [
            "| Col A | Col B |",
            "| --- | --- |",
            `| Context | ${serialized} |`,
          ].join("\n");

          const parsed = parseNoteReferences(doc);
          expect(parsed).toHaveLength(1);
          const first = parsed[0];
          expect(first).toEqual({
            label,
            toType,
            toId: ids[toType],
            relation,
            startOffset: doc.indexOf(serialized),
            endOffset: doc.indexOf(serialized) + serialized.length,
            raw: serialized,
          });
          if (first !== undefined) {
            expect(serializeNoteReference(first)).toBe(serialized);
          }
        }
      }
    }
  });

  test("ignores fenced code blocks, inline code spans, escaped brackets, images, and non-user relations", () => {
    const markdown = [
      "Inline code `[Skip Inline](almetia://document/11111111-1111-4111-8111-111111111111)` and ``double ` [Skip Double](almetia://note/33333333-3333-4333-8333-333333333333)``.",
      "",
      "```ts",
      `const fenced = "[Skip Fence](almetia://document/${DOC_ID}?rel=supports)";`,
      "```",
      "",
      "> ~~~md",
      `> [Skip Quoted Tilde](almetia://highlight/${HIGHLIGHT_ID})`,
      "> ~~~",
      "",
      `Escaped: \\[Skip Escaped](almetia://document/${DOC_ID})`,
      `Image: ![Skip Image](almetia://document/${DOC_ID})`,
      `AI rel rejected: [Skip AI](almetia://document/${DOC_ID}?rel=related_ai)`,
      `Invalid uuid: [Skip Bad](almetia://document/not-a-uuid)`,
      `Unescaped after double slash: \\\\[Real Link](almetia://highlight/${HIGHLIGHT_ID.toUpperCase()}?rel=contradicts)`,
      `Explicit default rel: [Default Rel](almetia://note/${NOTE_ID}?rel=backlink)`,
    ].join("\n");

    const parsed = parseNoteReferences(markdown);
    expect(
      parsed.map((item) => ({
        label: item.label,
        toType: item.toType,
        toId: item.toId,
        relation: item.relation,
      })),
    ).toEqual([
      {
        label: "Real Link",
        toType: "highlight",
        toId: HIGHLIGHT_ID,
        relation: "contradicts",
      },
      {
        label: "Default Rel",
        toType: "note",
        toId: NOTE_ID,
        relation: "backlink",
      },
    ]);
  });

  test("collectUniqueNoteLinks merges Markdown and explicit links and collapses duplicates", () => {
    const markdown = [
      `See [Doc A](almetia://document/${DOC_ID}?rel=supports)`,
      `and [Doc A again](almetia://document/${DOC_ID.toUpperCase()}?rel=supports)`,
      `and [Doc A backlink](almetia://document/${DOC_ID}).`,
    ].join(" ");

    const merged = collectUniqueNoteLinks(markdown, [
      { toType: "document", toId: DOC_ID, relation: "supports" },
      { toType: "highlight", toId: HIGHLIGHT_ID, relation: "contradicts" },
    ]);

    expect(merged).toEqual([
      { toType: "document", toId: DOC_ID, relation: "supports" },
      { toType: "document", toId: DOC_ID, relation: "backlink" },
      { toType: "highlight", toId: HIGHLIGHT_ID, relation: "contradicts" },
    ]);
  });

  test("validates Note CRUD, backlink DTO, and optional noteId on NoteUpsertSyncOpSchema", () => {
    const created = NoteCreateInputSchema.parse({
      title: "  Spaced Synthesis  ",
      bodyMarkdown: `Cites [Doc](almetia://document/${DOC_ID})`,
    });
    expect(created.title).toBe("Spaced Synthesis");
    expect(created.slug).toBeUndefined();

    expect(NoteUpdateInputSchema.safeParse({ id: NOTE_ID }).success).toBe(
      false,
    );
    expect(
      NoteUpdateInputSchema.safeParse({
        id: NOTE_ID,
        links: [{ toType: "document", toId: DOC_ID, relation: "related_ai" }],
      }).success,
    ).toBe(false);

    const syncOp = NoteUpsertSyncOpSchema.parse({
      clientOpId: "op-note-1",
      kind: "note.upsert",
      noteId: NOTE_ID,
      slug: "spaced-synthesis",
      title: "Spaced Synthesis",
      bodyMarkdown: "Updated offline draft",
    });
    expect(syncOp.noteId).toBe(NOTE_ID);

    const backlink = NoteBacklinkDtoSchema.parse({
      linkId: HIGHLIGHT_ID,
      fromNoteId: NOTE_ID,
      fromNoteTitle: "Spaced Synthesis",
      fromNoteSlug: "spaced-synthesis",
      relation: "supports",
      excerpt: "Cites [Doc](almetia://document/...)",
      updatedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(backlink.relation).toBe("supports");

    expect(slugifyNoteTitle("Café & Spaced-Repetition 101!")).toBe(
      "cafe-spaced-repetition-101",
    );
    expect(slugifyNoteTitle("🧪✨")).toBe("note");

    const excerpt = extractBacklinkExcerpt(
      `Prefix context before [Doc](almetia://document/${DOC_ID}?rel=supports) and trailing insight.`,
      "document",
      DOC_ID,
    );
    expect(excerpt).toContain(
      `[Doc](almetia://document/${DOC_ID}?rel=supports)`,
    );
  });

  test("slugifyNoteTitle trims trailing hyphens after truncating at 108 chars so every slug satisfies NoteSlugSchema", () => {
    const cases = [
      `${"a".repeat(107)} b`,
      `---${"a".repeat(107)} b`,
      `${"a".repeat(108)} b`,
      `${"a".repeat(106)}--b`,
      "-".repeat(150),
    ];

    for (const title of cases) {
      const slug = slugifyNoteTitle(title);
      expect(NoteSlugSchema.safeParse(slug).success).toBe(true);
      expect(slug.endsWith("-")).toBe(false);
    }
    expect(slugifyNoteTitle(`${"a".repeat(107)} b`)).toBe("a".repeat(107));
    expect(slugifyNoteTitle("-".repeat(150))).toBe("note");
  });
});
