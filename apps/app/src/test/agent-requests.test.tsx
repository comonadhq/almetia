import type { AgentRequest } from "@almetia/schemas";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import {
  act,
  cleanup,
  readTrpcInput,
  render,
  screen,
  trpcOk,
  userEvent,
  waitFor,
  within,
} from "./setup";

const { default: SettingsPage } = await import("../app/(portal)/settings/page");
const { AgentRequests } = await import("../components/settings/agent-requests");
const fetchBefore = globalThis.fetch;
const request = {
  id: "11111111-1111-4111-8111-111111111111",
  clientName: "Reading assistant",
  title: "The Sea Around Us",
  action: {
    kind: "delete_document",
    documentId: "22222222-2222-4222-8222-222222222222",
    includeHighlights: false,
  },
  highlightCount: 2,
  cardCount: 3,
  enrolmentCount: 1,
  status: "pending",
  createdAt: "2026-12-20T10:00:00.000Z",
  expiresAt: "2099-12-21T10:15:00.000Z",
} satisfies AgentRequest;
const withHighlights = {
  ...request,
  id: "33333333-3333-4333-8333-333333333333",
  clientName: "Study partner",
  action: { ...request.action, includeHighlights: true },
} satisfies AgentRequest;
const button = (name: string) =>
  screen.getByRole<HTMLButtonElement>("button", { name });

afterEach(() => {
  cleanup();
  setSystemTime();
  globalThis.fetch = fetchBefore;
});

function mockRequests(...replies: (Response | Promise<Response>)[]) {
  const calls: unknown[] = [];
  async function dispatch(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    if (
      init?.method !== "POST" &&
      !url.pathname.startsWith("/trpc/agentRequests.")
    ) {
      return new Response("Unavailable", { status: 503 });
    }
    calls.push([url.pathname, readTrpcInput(url.href, init)]);
    const reply = replies.shift();
    if (!reply) throw new Error(`Unexpected request ${url.pathname}`);
    return reply;
  }
  globalThis.fetch = Object.assign(dispatch, {
    preconnect: fetchBefore.preconnect,
  });
  return calls;
}

test("Settings separates pending Agent Requests from recent decisions and shows the exact proposal [criterion:REQUEST]", async () => {
  const calls = mockRequests(
    trpcOk({
      requests: [request, { ...withHighlights, status: "declined" }],
    }),
  );
  render(<SettingsPage />);
  expect(
    screen.getByRole("link", { name: "Agent Requests" }).getAttribute("href"),
  ).toBe("#agent-requests");
  const card = within(screen.getByRole("region", { name: "Agent Requests" }));
  expect(card.getByRole("status").textContent).toBe("Loading Agent Requests…");
  const pending = await card.findByRole("region", { name: "Pending requests" });
  expect(pending.textContent).toContain("Reading assistant");
  expect(pending.textContent).toContain("Delete Document");
  expect(pending.textContent).toContain("The Sea Around Us");
  const target = within(pending).getByRole("link", {
    name: "Open The Sea Around Us (opens in a new tab)",
  });
  expect(target.getAttribute("href")).toBe(
    `/documents/${request.action.documentId}`,
  );
  expect(target.getAttribute("target")).toBe("_blank");
  expect(pending.textContent).toContain(
    "Keep 2 Highlights with their attribution and notes.",
  );
  expect(pending.textContent).toContain(
    "Keep 1 enrolment and 3 cards. Schedules stay the same.",
  );
  expect(pending.textContent).toContain("Expires 2099-12-21 10:15:00 UTC");
  const recent = card.getByRole("region", { name: "Recent decisions" });
  expect(recent.textContent).toContain("Study partner");
  expect(recent.textContent).toContain("Declined");
  expect(recent.textContent).toContain("Delete Document and Highlights");
  expect(within(recent).queryByRole("button")).toBeNull();
  expect(within(recent).queryByRole("link")).toBeNull();
  expect(calls).toEqual([["/trpc/agentRequests.list", {}]]);
});

