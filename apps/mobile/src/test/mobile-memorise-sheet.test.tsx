import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  MemoriseInputSchema,
  type MemoriseReceipt,
  type MemoriseSource,
  type PreviewRecallResult,
} from "@almetia/schemas";
import {
  createLocalSpaceStore,
  type LocalSpaceStore,
  openAutoSqlite,
} from "@almetia/sqlite-sync";
import {
  markMobileSpaceVerified,
  resetMobileSpaceVerificationState,
} from "../lib/mobile-space-view";
import {
  getMobileSyncEpoch,
  syncMobileSessionUser,
} from "../lib/sync-lifecycle";
import {
  act,
  cleanup,
  fireEvent,
  getRecordedAnnouncements,
  installMobileAppTestMocks,
  render,
  resetMobileTestHarness,
  screen,
  setMockMobileAuthState,
  setMockMobileSpaceStore,
  setTestPlatformOs,
  setTestReduceMotion,
  triggerMockHardwareBackPress,
  waitFor,
} from "./native";

installMobileAppTestMocks();

const { MobileMemoriseSheet } =
  await import("../components/MobileMemoriseSheet");
const userId = "reader";
const spaceId = "11111111-1111-4111-8111-111111111111";
const highlight = {
  kind: "highlight",
  highlightId: "22222222-2222-4222-8222-222222222222",
} satisfies MemoriseSource;
const note = {
  kind: "note",
  noteId: "66666666-6666-4666-8666-666666666666",
} satisfies MemoriseSource;
const passage = "Light travels in waves.";
const selection = {
  kind: "selection",
  documentId: "33333333-3333-4333-8333-333333333333",
  anchor: {
    snapshotId: "44444444-4444-4444-8444-444444444444",
    exact: passage,
    prefix: "🌙 ",
    suffix: " Sound does too.",
    startOffset: 3,
    endOffset: 3 + passage.length,
  },
  note: "Compare sound.",
  color: "amber",
} satisfies MemoriseSource;
const preview = {
  version: "a".repeat(64),
  text: passage,
  title: "Physics",
  author: "A. Reader",
  paused: false,
  eligible: true,
  suggestion: { mode: "qa", front: "How does light travel?", back: "Waves" },
} satisfies PreviewRecallResult;
const receipt = {
  cardId: "55555555-5555-4555-8555-555555555555",
  subject: highlight,
} satisfies MemoriseReceipt;
const originalFetch = globalThis.fetch;
let store: LocalSpaceStore;

beforeEach(async () => {
  store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
  store.initSchema();
  store.setActiveSpaceOwner(spaceId, userId);
  resetMobileSpaceVerificationState();
  syncMobileSessionUser(userId);
  markMobileSpaceVerified({
    userId,
    spaceId,
    syncEpoch: getMobileSyncEpoch(),
    store,
  });
  setMockMobileSpaceStore(store);
  setMockMobileAuthState({
    session: {
      user: { id: userId, app_metadata: {} },
      access_token: "reader-token",
    },
  });
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  store.close();
  resetMobileTestHarness();
  resetMobileSpaceVerificationState();
});

function openSheet(
  source: MemoriseSource,
  ...responses: (() => Response | Promise<Response>)[]
) {
  const requests: Request[] = [];
  const saved: MemoriseReceipt[] = [];
  const closed: string[] = [];
  Reflect.set(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    const respond = responses.shift();
    if (!respond) throw new Error("Unexpected request");
    return respond();
  });
  const view = (target: MemoriseSource, owner = userId) => (
    <MobileMemoriseSheet
      source={target}
      sessionUserId={owner}
      onClose={() => closed.push("closed")}
      onSaved={(value) => saved.push(value)}
    />
  );
  const sheet = render(view(source));
  return {
    requests,
    saved,
    closed,
    show: (target: MemoriseSource, owner?: string) =>
      sheet.rerender(view(target, owner)),
  };
}

