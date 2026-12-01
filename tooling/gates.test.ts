import { describe, expect, test } from "bun:test";
import { formatLine, parseLegs, parseParallelFlag } from "./gates";

describe("parseParallelFlag", () => {
  test("strips a leading --parallel flag without touching legs", () => {
    expect(parseParallelFlag(["--parallel", "a=true", "b=true"])).toEqual({
      parallel: true,
      rest: ["a=true", "b=true"],
    });
    expect(parseParallelFlag(["a=true"])).toEqual({
      parallel: false,
      rest: ["a=true"],
    });
  });
});

describe("parseLegs", () => {
  test("parses unique name=command pairs", () => {
    expect(parseLegs(["lint=oxlint .", "test=bun test"])).toEqual({
      legs: [
        { name: "lint", command: "oxlint ." },
        { name: "test", command: "bun test" },
      ],
    });
  });

  test("rejects empty arguments, duplicate names, and missing commands", () => {
    expect(parseLegs([])).toEqual({ error: "no leg given" });
    expect(parseLegs(["lint=oxlint", "lint=biome"])).toEqual({
      error: 'argument 2 "lint=biome" repeats the name "lint"',
    });
    expect(parseLegs(["lint=   "])).toEqual({
      error: 'argument 1 "lint=   " has an empty command',
    });
  });
});

describe("formatLine", () => {
  test("formats pass and exit outcomes with elapsed seconds", () => {
    expect(
      formatLine({
        leg: { name: "lint", command: "oxlint" },
        outcome: { kind: "pass" },
        seconds: 1.25,
      }),
    ).toBe("PASS lint (1.25 s)");
    expect(
      formatLine({
        leg: { name: "test", command: "bun test" },
        outcome: { kind: "exit", code: 1 },
        seconds: 0.5,
      }),
    ).toBe("FAIL test: exit 1 (0.50 s)");
  });
});