test("only explicit approval applies the reviewed request, with Cancel and Escape returning focus [control:agent-request-owner]", async () => {
  const user = userEvent.setup();
  const calls = mockRequests(
    trpcOk({ requests: [withHighlights, request] }),
    trpcOk({
      id: withHighlights.id,
      status: "approved",
      expiresAt: withHighlights.expiresAt,
    }),
  );
  render(<AgentRequests />);
  const review = await screen.findByRole("button", {
    name: "Review Delete Document and Highlights for The Sea Around Us from Study partner",
  });
  review.focus();
  await user.keyboard("{Enter}");
  const dialog = await screen.findByRole("alertdialog", {
    name: "Delete Document and Highlights?",
  });
  expect(dialog.textContent).toContain("Study partner");
  expect(dialog.textContent).toContain(request.title);
  expect(dialog.textContent).toContain(
    "Delete 2 Highlights with the Document.",
  );
  expect(dialog.textContent).toContain("End 1 enrolment and retire 3 cards.");
  expect(dialog.textContent).toContain("Expires 2099-12-21 10:15:00 UTC");
  await waitFor(() => expect(document.activeElement).toBe(button("Cancel")));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(review));
  await user.click(review);
  await user.click(button("Cancel"));
  await waitFor(() => expect(document.activeElement).toBe(review));
  expect(calls).toEqual([["/trpc/agentRequests.list", {}]]);
  await user.keyboard("{Enter}");
  await user.tab();
  expect(document.activeElement).toBe(button("Approve request"));
  await user.keyboard(" ");
  await screen.findByText("Approved");
  expect(calls).toEqual([
    ["/trpc/agentRequests.list", {}],
    [
      "/trpc/agentRequests.resolve",
      { id: withHighlights.id, decision: "approve" },
    ],
  ]);
  expect(
    screen.getByRole("region", { name: "Pending requests" }).textContent,
  ).toContain(request.clientName);
  expect(
    screen.getByRole("region", { name: "Recent decisions" }).textContent,
  ).toContain(withHighlights.clientName);
  const feedback = screen.getByRole("status");
  expect(feedback.textContent).toContain("Approved");
  expect(document.activeElement).toBe(feedback);
});

test("decline settles one proposal and blocks a second decision while saving", async () => {
  const user = userEvent.setup();
  const reply = Promise.withResolvers<Response>();
  const calls = mockRequests(
    trpcOk({ requests: [request, withHighlights] }),
    reply.promise,
  );
  render(<AgentRequests />);
  const decline = await screen.findByRole("button", {
    name: "Decline Delete Document for The Sea Around Us from Reading assistant",
  });
  await user.dblClick(decline);
  expect(screen.getByRole("status").textContent).toBe("Saving decision…");
  expect(
    button(
      "Review Delete Document and Highlights for The Sea Around Us from Study partner",
    ).disabled,
  ).toBe(true);
  await act(async () => {
    reply.resolve(
      trpcOk({
        id: request.id,
        status: "declined",
        expiresAt: request.expiresAt,
      }),
    );
  });
  await screen.findByText("Declined");
  expect(screen.getByRole("status").textContent).toContain(
    "No content changed.",
  );
  expect(
    screen.getByRole("region", { name: "Pending requests" }).textContent,
  ).toContain(withHighlights.clientName);
  expect(calls).toEqual([
    ["/trpc/agentRequests.list", {}],
    ["/trpc/agentRequests.resolve", { id: request.id, decision: "decline" }],
  ]);
});

