import { afterEach, expect, test } from "bun:test";
import {
  cleanup,
  readTrpcInput,
  render,
  screen,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";

const { AgentGrantsManager } =
  await import("../components/settings/agent-grants-manager");
const { OAuthGrantConsent } =
  await import("../components/settings/oauth-grant-consent");

const fetchBefore = globalThis.fetch;
const projectId = "11111111-1111-4111-8111-111111111111";
const secondProjectId = "44444444-4444-4444-8444-444444444444";
const tokenId = "22222222-2222-4222-8222-222222222222";
const grantId = "33333333-3333-4333-8333-333333333333";
const project = {
  id: projectId,
  spaceId: tokenId,
  syncSeq: 0,
  syncXid: 0,
  name: "Field notes",
  descriptionMarkdown: "",
  status: "active",
  learningPaused: false,
  documentCount: 0,
  highlightCount: 0,
  noteCount: 0,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const secondProject = {
  ...project,
  id: secondProjectId,
  name: "Deep reading",
};
const grant = {
  id: grantId,
  label: "Field notes agent",
  status: "active",
  projectIds: [projectId],
  operations: ["documents:read"],
  credential: { kind: "pat", apiTokenId: tokenId },
  expiresAt: "2027-02-01T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  revokedAt: null,
};

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

function mockDoors() {
  const requested: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    requested.push(url.pathname);
    switch (url.pathname) {
      case "/trpc/grants.list":
        return trpcOk({ grants: [grant] });
      case "/trpc/projects.list":
        return trpcOk({ projects: [project, secondProject] });
      case "/trpc/space.listTokens":
        return trpcOk({
          tokens: [
            {
              id: tokenId,
              name: "Research PAT",
              scopes: ["documents:read", "source:read"],
              expiresAt: null,
              revokedAt: null,
              lastUsedAt: null,
              createdAt: grant.createdAt,
            },
          ],
        });
      case "/trpc/grants.preview": {
        const previewInput = readTrpcInput(String(input), init);
        const operations =
          typeof previewInput === "object" &&
          previewInput !== null &&
          "operations" in previewInput &&
          Array.isArray(previewInput.operations)
            ? previewInput.operations
            : [];
        const sourceRead = operations.includes("source:read");
        return trpcOk({
          projectCount: 0,
          documentCount: 3,
          highlightCount: 0,
          noteCount: 0,
          recallCardCount: 0,
          snapshotsShared: sourceRead,
          documentChunksShared:
            sourceRead &&
            (operations.includes("documents:read") ||
              operations.includes("brain:read")),
        });
      }
      case "/trpc/grants.create":
        return trpcOk({ ...grant, id: tokenId, label: "New research grant" });
      case "/trpc/grants.events":
        return trpcOk({
          events: [
            {
              id: tokenId,
              kind: "call",
              door: "documents.list",
              outcome: "allowed",
              occurredAt: grant.createdAt,
            },
          ],
        });
      case "/trpc/grants.revoke":
        return trpcOk({
          ...grant,
          status: "revoked",
          revokedAt: grant.createdAt,
        });
      case "/trpc/grants.inspectOAuthClient":
        return trpcOk({ name: "Research client" });
      case "/trpc/grants.authorizeOAuthClient":
        return trpcOk({
          redirectUrl: "https://agent.example/callback?code=issued",
        });
      default:
        throw new Error(`Unexpected path ${url.pathname}`);
    }
  }) as typeof fetch;
  return requested;
}

test("creates a grant from the Share Preview, reads audit history, and revokes it through tRPC", async () => {
  const requested = mockDoors();
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await user.click(
    await screen.findByRole("button", { name: "Audit for Field notes agent" }),
  );
  await screen.findByText("documents.list · allowed");
  await user.click(
    screen.getByRole("button", { name: "Revoke Field notes agent" }),
  );
  await user.click(
    await screen.findByRole("button", { name: /^Revoke grant$/ }),
  );
  await screen.findByText("Revoked");
  await user.click(screen.getByRole("button", { name: "New grant" }));
  await user.type(
    await screen.findByRole("textbox", { name: "Grant label" }),
    "New research grant",
  );
  const fieldNotesToggle = screen.getByRole("button", { name: "Field notes" });
  const deepReadingToggle = screen.getByRole("button", {
    name: "Deep reading",
  });
  const sourceReadToggle = screen.getByRole("button", {
    name: "Read Snapshots and source text",
  });
  const docReadToggle = screen.getByRole("button", {
    name: "Read Document metadata",
  });
  await user.click(fieldNotesToggle);
  await user.click(deepReadingToggle);
  expect(
    await screen.findByText(
      "Snapshots private · Document source chunks private",
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      "Library search returns Document source text only when Read Snapshots and source text is on with Read Document metadata or Read Evergreen Notes.",
    ),
  ).toBeTruthy();
  await user.click(sourceReadToggle);
  expect(
    await screen.findByText("Snapshots shared · Document source chunks shared"),
  ).toBeTruthy();
  expect(fieldNotesToggle.getAttribute("aria-pressed")).toBe("true");
  expect(deepReadingToggle.getAttribute("aria-pressed")).toBe("true");
  expect(docReadToggle.getAttribute("aria-pressed")).toBe("true");
  expect(sourceReadToggle.getAttribute("aria-pressed")).toBe("true");
  await screen.findByText("3");
  await user.click(screen.getByRole("button", { name: "Create grant" }));
  await screen.findByText("New research grant");
  expect(requested.every((url) => url.startsWith("/trpc/"))).toBe(true);
});

test("shows the OAuth client and selected Project before issuing consent through tRPC", async () => {
  const requested = mockDoors();
  const user = userEvent.setup();
  const redirects: string[] = [];
  render(
    <OAuthGrantConsent
      request={{
        clientId: "alm_cli_research",
        redirectUri: "https://agent.example/callback",
        codeChallenge: "A".repeat(43),
        codeChallengeMethod: "S256",
        scopes: ["documents:read"],
      }}
      onRedirect={(url) => redirects.push(url)}
    />,
  );
  await screen.findByText("Research client");
  await user.click(await screen.findByRole("button", { name: "Field notes" }));
  await screen.findByText("3");
  await user.click(screen.getByRole("button", { name: "Allow access" }));
  await waitFor(() =>
    expect(redirects).toEqual(["https://agent.example/callback?code=issued"]),
  );
  expect(requested.every((url) => url.startsWith("/trpc/"))).toBe(true);
});
