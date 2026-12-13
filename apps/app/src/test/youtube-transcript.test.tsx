import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, userEvent, waitFor } from "./setup";

const { YouTubeTranscriptCard } =
  await import("@/components/reader/youtube-transcript-card");

afterEach(cleanup);

function makeTrpcOk(data: unknown): Response {
  return new Response(JSON.stringify({ result: { data: { json: data } } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("B26 Web Reader YouTubeTranscriptCard [criterion:B26-UI-1]", () => {
  test("attaches a pasted transcript and a .vtt upload over /trpc with 0 /v1 calls", async () => {
    const calls: { url: string; body: string }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, body });
      if (url.includes("documents.attachTranscript")) {
        return makeTrpcOk({
          documentId: "11111111-1111-4111-8111-111111111111",
          snapshotId: "22222222-2222-4222-8222-222222222222",
          format: "txt",
          cueCount: 2,
          wordCount: 8,
          chunksCreated: 1,
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    try {
      let refreshCount = 0;
      const user = userEvent.setup();
      render(
        <YouTubeTranscriptCard
          documentId="11111111-1111-4111-8111-111111111111"
          title="Spaced Repetition Architecture"
          canonicalUrl="https://www.youtube.com/watch?v=dQw4w9WgXcQ"
          metadata={{
            provider: "youtube",
            videoId: "dQw4w9WgXcQ",
            channelName: "Almetia Channel",
            thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            hasTranscript: false,
          }}
          onTranscriptAttached={() => {
            refreshCount += 1;
          }}
        />,
      );

      expect(screen.getByText("Almetia Channel")).toBeTruthy();
      expect(screen.getByText("No transcript yet")).toBeTruthy();

      const textarea = screen.getByLabelText("Or paste transcript text");
      await user.type(textarea, "0:05 Active recall builds durable memory.");
      await user.click(
        screen.getByRole("button", { name: "Attach transcript" }),
      );

      await waitFor(() => {
        expect(refreshCount).toBe(1);
      });

      const fileInput = screen.getByLabelText(
        "Upload transcript file (.vtt, .srt, .txt)",
      );
      const vttFile = new File(
        ["WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nUploaded VTT cue."],
        "lecture.vtt",
        { type: "text/vtt" },
      );
      await user.upload(fileInput, vttFile);
      await waitFor(() => {
        expect(screen.getByText(/lecture\.vtt/)).toBeTruthy();
      });
      await user.click(
        screen.getByRole("button", { name: "Attach transcript" }),
      );

      await waitFor(() => {
        expect(refreshCount).toBe(2);
      });

      expect(calls).toHaveLength(2);
      expect(calls.every((call) => call.url.includes("/trpc/"))).toBe(true);
      expect(calls.some((call) => call.url.includes("/v1/"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
