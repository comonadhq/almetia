import { describe, expect, test } from "bun:test";
import {
  buildImageDocumentSnapshotMarkdown,
  CaptureListInputSchema,
  CaptureRetryInputSchema,
  CaptureUploadCreateInputSchema,
  canonicalizeCaptureValue,
  DocumentKindSchema,
  deriveImageDocumentTitle,
  ImageCaptureInputSchema,
  ImportSummarySchema,
  MAX_CAPTURE_UPLOAD_BYTES,
  projectMarkdownToReaderText,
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

  test("DocumentKindSchema accepts image and ImageCaptureInputSchema plus snapshot helpers preserve captions with brackets [criterion:B14-IMAGE-1]", () => {
    const mediaId = "33333333-3333-4333-8333-333333333333";
    expect(DocumentKindSchema.parse("image")).toBe("image");

    const parsed = ImageCaptureInputSchema.parse({
      mediaId,
      caption: "Whiteboard [diagram]\nSecond line of caption.",
      idempotencyKey: "  ios-img-1  ",
    });
    expect(parsed.provider).toBe("ios_share");
    expect(parsed.readingStatus).toBe("inbox");
    expect(parsed.fallbackToInbox).toBe(true);
    expect(parsed.idempotencyKey).toBe("ios-img-1");

    expect(deriveImageDocumentTitle(undefined, parsed.caption)).toBe(
      "Whiteboard [diagram]",
    );
    expect(deriveImageDocumentTitle("  Custom Title  ", parsed.caption)).toBe(
      "Custom Title",
    );
    expect(deriveImageDocumentTitle(undefined, "   ")).toBe("Shared Image");

    const mdWithCaption = buildImageDocumentSnapshotMarkdown(
      mediaId,
      parsed.caption,
    );
    expect(mdWithCaption).toBe(
      `![](almetia-media:${mediaId})\n\nWhiteboard [diagram]\nSecond line of caption.`,
    );
    const projected = projectMarkdownToReaderText(mdWithCaption);
    expect(projected.media.length).toBe(1);
    expect(projected.media[0]?.mediaId).toBe(mediaId);
    expect(projected.media[0]?.anchorOffset).toBe(0);
    expect(projected.plainText).toBe(
      "Whiteboard [diagram] Second line of caption.",
    );

    const mdParagraphs = buildImageDocumentSnapshotMarkdown(
      mediaId,
      "Paragraph one.\n\nParagraph two [note].",
    );
    expect(projectMarkdownToReaderText(mdParagraphs).plainText).toBe(
      "Paragraph one.\n\nParagraph two [note].",
    );

    const mdBare = buildImageDocumentSnapshotMarkdown(mediaId, "   ");
    expect(mdBare).toBe(`![](almetia-media:${mediaId})`);
    const projectedBare = projectMarkdownToReaderText(mdBare);
    expect(projectedBare.plainText).toBe("");
    expect(projectedBare.media.length).toBe(1);
    expect(projectedBare.media[0]?.mediaId).toBe(mediaId);
  });
});
