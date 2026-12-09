import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  classifySharedText,
  type SharedTextClassification,
} from "./share-classify";

const ExpectedClassificationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("empty") }),
  z.strictObject({
    kind: z.literal("url"),
    url: z.string(),
    title: z.string().nullable(),
  }),
  z.strictObject({
    kind: z.literal("passage"),
    text: z.string(),
    sourceUrl: z.string().nullable(),
  }),
]);

const FixtureSchema = z.array(
  z.strictObject({
    name: z.string(),
    input: z.string(),
    expected: ExpectedClassificationSchema,
  }),
);

const MOBILE_ROOT = path.resolve(import.meta.dir, "../..");
const FIXTURE_PATH = path.join(
  MOBILE_ROOT,
  "ios-extensions",
  "ShareExtension",
  "classify-shared-text-fixtures.json",
);
const SWIFT_CLASSIFIER_PATH = path.join(
  MOBILE_ROOT,
  "ios-extensions",
  "ShareExtension",
  "ShareTextClassifier.swift",
);

describe("B14 shared TS and Swift classifySharedText fixture parity [control:b14-classify-parity]", () => {
  test("classifies every shared fixture identically in TypeScript and preserves passages containing URLs [criterion:B14-CLASSIFY-1]", () => {
    const fixtures = FixtureSchema.parse(
      JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")),
    );
    expect(fixtures.length).toBeGreaterThanOrEqual(15);

    for (const fixture of fixtures) {
      const actual: SharedTextClassification = classifySharedText(
        fixture.input,
      );
      expect(actual).toEqual(fixture.expected);
    }
  });

  test("compiles and runs Swift ShareTextClassifier against the exact same fixture table on macOS [criterion:B14-CLASSIFY-1]", () => {
    if (process.platform !== "darwin") {
      return;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "almetia-b14-swift-"));
    try {
      const harnessPath = path.join(tmpDir, "main.swift");
      const binPath = path.join(tmpDir, "classifier-parity");
      const swiftHarness = `
import Foundation

struct FixtureExpected: Decodable {
  let kind: String
  let url: String?
  let title: String?
  let text: String?
  let sourceUrl: String?
}

struct FixtureCase: Decodable {
  let name: String
  let input: String
  let expected: FixtureExpected
}

let fixturePath = CommandLine.arguments[1]
let data = try Data(contentsOf: URL(fileURLWithPath: fixturePath))
let cases = try JSONDecoder().decode([FixtureCase].self, from: data)
var mismatches: [String] = []

for item in cases {
  let actual = classifySharedText(item.input)
  let expected: SharedTextClassification
  switch item.expected.kind {
  case "empty":
    expected = .empty
  case "url":
    expected = .url(url: item.expected.url ?? "", title: item.expected.title)
  case "passage":
    expected = .passage(text: item.expected.text ?? "", sourceUrl: item.expected.sourceUrl)
  default:
    mismatches.append("Unknown expected kind for \\(item.name)")
    continue
  }
  if actual != expected {
    mismatches.append("Mismatch on \\(item.name): got \\(actual), expected \\(expected)")
  }
}

if !mismatches.isEmpty {
  fputs(mismatches.joined(separator: "\\n") + "\\n", stderr)
  exit(1)
}
print("swift-classify-parity: \\(cases.count) passed")
`;
      fs.writeFileSync(harnessPath, swiftHarness, "utf8");

      const compile = spawnSync(
        "xcrun",
        ["swiftc", SWIFT_CLASSIFIER_PATH, harnessPath, "-o", binPath],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(compile.status).toBe(0);

      const run = spawnSync(binPath, [FIXTURE_PATH], {
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain("swift-classify-parity:");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
