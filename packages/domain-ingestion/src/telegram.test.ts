import { describe, expect, test } from "bun:test";
import {
  derivePlaceholderTitleFromUrl,
  isPlaceholderDocumentTitle,
  type TitleCheckInput,
} from "./telegram";

const EXTRACTED = "Commonplace Books in Practice";
const SLUG_URL = "https://example.com/some-article";
const LONG_URL = `https://example.com/${"a".repeat(290)}`;

function check(overrides: Partial<TitleCheckInput>) {
  return isPlaceholderDocumentTitle({
    title: SLUG_URL,
    canonicalUrl: SLUG_URL,
    documentKind: "web",
    extractedTitle: EXTRACTED,
    ...overrides,
  });
}

describe("derivePlaceholderTitleFromUrl", () => {
  test.each([
    ["https://example.com/some-article", "some article (example.com)"],
    ["https://example.com/", "example.com"],
    ["https://example.com/a_b-c%20d", "a b c d (example.com)"],
  ])("derives %s as %s", (url, expected) => {
    expect(derivePlaceholderTitleFromUrl(url)).toBe(expected);
  });

  test("caps the derived title at 300 characters", () => {
    expect(derivePlaceholderTitleFromUrl(LONG_URL)).toHaveLength(300);
  });

  test("falls back to the sliced input when the URL does not parse", () => {
    expect(derivePlaceholderTitleFromUrl("not a url")).toBe("not a url");
  });
});

describe("isPlaceholderDocumentTitle [control:b02-slug-title-unit]", () => {
  test.each([
    ["derived slug fallback", "some article (example.com)", SLUG_URL],
    ["bare hostname fallback", "example.com", SLUG_URL],
    ["exact canonical URL", SLUG_URL, SLUG_URL],
    [
      "300-character slice of an over-300-character URL",
      LONG_URL.slice(0, 300),
      LONG_URL,
    ],
    [
      "derived fallback of an over-300-character URL",
      derivePlaceholderTitleFromUrl(LONG_URL),
      LONG_URL,
    ],
  ])(
    "replaces the %s with the extracted title",
    (_name, title, canonicalUrl) => {
      expect(check({ title, canonicalUrl })).toEqual({
        kind: "replace",
        title: EXTRACTED,
      });
    },
  );

  test("replaces the YouTube watch placeholder only for a video", () => {
    const title = "watch (www.youtube.com)";
    expect(check({ title, documentKind: "video" })).toEqual({
      kind: "replace",
      title: EXTRACTED,
    });
    expect(check({ title, documentKind: "web" })).toEqual({ kind: "keep" });
  });

  test.each([
    ["an explicit user title", "My Custom Reading Title"],
    ["a user title that extends the hostname", "example.com notes"],
    ["a user title that only differs by case", "Example.com"],
  ])("keeps %s", (_name, title) => {
    expect(check({ title })).toEqual({ kind: "keep" });
  });

  test.each([
    ["user", "example.com"],
    ["user", SLUG_URL],
    ["extracted", "example.com"],
  ])(
    "keeps a title equal to a URL fallback when titleSource is %s",
    (titleSource, title) => {
      expect(check({ title, titleSource })).toEqual({ kind: "keep" });
    },
  );

  test("keeps the URL fallback when the Document has no canonical URL", () => {
    expect(
      check({ title: "some article (example.com)", canonicalUrl: null }),
    ).toEqual({ kind: "keep" });
  });

  test.each([
    ["empty", ""],
    ["whitespace-only", "  \n\t"],
    ["the canonical URL the extractor uses for an untitled page", SLUG_URL],
  ])(
    "keeps the fallback title when the extracted title is %s",
    (_name, extractedTitle) => {
      expect(
        check({ title: "some article (example.com)", extractedTitle }),
      ).toEqual({ kind: "keep" });
    },
  );
});
