import { describe, expect, test } from "bun:test";
import { MAX_TRANSCRIPT_BYTES } from "@almetia/schemas";
import { parseTranscript } from "./youtube";

describe("B26 YouTube transcript parser [criterion:B26-TRANSCRIPT-1]", () => {
  test("parses WebVTT with headers, NOTE/STYLE blocks, inline tags, and rolling duplicates cleanly", () => {
    const vtt = [
      "\uFEFFWEBVTT",
      "Kind: captions",
      "Language: en",
      "",
      "NOTE ignore this comment",
      "",
      "STYLE",
      "::cue { color: white; }",
      "",
      "00:00:01.000 --> 00:00:04.500 align:start position:0%",
      "<v Speaker><c>Welcome</c> to <00:00:02.000>Almetia &amp; Recall.</v>",
      "",
      "00:00:04.500 --> 00:00:08.000",
      "Welcome to Almetia & Recall.",
      "",
      "01:02:05.250 --> 01:02:09.000",
      "Spaced repetition strengthens memory.",
    ].join("\n");

    const parsed = parseTranscript({ content: vtt, format: "auto" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.format).toBe("vtt");
    expect(parsed.value.cues).toHaveLength(2);
    expect(parsed.value.cues[0]).toEqual({
      startSeconds: 1,
      timestampLabel: "00:01",
      text: "Welcome to Almetia & Recall.",
    });
    expect(parsed.value.cues[1]).toEqual({
      startSeconds: 3725,
      timestampLabel: "1:02:05",
      text: "Spaced repetition strengthens memory.",
    });
    expect(parsed.value.markdown).toBe(
      "[00:01] Welcome to Almetia & Recall.\n\n[1:02:05] Spaced repetition strengthens memory.",
    );
    expect(parsed.value.sanitizedHtml).toContain("Almetia &amp; Recall.");
    expect(parsed.value.wordCount).toBe(9);
  });

  test("parses SubRip (.srt) and strips XSS payloads from cues [prop:b26-youtube-transcript-attach]", () => {
    const srt = [
      "1",
      "00:00:10,000 --> 00:00:14,000",
      "<i>First idea</i> <script>alert(1)</script><img src=x onerror=alert(2)>",
      "",
      "2",
      "00:01:20,500 --> 00:01:25,000",
      '{\\an8}Click <a href="javascript:evil()">here</a> safely.',
    ].join("\r\n");

    const parsed = parseTranscript({
      content: srt,
      format: "auto",
      filename: "lecture.srt",
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.format).toBe("srt");
    expect(parsed.value.cues).toHaveLength(2);
    expect(parsed.value.markdown).not.toContain("<script");
    expect(parsed.value.markdown).not.toContain("onerror");
    expect(parsed.value.markdown).not.toContain("javascript:");
    expect(parsed.value.sanitizedHtml).not.toContain("<script");
    expect(parsed.value.sanitizedHtml).not.toContain("onerror");
    expect(parsed.value.sanitizedHtml).not.toContain("javascript:");
    expect(parsed.value.cues[0]?.text).toBe("First idea");
    expect(parsed.value.cues[1]?.text).toBe("Click here safely.");
  });

  test("parses plain text and YouTube open-tab alternating timestamp lines", () => {
    const clipperDump = [
      "0:12",
      "Systems thinking starts with boundaries.",
      "1:05",
      "Feedback loops shape long-term behavior.",
    ].join("\n");

    const parsed = parseTranscript({ content: clipperDump, format: "txt" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.format).toBe("txt");
    expect(parsed.value.cues).toEqual([
      {
        startSeconds: 12,
        timestampLabel: "00:12",
        text: "Systems thinking starts with boundaries.",
      },
      {
        startSeconds: 65,
        timestampLabel: "01:05",
        text: "Feedback loops shape long-term behavior.",
      },
    ]);
    expect(parsed.value.markdown).toBe(
      "[00:12] Systems thinking starts with boundaries.\n\n[01:05] Feedback loops shape long-term behavior.",
    );
  });

  test("rejects empty transcripts and payloads larger than 2 MB", () => {
    const empty = parseTranscript({ content: "   \n  " });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.code).toBe("empty_transcript");
    }

    const oversized = parseTranscript({
      content: "a".repeat(MAX_TRANSCRIPT_BYTES + 1),
      format: "txt",
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.code).toBe("transcript_too_large");
    }
  });

  test("sanitizes repeated unclosed script tags in linear time without quadratic regex backtracking", () => {
    const hostilePayload = `${"<script>".repeat(16_000)} Safe caption text.`;
    const startedAt = performance.now();
    const parsed = parseTranscript({
      content: hostilePayload,
      format: "txt",
    });
    const elapsedMs = performance.now() - startedAt;

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(elapsedMs).toBeLessThan(200);
    expect(parsed.value.cues[0]?.text).toBe("Safe caption text.");
    expect(parsed.value.sanitizedHtml).not.toContain("<script");

    const nestedAndEncoded = parseTranscript({
      content:
        "Intro <script>alert(1)</script> &lt;script&gt;alert(2)&lt;/script&gt; <foo<script>alert(3)</script> End.",
      format: "txt",
    });
    expect(nestedAndEncoded.ok).toBe(true);
    if (!nestedAndEncoded.ok) return;
    expect(nestedAndEncoded.value.cues[0]?.text).not.toContain("alert(");
    expect(nestedAndEncoded.value.cues[0]?.text).toContain("Intro");
    expect(nestedAndEncoded.value.cues[0]?.text).toContain("End.");
    expect(nestedAndEncoded.value.sanitizedHtml).not.toContain("<script");
  });

  test("preserves repeated VTT and SRT captions at distinct timestamps while deduplicating overlapping cues", () => {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:02.000",
      "No.",
      "",
      "00:00:02.000 --> 00:00:02.500",
      "No.",
      "",
      "00:00:10.000 --> 00:00:11.000",
      "No.",
    ].join("\n");

    const parsedVtt = parseTranscript({ content: vtt, format: "vtt" });
    expect(parsedVtt.ok).toBe(true);
    if (!parsedVtt.ok) return;
    expect(parsedVtt.value.cues).toEqual([
      { startSeconds: 1, timestampLabel: "00:01", text: "No." },
      { startSeconds: 10, timestampLabel: "00:10", text: "No." },
    ]);

    const srt = [
      "1",
      "00:00:01,000 --> 00:00:02,000",
      "No.",
      "",
      "2",
      "00:00:01,500 --> 00:00:02,500",
      "No.",
      "",
      "3",
      "00:00:10,000 --> 00:00:11,000",
      "No.",
    ].join("\n");

    const parsedSrt = parseTranscript({ content: srt, format: "srt" });
    expect(parsedSrt.ok).toBe(true);
    if (!parsedSrt.ok) return;
    expect(parsedSrt.value.cues).toEqual([
      { startSeconds: 1, timestampLabel: "00:01", text: "No." },
      { startSeconds: 10, timestampLabel: "00:10", text: "No." },
    ]);
  });
});
