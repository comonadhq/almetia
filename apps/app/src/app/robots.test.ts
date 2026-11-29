import { describe, expect, test } from "bun:test";
import robots from "./robots";

describe("portal robots.txt", () => {
  test("disallows all crawlers on the authenticated portal", () => {
    expect(robots()).toEqual({
      rules: {
        userAgent: "*",
        disallow: "/",
      },
    });
  });
});
