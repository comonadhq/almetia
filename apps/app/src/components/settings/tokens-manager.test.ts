import { describe, expect, test } from "bun:test";
import { resolveExpiryDays } from "./tokens-manager";

describe("resolveExpiryDays", () => {
  test("preserves null when No expiry is selected", () => {
    expect(resolveExpiryDays("none")).toBeNull();
  });

  test("returns the selected day count or falls back to 90 for unknown ids", () => {
    expect(resolveExpiryDays("30")).toBe(30);
    expect(resolveExpiryDays("365")).toBe(365);
    expect(resolveExpiryDays("unknown")).toBe(90);
  });
});
