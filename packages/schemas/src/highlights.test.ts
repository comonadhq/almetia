import { describe, expect, test } from "bun:test";
import {
  contentHashMaterial,
  decodeHighlightListCursor,
  encodeHighlightListCursor,
  HighlightAnchorSchema,
  HighlightDeleteInputSchema,
  HighlightUpdateInputSchema,
  highlightOriginFromColumns,
  highlightOriginToColumns,
  ListHighlightsInputSchema,
  prepareHighlight,
  StandaloneHighlightCreateInputSchema,
} from "./index";

const DOC_1 = "11111111-1111-4111-8111-111111111111";
const SNAP_1 = "22222222-2222-4222-8222-222222222222";

describe("Highlight origin, anchor, and hash material", () => {
  test("round-trips Document and Standalone Highlight origin columns and rejects invalid combinations", () => {
    const docOrigin = { kind: "document", documentId: DOC_1 } as const;
    expect(
      highlightOriginFromColumns(highlightOriginToColumns(docOrigin)),
    ).toEqual({
      ok: true,
      value: docOrigin,
    });

    const standaloneOrigin = {
      kind: "standalone",
      provenance: "secondhand",
      attribution: {
        attributedTo: "Seneca",
        attributedWork: "Letters",
        attributedUrl: "https://almetia.com/seneca",
        attributedLocator: "Letter 2",
      },
    } as const;
    expect(
      highlightOriginFromColumns(highlightOriginToColumns(standaloneOrigin)),
    ).toEqual({
      ok: true,
      value: standaloneOrigin,
    });

    expect(
      highlightOriginFromColumns({
        documentId: DOC_1,
        provenance: "verified",
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
      }),
    ).toEqual({ ok: false, error: "origin_columns_invalid" });

    expect(
      highlightOriginFromColumns({
        documentId: null,
        provenance: null,
        attributedTo: null,
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
      }),
    ).toEqual({ ok: false, error: "origin_columns_invalid" });

    expect(
      highlightOriginFromColumns({
        documentId: DOC_1,
        provenance: null,
        attributedTo: "Seneca",
        attributedWork: null,
        attributedUrl: null,
        attributedLocator: null,
      }),
    ).toEqual({ ok: false, error: "origin_columns_invalid" });
  });

  test("validates HighlightAnchor offsets and http/https attribution URLs", () => {
    const parsed = HighlightAnchorSchema.parse({
      snapshotId: SNAP_1,
      exact: "man of many turns",
      startOffset: 10,
      endOffset: 27,
    });
    expect(parsed.prefix).toBe("");
    expect(parsed.suffix).toBe("");

    expect(
      HighlightAnchorSchema.safeParse({
        snapshotId: SNAP_1,
        exact: "x",
        startOffset: 10,
        endOffset: 10,
      }).success,
    ).toBe(false);

    expect(
      StandaloneHighlightCreateInputSchema.safeParse({
        text: "Unsafe url test",
        attributedUrl: "javascript:alert(1)",
      }).success,
    ).toBe(false);
  });

  test("computes identical canonical hash material across whitespace variants and distinguishes locationStart", () => {
    const a = contentHashMaterial(
      { kind: "document", documentKey: DOC_1, locationStart: "loc-10" },
      "  The  obstacle   is the way ",
    );
    const b = contentHashMaterial(
      { kind: "document", documentKey: DOC_1, locationStart: "loc-10" },
      "the obstacle is the way",
    );
    const c = contentHashMaterial(
      { kind: "document", documentKey: DOC_1, locationStart: "loc-20" },
      "the obstacle is the way",
    );
    expect(a).toBe(b);
    expect(a).not.toBe(c);

    const standalone = prepareHighlight({
      kind: "standalone",
      text: "  Begin  at  once ",
      provenance: "unverified",
      attribution: { attributedTo: "Seneca" },
    });
    expect(standalone.originColumns.documentId).toBeNull();
    expect(standalone.originColumns.provenance).toBe("unverified");
    expect(standalone.hashMaterial).toBe("standalone\x1fbegin at once");
  });

  test("HighlightUpdateInputSchema requires at least one updated field and HighlightDeleteInputSchema validates UUID", () => {
    expect(HighlightUpdateInputSchema.safeParse({ id: DOC_1 }).success).toBe(
      false,
    );

    const updated = HighlightUpdateInputSchema.parse({
      id: DOC_1,
      text: "  Edited highlight text  ",
      note: "Added reflection",
    });
    expect(updated.text).toBe("Edited highlight text");
    expect(updated.note).toBe("Added reflection");

    expect(HighlightDeleteInputSchema.parse({ id: DOC_1 }).id).toBe(DOC_1);
    expect(HighlightDeleteInputSchema.safeParse({ id: "bad-id" }).success).toBe(
      false,
    );
  });

  test("ListHighlightsInputSchema validates microsecond cursors, projectId, query trimming, and limit coercion [control:b05-highlights-cursor-schema]", () => {
    const cursor = encodeHighlightListCursor({
      createdAt: "2026-12-07T12:34:56.789123Z",
      id: DOC_1,
    });
    expect(decodeHighlightListCursor(cursor)).toEqual({
      createdAt: "2026-12-07T12:34:56.789123Z",
      id: DOC_1,
    });

    const parsed = ListHighlightsInputSchema.parse({
      projectId: SNAP_1,
      query: "  spaced repetition  ",
      cursor,
      limit: "25",
    });
    expect(parsed).toEqual({
      projectId: SNAP_1,
      query: "spaced repetition",
      cursor,
      limit: 25,
    });
    expect(ListHighlightsInputSchema.parse(parsed)).toEqual(parsed);

    for (const badCursor of [
      "not-base64-json",
      btoa(JSON.stringify(["2026-12-07T12:34:56Z", "not-a-uuid"])),
      btoa(JSON.stringify(["2026-02-30T12:00:00Z", DOC_1])),
      btoa(JSON.stringify(["2026-13-01T25:00:00Z", DOC_1])),
    ]) {
      expect(
        ListHighlightsInputSchema.safeParse({ cursor: badCursor }).success,
      ).toBe(false);
    }
  });
});