test("an explicit retry sends the same selection, edited card, version and operation after a lost reply [control:mobile-memorise-retry]", async () => {
  const { requests, saved } = openSheet(
    selection,
    () => Response.json(preview),
    () => {
      throw new TypeError("Lost reply");
    },
    () => Response.json(receipt),
  );
  await screen.findByText(passage);
  expect(requests).toHaveLength(1);
  fireEvent.change(screen.getByLabelText("Answer"), {
    target: { value: "In waves." },
  });
  fireEvent.click(screen.getByLabelText("Add to Review"));
  const retry = await screen.findByLabelText("Retry");
  expect(saved).toEqual([]);
  expect(requests).toHaveLength(2);
  expect(screen.getByDisplayValue("In waves.").hasAttribute("disabled")).toBe(
    true,
  );
  fireEvent.click(retry);
  await waitFor(() => expect(saved).toEqual([receipt]));
  expect(
    requests.map((request) => [
      request.method,
      request.url,
      request.headers.get("authorization"),
    ]),
  ).toEqual([
    [
      "POST",
      "https://api.almetia.test/v1/recall/preview",
      "Bearer reader-token",
    ],
    [
      "POST",
      "https://api.almetia.test/v1/recall/memorise",
      "Bearer reader-token",
    ],
    [
      "POST",
      "https://api.almetia.test/v1/recall/memorise",
      "Bearer reader-token",
    ],
  ]);
  const [load, first, repeated] = await Promise.all(
    requests.map((request) => request.json()),
  );
  expect(load).toEqual({ source: selection, mode: "qa" });
  const { operationId } = MemoriseInputSchema.parse(first);
  expect(first).toEqual({
    source: selection,
    version: preview.version,
    operationId,
    draft: { mode: "qa", front: "How does light travel?", back: "In waves." },
  });
  expect(repeated).toEqual(first);
  expect(getRecordedAnnouncements()).toEqual([
    "We could not confirm the save. Reconnect and retry to avoid adding a second card.",
    "Added to Review.",
  ]);
});

test("Back closes the sheet and ignores a pending preview without writing [control:mobile-memorise-cancel]", async () => {
  setTestPlatformOs("android");
  setTestReduceMotion(true);
  const pending = Promise.withResolvers<Response>();
  const { closed, requests, saved } = openSheet(
    highlight,
    () => pending.promise,
  );
  await waitFor(() =>
    expect(
      screen
        .getByRole("dialog", { name: "Memorise" })
        .getAttribute("data-animation-type"),
    ).toBe("none"),
  );
  expect(screen.getByLabelText("Add to Review").hasAttribute("disabled")).toBe(
    true,
  );
  act(() => {
    expect(triggerMockHardwareBackPress()).toBe(true);
  });
  await act(async () => {
    pending.resolve(Response.json(preview));
  });
  expect(closed).toEqual(["closed"]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.signal.aborted).toBe(true);
  expect(screen.queryByText(passage)).toBeNull();
  expect(saved).toEqual([]);
});

test("a reader keeps manual edits offline and reviews a changed Highlight before confirming again [control:mobile-memorise-stale]", async () => {
  const loaded = Promise.withResolvers<Response>();
  const changed = {
    ...preview,
    version: "c".repeat(64),
    text: "Light also behaves like a particle.",
  };
  const { requests, saved } = openSheet(
    highlight,
    () => {
      throw new TypeError("Offline");
    },
    () => loaded.promise,
    () => new Response(null, { status: 409 }),
    () => Response.json(changed),
    () => Response.json(receipt),
  );
  const retry = await screen.findByLabelText("Retry preview");
  expect(screen.queryByLabelText("Add to Review")).toBeNull();
  fireEvent.change(screen.getByLabelText("Question"), {
    target: { value: "How does light behave?" },
  });
  fireEvent.click(retry);
  fireEvent.change(screen.getByLabelText("Answer"), {
    target: { value: "Like waves." },
  });
  expect(requests).toHaveLength(2);
  await act(async () => {
    loaded.resolve(
      Response.json({ ...preview, paused: true, eligible: false }),
    );
  });
  await screen.findByText(/practice is paused/i);
  screen.getByText(/unread/i);
  fireEvent.click(screen.getByLabelText("Add to Review"));
  await screen.findByText(/source changed/i);
  expect(screen.queryByLabelText("Add to Review")).toBeNull();
  expect(saved).toEqual([]);
  fireEvent.click(screen.getByLabelText("Retry preview"));
  await screen.findByText(changed.text);
  expect(requests).toHaveLength(4);
  screen.getByDisplayValue("Like waves.");
  fireEvent.change(screen.getByLabelText("Answer"), {
    target: { value: "Like waves and particles." },
  });
  fireEvent.click(screen.getByLabelText("Add to Review"));
  await waitFor(() => expect(saved).toEqual([receipt]));
  const first = MemoriseInputSchema.parse(await requests[2]?.json());
  const second = MemoriseInputSchema.parse(await requests[4]?.json());
  expect(first).toEqual({
    operationId: first.operationId,
    source: highlight,
    version: preview.version,
    draft: { mode: "qa", front: "How does light behave?", back: "Like waves." },
  });
  expect(second).toEqual({
    operationId: expect.not.stringMatching(first.operationId),
    source: highlight,
    version: changed.version,
    draft: {
      mode: "qa",
      front: "How does light behave?",
      back: "Like waves and particles.",
    },
  });
});

