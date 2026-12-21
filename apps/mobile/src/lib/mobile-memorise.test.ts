import { expect, test } from "bun:test";
import type { PreviewRecallResult } from "@almetia/schemas";
import { buildMobileMemoriseDraft } from "./mobile-memorise";

const preview = {
  version: "b".repeat(64),
  title: "Light",
  text: `${"Background. ".repeat(2_000)}\n\n🌙 The Moon reflects light.\n\nNext section.`,
  author: null,
  eligible: true,
  paused: false,
  suggestion: null,
} satisfies PreviewRecallResult;

test("a manual Cloze hides one literal phrase in its paragraph in a long Note", () => {
  expect(
    buildMobileMemoriseDraft("cloze", preview, { phrase: "Moon" }),
  ).toEqual({
    mode: "cloze",
    front: "🌙 The {{c1::Moon}} reflects light.",
  });
  for (const phrase of ["  ", "moon", "Sun"]) {
    expect(buildMobileMemoriseDraft("cloze", preview, { phrase })).toBeNull();
  }
  expect(
    buildMobileMemoriseDraft(
      "cloze",
      { ...preview, text: "{{c1::Sun}} or Moon?" },
      { phrase: "Moon" },
    ),
  ).toBeNull();
});

test("editing a suggested phrase restores the exact source, including the first character", () => {
  const suggestion = {
    mode: "cloze",
    front: "A {{c1::Moon}} reflects sunlight.",
  } satisfies PreviewRecallResult["suggestion"];
  const source = {
    ...preview,
    text: "🌙 The Moon reflects light.",
    suggestion,
  };
  expect(buildMobileMemoriseDraft("cloze", source, { phrase: "Moon" })).toEqual(
    suggestion,
  );
  expect(
    buildMobileMemoriseDraft("cloze", source, { phrase: "light" }),
  ).toEqual({
    mode: "cloze",
    front: "🌙 The Moon reflects {{c1::light}}.",
  });
});
