import { describe, expect, test } from "bun:test";
import { buildOrTsQuery } from "./related";

describe("buildOrTsQuery", () => {
  test("extracts deduplicated significant tokens joined with Postgres OR syntax", () => {
    expect(
      buildOrTsQuery(
        "How Spaced Repetition and Evergreen Knowledge Systems beat bookmarking systems",
      ),
    ).toBe(
      "spaced | repetition | evergreen | knowledge | systems | beat | bookmarking",
    );
  });

  test("returns empty string when input contains only stop words or short tokens", () => {
    expect(buildOrTsQuery("the and for with to of in")).toBe("");
  });
});
