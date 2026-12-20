import { describe, expect, test } from "bun:test";
import { ApiClientError } from "../../lib/api";
import {
  applyReader,
  resolveReader,
  type ReaderDecision,
  type ReaderIntent,
  type ReaderState,
} from "./reader-triage";

const later = {
  id: "reader",
  readingStatus: "later",
  brainStatus: "none",
  syncSeq: 8,
} satisfies ReaderState;
const archive = {
  ...later,
  readingStatus: "archived",
  syncSeq: 9,
} satisfies ReaderState;
const decision = resolveReader(later, { kind: "move", queue: "archived" });

describe("Reader choices [control:reader-replay] [prop:reader-replay]", () => {
  test("only a confirmed archive can restore its previous queue, and Keep changes only curation", async () => {
    expect(decision).toEqual({
      documentId: "reader",
      baseSyncSeq: 8,
      readingStatus: "archived",
    });
    const result = await applyReader(decision, {
      write: async () => ({
        document: archive,
        previousReadingStatus: "later",
      }),
      read: async () => {
        throw new Error("Unexpected read");
      },
    });
    expect(result).toEqual({
      kind: "saved",
      document: archive,
      undo: { kind: "undo", queue: "later", revision: 9 },
    });
    if (result.kind !== "saved" || !result.undo)
      throw new Error("Expected Undo");
    expect(resolveReader({ ...archive, syncSeq: 12 }, result.undo)).toEqual({
      documentId: "reader",
      baseSyncSeq: 9,
      readingStatus: "later",
    });
    expect(resolveReader(archive, { kind: "toggleKeep" })).toEqual({
      documentId: "reader",
      baseSyncSeq: 9,
      brainStatus: "evergreen",
    });
    expect(
      resolveReader(
        { ...archive, brainStatus: "evergreen" },
        { kind: "toggleKeep" },
      ),
    ).toEqual({ documentId: "reader", baseSyncSeq: 9, brainStatus: "none" });
  });

  test("preserves the first error, makes one read after conflict or lost reply and never repeats a write", async () => {
    for (const status of [0, 409, 403, 404, 500, 503]) {
      for (const failRead of [true, false]) {
        const calls: string[] = [];
        const error = new ApiClientError(status, "First failure");
        const result = await applyReader(decision, {
          write: async () => {
            calls.push("write");
            throw error;
          },
          read: async () => {
            calls.push("read");
            if (failRead) throw new Error("Read failure");
            return archive;
          },
        });
        const recover = status === 409 || status === 0 || status >= 500;
        expect(calls).toEqual(recover ? ["write", "read"] : ["write"]);
        expect(result).toEqual(
          recover && !failRead
            ? { kind: "reconciled", document: archive, error }
            : { kind: "failed", error },
        );
      }
    }
  });

  test("missing revisions stop the flow before any write", async () => {
    const calls: string[] = [];
    const change = resolveReader(
      { ...later, syncSeq: undefined },
      { kind: "move", queue: "archived" },
    );
    expect(
      await applyReader(change, {
        write: async () => {
          calls.push("write");
          return { document: archive };
        },
        read: async () => {
          calls.push("read");
          return later;
        },
      }),
    ).toEqual({
      kind: "failed",
      error: new Error("Reload the document to check its current state."),
    });
    expect(calls).toEqual([]);
  });

  test("regrouping archive, Undo and Keep preserves the first error and call order [control:reader-composition]", async () => {
    type Result = Awaited<ReturnType<typeof applyReader>>;
    type Saved = Extract<Result, { kind: "saved" }>;
    type Step = (state: Saved) => Promise<Result>;
    const compose =
      (first: Step, second: Step): Step =>
      async (input) => {
        const result = await first(input);
        return result.kind === "saved" ? second(result) : result;
      };
    const identity: Step = async (value) => value;
    const initial: Saved = { kind: "saved", document: later, undo: null };
    const restored = { ...later, syncSeq: 10 };
    const kept = {
      ...restored,
      brainStatus: "evergreen",
      syncSeq: 11,
    } satisfies ReaderState;
    for (const status of [200, 0, 403]) {
      const error = new ApiClientError(status, "Write failed");
      const calls: Array<ReaderDecision | "read"> = [];
      const command =
        (document: ReaderState, intent?: ReaderIntent): Step =>
        async (input) => {
          const action = intent ?? input.undo;
          if (!action) throw new Error("Missing archive receipt");
          return applyReader(resolveReader(input.document, action), {
            write: async (change) => {
              calls.push(change);
              if (action.kind === "undo" && status !== 200) throw error;
              return {
                document,
                previousReadingStatus: input.document.readingStatus,
              };
            },
            read: async () => {
              calls.push("read");
              return restored;
            },
          });
        };
      const finish = command(archive, { kind: "move", queue: "archived" });
      const undo = command(restored);
      const keep = command(kept, { kind: "toggleKeep" });
      const left = compose(compose(finish, undo), keep);
      const right = compose(finish, compose(undo, keep));
      const expected: typeof calls = [
        { documentId: later.id, readingStatus: "archived", baseSyncSeq: 8 },
        { documentId: later.id, readingStatus: "later", baseSyncSeq: 9 },
      ];
      if (status === 0) expected.push("read");
      if (status === 200)
        expected.push({
          documentId: later.id,
          brainStatus: "evergreen",
          baseSyncSeq: 10,
        });
      for (const run of [
        left,
        right,
        compose(identity, left),
        compose(right, identity),
      ]) {
        calls.length = 0;
        const result = await run(initial);
        expect(calls).toEqual(expected);
        if (status === 0)
          expect(result).toEqual({
            kind: "reconciled",
            document: restored,
            error,
          });
        else if (status === 403)
          expect(result).toEqual({ kind: "failed", error });
        else
          expect(result).toEqual({ kind: "saved", document: kept, undo: null });
      }
    }
  });
});
