import { expect, test } from "bun:test";
import {
  type CaptureFacts,
  type CaptureReceipt,
  resolveCapture,
} from "./capture-receipt";
import {
  type CaptureIntent,
  type FetchLike,
  checkCapture,
  submitCapture,
} from "./clipper";

const config = {
  spaceId: "29c41eff-c271-4b00-9bf2-51072f2183b7",
  apiBaseUrl: "https://api.example.test",
  token: "local",
};
const intent: CaptureIntent = {
  url: "https://example.test",
  mode: "url_only",
  readingStatus: "inbox",
  fallbackToInbox: true,
  idempotencyKey: "ext:one",
};
const eventId = "f0cc3f39-7587-4405-9327-81273f928c9d";
const docId = "d6937405-a6bb-4700-b6b6-f1ccd5dd2775";
const facts: CaptureFacts = {
  captureEventId: eventId,
  documentId: null,
  mode: "url_only",
  resolvedToInbox: false,
  duplicate: false,
  jobQueued: true,
  uploadId: null,
};
test("submission alone cannot establish a completed page [control:capture-destination]", async () => {
  for (const jobQueued of [false, true]) {
    for (const duplicate of [false, true]) {
      const result = resolveCapture({ ...facts, jobQueued, duplicate });
      expect(result.state).toBe(jobQueued || duplicate ? "pending" : "failed");
      expect(result.documentId).toBeNull();
      const completed = resolveCapture({
        ...facts,
        documentId: docId,
        duplicate,
        jobQueued,
      });
      expect(completed).toMatchObject({
        state: "completed",
        documentId: docId,
        duplicate,
      });
      expect(
        await checkCapture(config, completed, async () => {
          throw Error("Unexpected lookup");
        }),
      ).toEqual(completed);
    }
  }
  const partial = await checkCapture(config, resolveCapture(facts), async () =>
    Response.json({
      capture: {
        spaceId: config.spaceId,
        id: eventId,
        state: "processing",
        resultDocumentId: docId,
      },
    }),
  );
  expect(partial).toEqual(resolveCapture(facts));
});

type Step<A, B> = (input: A) => Promise<B>;
const identity = async <T>(value: T) => value;
function chain<A, B, C>(left: Step<A, B>, right: Step<B, C>): Step<A, C> {
  return async (value) => right(await left(value));
}
test("identity and grouping keep the first error and the request order [control:capture-order]", async () => {
  const submitPath = "POST /v1/captures/page";
  const detailPath = "GET /v1/captures/detail?id=" + eventId;
  for (const failure of ["before", "lost", "read", "none"]) {
    const effects: string[] = [];
    const transport: FetchLike = async (url, init) => {
      const path = init?.method + " " + url.slice(config.apiBaseUrl.length);
      effects.push(path);
      if (path === submitPath) {
        if (failure === "before") throw Error("before");
        effects.push("commit");
        if (failure === "lost") throw Error("lost");
        return Response.json(facts);
      }
      if (failure === "read") throw Error("read");
      return Response.json({
        capture: {
          spaceId: config.spaceId,
          id: eventId,
          state: "completed",
          resultDocumentId: docId,
          resolvedToInbox: true,
        },
      });
    };
    const submit = (value: CaptureIntent) =>
      submitCapture(config, value, transport);
    const resolve = async (value: CaptureFacts) => resolveCapture(value);
    const check = (value: CaptureReceipt) =>
      checkCapture(config, value, transport);
    const run = chain(chain(submit, resolve), check);
    for (const sequence of [
      run,
      chain(submit, chain(resolve, check)),
      chain(identity<CaptureIntent>, run),
      chain(run, identity<CaptureReceipt>),
    ]) {
      effects.length = 0;
      const outcome = await sequence(intent).catch((error: unknown) =>
        error instanceof Error ? error.message : error,
      );
      expect(outcome).toEqual(
        failure === "none"
          ? resolveCapture({
              ...facts,
              documentId: docId,
              resolvedToInbox: true,
            })
          : failure,
      );
      expect(effects).toEqual(
        failure === "before"
          ? [submitPath]
          : failure === "lost"
            ? [submitPath, "commit"]
            : [submitPath, "commit", detailPath],
      );
    }
  }
});

test("rejects an unscoped or malformed detail before opening the Document [control:capture-reply-scope]", async () => {
  const current = {
    ...config,
    spaceId: "70fc7ad6-9e8f-408b-91a3-af0858b0467b",
  };
  for (const fields of [
    { resultDocumentId: docId },
    { spaceId: current.spaceId, resultDocumentId: "wrong-document" },
    { spaceId: docId, resultDocumentId: docId },
  ]) {
    await expect(
      checkCapture(current, resolveCapture(facts), async () =>
        Response.json({
          capture: { id: eventId, state: "completed", ...fields },
        }),
      ),
    ).rejects.toThrow();
  }
});
