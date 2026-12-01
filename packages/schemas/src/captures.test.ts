import { describe, expect, test } from "bun:test";
import {
  CaptureListInputSchema,
  CaptureRetryInputSchema,
  CaptureUploadCreateInputSchema,
  canonicalizeCaptureValue,
  ImportSummarySchema,
  MAX_CAPTURE_UPLOAD_BYTES,
  SaveUrlInputSchema,
} from "./index";

describe("capture schemas", () => {
  test("canonicalizeCaptureValue sorts nested keys and drops undefined fields deterministically", () => {
    const first = canonicalizeCaptureValue({
      url: "https://example.com/a",
      meta: { b: 2, a: 1, ignored: undefined },
      tags: ["z", "a"],
    });
    const second = canonicalizeCaptureValue({
      tags: ["z", "a"],
      meta: { a: 1, b: 2 },
      url: "https://example.com/a",
    });

    expect(first).toBe(second);
    expect(first).toBe(
      '{"meta":{"a":1,"b":2},"tags":["z","a"],"url":"https://example.com/a"}',
    );
  });

  test("SaveUrlInputSchema defaults fallbackToInbox to true and accepts optional projectId and idempotencyKey", () => {
    const parsed = SaveUrlInputSchema.parse({
      url: "https://example.com/essay",
      projectId: "11111111-1111-4111-8111-111111111111",
      idempotencyKey: "  ios-share-1  ",
    });

    expect(parsed.projectId).toBe("11111111-1111-4111-8111-111111111111");
    expect(parsed.fallbackToInbox).toBe(true);
    expect(parsed.idempotencyKey).toBe("ios-share-1");
  });

  test("CaptureListInputSchema and CaptureRetryInputSchema enforce bounds and UUID ids", () => {
    expect(CaptureListInputSchema.parse({}).limit).toBe(50);
    expect(CaptureListInputSchema.parse({ limit: "20" }).limit).toBe(20);
    expect(CaptureListInputSchema.safeParse({ limit: "0" }).success).toBe(
      false,
    );
    expect(CaptureListInputSchema.safeParse({ limit: "abc" }).success).toBe(
      false,
    );
    expect(CaptureListInputSchema.safeParse({ state: "unknown" }).success).toBe(
      false,
    );
    expect(
      CaptureRetryInputSchema.safeParse({ id: "not-a-uuid" }).success,
    ).toBe(false);
  });

  test("CaptureUploadCreateInputSchema enforces non-empty 20 MB UTF-8 cap and ImportSummarySchema validates counts", () => {
    const valid = CaptureUploadCreateInputSchema.parse({
      provider: "kindle_clippings",
      filename: "My Clippings.txt",
      contentText: "The Odyssey (Homer)\n==========",
    });
    expect(valid.contentType).toBe("text/plain");

    expect(
      CaptureUploadCreateInputSchema.safeParse({
        provider: "kindle_clippings",
        filename: "empty.txt",
        contentText: "",
      }).success,
    ).toBe(false);

    expect(
      CaptureUploadCreateInputSchema.safeParse({
        provider: "kindle_clippings",
        filename: "huge.txt",
        contentText: "a".repeat(MAX_CAPTURE_UPLOAD_BYTES + 1),
      }).success,
    ).toBe(false);

    const summary = ImportSummarySchema.parse({
      sourceId: "11111111-1111-4111-8111-111111111111",
      documentsCreated: 1,
      documentsMatched: 2,
      highlightsCreated: 3,
      highlightsSkipped: 4,
      recallCardsCreated: 0,
    });
    expect(summary.documentsMatched).toBe(2);
  });
});
