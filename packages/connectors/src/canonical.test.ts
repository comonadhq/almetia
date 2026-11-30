import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { contentHashMaterial } from "@almetia/schemas";
import { computeHighlightHash } from "./canonical";

describe("connector highlight hashing", () => {
  test("delegates to shared contentHashMaterial and matches the PostgreSQL backfill digest", () => {
    const docId = "aaaaaaaa-0002-4000-8000-000000000002";
    const text = "Tell me, Muse, of the man of many turns";
    const expected = createHash("sha256")
      .update(
        contentHashMaterial(
          { kind: "document", documentKey: docId, locationStart: null },
          text,
        ),
        "utf8",
      )
      .digest("hex");

    expect(computeHighlightHash(docId, text, null)).toBe(expected);
    expect(computeHighlightHash(docId, text, null)).toBe(
      "fd434930b1f6b053ffb1a628109338fe9d08c25a025eab5f268ea6b5a3d1e7ff",
    );
    expect(computeHighlightHash(docId, text, "loc-42")).not.toBe(expected);
  });
});