test("expiry closes an open review and leaves both expired proposals read-only [control:agent-request-expiry]", async () => {
  const now = Date.parse(request.createdAt);
  setSystemTime(now);
  const calls = mockRequests(
    trpcOk({
      requests: [
        { ...request, expiresAt: new Date(now + 120).toISOString() },
        { ...withHighlights, expiresAt: request.createdAt },
      ],
    }),
  );
  const user = userEvent.setup();
  render(<AgentRequests />);
  await screen.findByText("Expired");
  await user.click(
    button(
      "Review Delete Document for The Sea Around Us from Reading assistant",
    ),
  );
  await screen.findByRole("alertdialog");
  setSystemTime(now + 120);
  await screen.findByText("No pending requests.");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getAllByText("Expired")).toHaveLength(2);
  expect(screen.getByRole("status").textContent).toContain("Expired");
  expect(document.activeElement).toBe(screen.getByRole("status"));
  expect(calls).toEqual([["/trpc/agentRequests.list", {}]]);
});

test.each([
  ["stale", "Impact changed", "Ask the app for a new request."],
  ["revoked", "Access revoked", "The app no longer has permission."],
  ["expired", "Expired", "The time to decide has passed."],
  ["declined", "Declined", "No content changed."],
] as const)(
  "an approval reports the server's %s decision without another write",
  async (status, label, detail) => {
    const user = userEvent.setup();
    const calls = mockRequests(
      trpcOk({ requests: [request] }),
      trpcOk({ id: request.id, status, expiresAt: request.expiresAt }),
    );
    render(<AgentRequests />);
    await user.click(await screen.findByRole("button", { name: /^Review / }));
    await user.click(button("Approve request"));
    await screen.findByText(label);
    expect(screen.getByRole("status").textContent).toContain(detail);
    expect(
      screen.getByRole("region", { name: "Pending requests" }).textContent,
    ).toContain("No pending requests.");
    expect(screen.queryByRole("button", { name: /^Review / })).toBeNull();
    expect(calls).toEqual([
      ["/trpc/agentRequests.list", {}],
      ["/trpc/agentRequests.resolve", { id: request.id, decision: "approve" }],
    ]);
  },
);

test("retry reads the outcome after a lost reply without sending the decision again [control:agent-request-retry]", async () => {
  const user = userEvent.setup();
  const calls = mockRequests(
    new Response("Offline", { status: 503 }),
    trpcOk({ requests: [request] }),
    new Response("Connection lost", { status: 502 }),
    trpcOk({ requests: [{ ...request, status: "approved" }] }),
  );
  render(<AgentRequests />);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Could not load Agent Requests.",
  );
  await user.click(button("Retry loading requests"));
  await user.click(await screen.findByRole("button", { name: /^Review / }));
  await user.click(button("Approve request"));
  const error = await screen.findByRole("alert");
  expect(error.textContent).toBe(
    "Could not confirm your decision. Reload requests to check the outcome.",
  );
  expect(document.activeElement).toBe(error);
  await user.tab();
  expect(document.activeElement).toBe(button("Retry loading requests"));
  await user.keyboard("{Enter}");
  await screen.findByText("Approved");
  expect(screen.queryByRole("button", { name: /^Review / })).toBeNull();
  expect(calls).toEqual([
    ["/trpc/agentRequests.list", {}],
    ["/trpc/agentRequests.list", {}],
    ["/trpc/agentRequests.resolve", { id: request.id, decision: "approve" }],
    ["/trpc/agentRequests.list", {}],
  ]);
});

test.each([
  [403, "You no longer have permission to decide this request."],
  [409, "The request changed. Reload requests before you decide."],
] as const)(
  "a %i response removes old controls until the owner reloads",
  async (status, message) => {
    const user = userEvent.setup();
    const calls = mockRequests(
      trpcOk({ requests: [request] }),
      new Response("Internal details", { status }),
      trpcOk({ requests: [] }),
    );
    render(<AgentRequests />);
    await user.click(await screen.findByRole("button", { name: /^Review / }));
    await user.click(button("Approve request"));
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(screen.queryByRole("button", { name: /^Decline / })).toBeNull();
    await user.click(button("Retry loading requests"));
    await screen.findByText("No pending requests.");
    expect(calls).toEqual([
      ["/trpc/agentRequests.list", {}],
      ["/trpc/agentRequests.resolve", { id: request.id, decision: "approve" }],
      ["/trpc/agentRequests.list", {}],
    ]);
  },
);

