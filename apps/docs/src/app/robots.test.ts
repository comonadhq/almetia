import { describe, expect, test } from "bun:test";
import robots from "./robots";

describe("docs robots.txt", () => {
  test("allows indexing and points crawlers to the docs sitemap", () => {
    expect(robots()).toEqual({
      rules: {
        userAgent: "*",
        allow: "/",
      },
      sitemap: "https://docs.almetia.com/sitemap.xml",
    });
  });
});