test("a saved Note with no suggestion accepts only a literal Cloze phrase [control:mobile-memorise-cloze]", async () => {
  const version = "b".repeat(64);
  const { requests, saved } = openSheet(
    note,
    () => Response.json(preview),
    () => Response.json({ ...preview, version, suggestion: null }),
    () => Response.json({ ...receipt, subject: note }),
  );
  await screen.findByText(passage);
  fireEvent.click(screen.getByLabelText("Card type Cloze"));
  await screen.findByText("No suggestion available. Write your own card.");
  const phrase = screen.getByLabelText("Missing phrase");
  fireEvent.change(phrase, { target: { value: "particles" } });
  const add = screen.getByLabelText("Add to Review");
  expect(add.hasAttribute("disabled")).toBe(true);
  expect(requests).toHaveLength(2);
  fireEvent.change(phrase, { target: { value: "waves" } });
  expect(screen.getByText("Light travels in ____.").textContent).toBe(
    "Light travels in ____.",
  );
  fireEvent.click(add);
  await waitFor(() => expect(saved).toEqual([{ ...receipt, subject: note }]));
  expect(await requests[1]?.json()).toEqual({ source: note, mode: "cloze" });
  expect(await requests[2]?.json()).toEqual({
    source: note,
    version,
    operationId: expect.any(String),
    draft: { mode: "cloze", front: "Light travels in {{c1::waves}}." },
  });
});

test("changing the source removes the old fields and cannot send its version against another target [control:mobile-memorise-source]", async () => {
  const pending = Promise.withResolvers<Response>();
  const { requests, show, closed } = openSheet(
    highlight,
    () => Response.json(preview),
    () => pending.promise,
  );
  await screen.findByText(passage);
  fireEvent.change(screen.getByLabelText("Answer"), {
    target: { value: "A private draft" },
  });
  show(note);
  expect(screen.queryByText(passage)).toBeNull();
  expect(screen.queryByDisplayValue("A private draft")).toBeNull();
  fireEvent.click(screen.getByLabelText("Add to Review"));
  expect(requests).toHaveLength(2);
  expect(await requests[1]?.json()).toEqual({ source: note, mode: "qa" });
  await act(async () => {
    pending.resolve(Response.json({ ...preview, text: "New source" }));
  });
  await screen.findByText("New source");
  fireEvent.click(screen.getByLabelText("Cancel"));
  expect(closed).toEqual(["closed"]);
  expect(requests).toHaveLength(2);
});

test("switching Spaces clears private text and suppresses late saves [control:mobile-memorise-space]", async () => {
  const pending = Promise.withResolvers<Response>();
  const { requests, saved } = openSheet(
    highlight,
    () => Response.json(preview),
    () => pending.promise,
  );
  await screen.findByText(passage);
  const add = screen.getByLabelText("Add to Review");
  fireEvent.click(add);
  fireEvent.click(add);
  expect(requests).toHaveLength(2);
  expect(screen.getByLabelText("Cancel").hasAttribute("disabled")).toBe(true);
  act(() => {
    const next = "77777777-7777-4777-8777-777777777777";
    store.setActiveSpaceId(next);
    expect(
      markMobileSpaceVerified({
        userId,
        spaceId: next,
        syncEpoch: getMobileSyncEpoch(),
        store,
      }),
    ).toBe(true);
  });
  expect(screen.queryByText(passage)).toBeNull();
  expect(screen.queryByLabelText("Answer")).toBeNull();
  await act(async () => {
    pending.resolve(Response.json(receipt));
  });
  expect(saved).toEqual([]);
  expect(requests).toHaveLength(2);
});

test("a different session cannot use a verified user's selection", () => {
  setMockMobileAuthState({
    session: {
      user: { id: "another reader", app_metadata: {} },
      access_token: "another-token",
    },
  });
  const { requests } = openSheet(selection);
  screen.getByText(/source is unavailable/i);
  expect(screen.queryByLabelText("Add to Review")).toBeNull();
  expect(requests).toEqual([]);
});

test("a preview for a different selection or card type cannot enable confirmation", async () => {
  const { requests, saved } = openSheet(
    selection,
    () => Response.json({ ...preview, text: "A different passage." }),
    () =>
      Response.json({
        ...preview,
        suggestion: { mode: "cloze", front: "Light travels in {{c1::waves}}." },
      }),
    () => Response.json({ ...preview, version: "corrupt" }),
    () => new Response(null, { status: 403 }),
  );
  for (let step = 0; step < 3; step += 1) {
    const retry = await screen.findByLabelText("Retry preview");
    expect(screen.queryByLabelText("Add to Review")).toBeNull();
    fireEvent.click(retry);
  }
  await screen.findByText(/source is unavailable/i);
  expect(screen.queryByLabelText("Retry preview")).toBeNull();
  expect(requests.map((request) => new URL(request.url).pathname)).toEqual(
    Array.from({ length: 4 }, () => "/v1/recall/preview"),
  );
  expect(saved).toEqual([]);
});
