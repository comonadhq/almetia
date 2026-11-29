import { describe, expect, test } from "bun:test";
import { DEFAULT_API_URL, safeOrigin } from "./origins";

describe("safeOrigin", () => {
  test("returns origin for valid http and https URLs", () => {
    expect(safeOrigin("https://api.almetia.com/v1", DEFAULT_API_URL)).toBe(
      "https://api.almetia.com",
    );
    expect(safeOrigin("http://127.0.0.1:3602/health", DEFAULT_API_URL)).toBe(
      "http://127.0.0.1:3602",
    );
  });

  test("falls back on empty, malformed, or non-http protocols", () => {
    expect(safeOrigin(undefined, DEFAULT_API_URL)).toBe(DEFAULT_API_URL);
    expect(safeOrigin("   ", DEFAULT_API_URL)).toBe(DEFAULT_API_URL);
    expect(safeOrigin("javascript:alert(1)", DEFAULT_API_URL)).toBe(
      DEFAULT_API_URL,
    );
    expect(safeOrigin("not-a-url", DEFAULT_API_URL)).toBe(DEFAULT_API_URL);
  });
});