test("a reply for another request cannot confirm either target", async () => {
  const user = userEvent.setup();
  const calls = mockRequests(
    trpcOk({ requests: [request, withHighlights] }),
    trpcOk({
      id: withHighlights.id,
      status: "approved",
      expiresAt: withHighlights.expiresAt,
    }),
  );
  render(<AgentRequests />);
  await user.click(
    await screen.findByRole("button", {
      name: /Review .* from Reading assistant/,
    }),
  );
  await user.click(button("Approve request"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Could not confirm your decision",
  );
  expect(screen.queryByText("Approved")).toBeNull();
  expect(calls.at(-1)).toEqual([
    "/trpc/agentRequests.resolve",
    { id: request.id, decision: "approve" },
  ]);
});

const highlightId = "44444444-4444-4444-8444-444444444444";
const noteId = "55555555-5555-4555-8555-555555555555";
test.each([
  [
    "Delete Highlight",
    { kind: "delete_highlight", highlightId },
    `/highlights/${highlightId}`,
    "Delete this Highlight and its note.",
    "Clear its Project links and daily pin.",
  ],
  [
    "Delete Evergreen Note",
    { kind: "delete_note", noteId },
    `/notes/${noteId}`,
    "Keep the Highlights this Note cites.",
    "Clear its Project links and daily pin.",
  ],
  [
    "Remove Highlight from memory",
    { kind: "end_learning", subject: { kind: "highlight", highlightId } },
    `/highlights/${highlightId}`,
    "Keep the text in search",
    "New practice starts fresh.",
  ],
  [
    "Remove Evergreen Note from memory",
    { kind: "end_learning", subject: { kind: "note", noteId } },
    `/notes/${noteId}`,
    "Keep the text in search",
    "New practice starts fresh.",
  ],
] as const)(
  "%s explains what stays and what ends",
  async (label, action, href, effect, consequence) => {
    const user = userEvent.setup();
    const calls = mockRequests(
      trpcOk({ requests: [] }),
      trpcOk({
        requests: [
          {
            ...request,
            action,
            highlightCount: href.startsWith("/highlights/") ? 1 : 0,
            cardCount: 1,
          },
        ],
      }),
    );
    render(<AgentRequests />);
    await screen.findByText("No pending requests.");
    await user.click(button("Refresh requests"));
    expect((await screen.findByRole("link")).getAttribute("href")).toBe(href);
    await user.click(await screen.findByRole("button", { name: /^Review / }));
    const dialog = screen.getByRole("alertdialog", { name: `${label}?` });
    expect(dialog.textContent).toContain(effect);
    expect(dialog.textContent).toContain(consequence);
    expect(dialog.textContent).toContain("End 1 enrolment and retire 1 card.");
    expect(calls).toEqual([
      ["/trpc/agentRequests.list", {}],
      ["/trpc/agentRequests.list", {}],
    ]);
  },
);

test("a passage without practice has no schedule to retire [control:agent-request-impact]", async () => {
  mockRequests(
    trpcOk({
      requests: [
        {
          ...request,
          action: { kind: "delete_highlight", highlightId },
          title: "The tide returns.",
          highlightCount: 1,
          cardCount: 0,
          enrolmentCount: 0,
        },
      ],
    }),
  );
  render(<AgentRequests />);
  await userEvent
    .setup()
    .click(await screen.findByRole("button", { name: /^Review / }));
  const dialog = screen.getByRole("alertdialog");
  expect(dialog.textContent).toContain("No Recall Cards will change.");
  expect(dialog.textContent).not.toContain("End 0");
  expect(dialog.textContent).toContain("The tide returns.");
});
