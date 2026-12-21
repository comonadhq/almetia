import {
  AGENT_FULL_OPERATIONS,
  type ApiScope,
  ApiScopeSchema,
} from "@almetia/schemas";
import { z } from "zod";
import { DEFAULT_API_BASE_URL } from "../lib/api";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  readTrpcInput,
  render,
  screen,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";

const { AgentGrantsManager } =
  await import("../components/settings/agent-grants-manager");
const { TokensManager } = await import("../components/settings/tokens-manager");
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
const secondTokenId = "55555555-5555-4555-8555-555555555555";
const nextTokenId = "66666666-6666-4666-8666-666666666666";
const readOnly = [
  "brain:read",
  "documents:read",
  "highlights:read",
  "projects:read",
];
const futureDate = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const token = {
  id: secondTokenId,
  name: "Research PAT",
  scopes: AGENT_FULL_OPERATIONS,
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  createdAt: "2026-12-01T00:00:00.000Z",
};
const grant = {
  id: grantId,
  label: "Field notes agent",
  status: "active",
  credentialStatus: "active",
  scopeKind: "selected_projects",
  projectIds: [projectId],
  projectNames: [project.name],
  operations: ["documents:read"],
  credential: { kind: "pat", apiTokenId: tokenId },
  expiresAt: futureDate(60) + "T14:30:00.000Z",
  credentialExpiresAt: futureDate(10) + "T18:45:00.000Z",
  lastUsedAt: "2026-12-05T17:28:11.000Z",
  createdAt: token.createdAt,
  revokedAt: null,
};
const request = {
  clientId: "alm_cli_research",
  redirectUri: "https://agent.example:444/callback?session=1",
  codeChallenge: "A".repeat(43),
  codeChallengeMethod: "S256",
  state: "return here",
} as const;
const previewFields = z.object({
  operations: z.array(ApiScopeSchema),
  expiresAt: z.string().optional(),
  projectIds: z.array(z.string()).optional(),
});

afterEach(() => {
  cleanup();
  globalThis.fetch = fetchBefore;
});

function mockDoors(
  options: {
    readonly empty?: boolean;
    readonly allowRefresh?: boolean;
    readonly noUnusedTokens?: boolean;
    readonly projects?: readonly (typeof project)[];
    readonly grant?: Omit<
      typeof grant,
      "credential" | "credentialStatus" | "credentialExpiresAt"
    > & {
      credential:
        typeof grant.credential | { kind: "oauth_client"; clientId: string };
      credentialStatus: string | null;
      renewableUntil?: string | null;
      credentialExpiresAt: string | null;
    };
    readonly preview?: (
      index: number,
      result: Response,
    ) => Promise<Response> | Response;
    readonly update?: (input: unknown) => Response;
  } = {},
) {
  const requested: string[] = [];
  const previews: unknown[] = [];
  const writes: unknown[] = [];
  const pages: unknown[] = [];
  async function dispatch(input: string | URL | Request, init?: RequestInit) {
    const url = new URL(String(input));
    const data = readTrpcInput(String(input), init);
    requested.push(url.pathname);
    if (init?.method === "POST") writes.push(data);
    switch (url.pathname) {
      case "/trpc/grants.list":
        return trpcOk({ grants: [options.grant ?? grant] });
      case "/trpc/space.me":
        return trpcOk({
          id: project.spaceId,
          ownerId: tokenId,
          name: "Maya’s library",
          plan: "trial",
          inboxSlug: "not-public",
          createdAt: grant.createdAt,
        });
      case "/trpc/projects.list": {
        pages.push(data);
        if (options.projects)
          return trpcOk({ projects: options.projects, nextOffset: null });
        if (options.empty) return trpcOk({ projects: [], nextOffset: null });
        const { offset } = z.object({ offset: z.number() }).parse(data);
        return trpcOk(
          offset === 100
            ? { projects: [secondProject], nextOffset: null }
            : { projects: [project], nextOffset: 100 },
        );
      }
      case "/trpc/space.listTokens":
        if (options.noUnusedTokens)
          return trpcOk({ tokens: [{ ...token, id: tokenId }] });
        return trpcOk({
          tokens: [
            { ...token, id: tokenId, name: "In use" },
            {
              ...token,
              id: projectId,
              name: "Revoked token",
              revokedAt: grant.createdAt,
            },
            {
              ...token,
              id: secondProjectId,
              name: "Expired token",
              expiresAt: grant.createdAt,
            },
            token,
            {
              ...token,
              id: nextTokenId,
              name: "Reading PAT",
              scopes: ["documents:read"],
              expiresAt: grant.credentialExpiresAt,
            },
          ],
        });
      case "/trpc/space.createToken":
        return trpcOk({
          token: { ...token, id: crypto.randomUUID() },
          rawToken: "test-value",
        });
      case "/trpc/grants.preview": {
        previews.push(data);
        const { operations, projectIds, expiresAt } = previewFields.parse(data);
        const sourceRead = operations.includes("source:read");
        const result = trpcOk({
          projectCount: projectIds?.length ?? 0,
          documentCount: 3,
          highlightCount: 5,
          noteCount: 7,
          recallCardCount: 0,
          snapshotsShared: sourceRead && operations.includes("documents:read"),
          documentChunksShared:
            sourceRead &&
            (operations.includes("documents:read") ||
              operations.includes("brain:read")),
          operations,
          preset:
            operations.length === AGENT_FULL_OPERATIONS.length
              ? "full"
              : operations.length === readOnly.length &&
                  readOnly.every((op) =>
                    operations.some((value) => value === op),
                  )
                ? "read_only"
                : "custom",
          previewKey: "preview-" + previews.length,
          expiresAt,
        });
        return options.preview?.(previews.length, result) ?? result;
      }
      case "/trpc/grants.create":
        return trpcOk({
          ...grant,
          id: secondTokenId,
          label: "New research grant",
          credential: { kind: "pat", apiTokenId: secondTokenId },
        });
      case "/trpc/grants.update":
        return options.update?.(data) ?? trpcOk(grant);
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
            {
              id: secondProjectId,
              kind: "write",
              operation: "update",
              tableName: "removal_requests",
              rowId: secondProjectId,
              occurredAt: grant.createdAt,
            },
            {
              id: secondTokenId,
              kind: "write",
              operation: "update",
              tableName: "highlights",
              targetTitle: "A short history of clocks",
              rowId: secondProjectId,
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
        return trpcOk({
          name: "Research client",
          allowRefresh: options.allowRefresh ?? true,
        });
      case "/trpc/grants.authorizeOAuthClient":
        return trpcOk({
          redirectUrl: "https://agent.example:444/callback?code=issued",
        });
      default:
        throw new Error(`Unexpected path ${url.pathname}`);
    }
  }
  globalThis.fetch = Object.assign(dispatch, {
    preconnect: fetchBefore.preconnect,
  });
  return { requested, previews, writes, pages };
}

const button = (name: string) =>
  screen.getByRole<HTMLButtonElement>("button", { name });
const radio = (name: string) => screen.getByRole("radio", { name });

test("a token starts with read access and offers full agent actions separately from owner permissions [control:agent-token-presets]", async () => {
  const user = userEvent.setup();
  const { writes } = mockDoors();
  render(<TokensManager />);
  await user.type(screen.getByLabelText("Token label"), "Library reader");
  await user.click(button("Create token"));
  await waitFor(() =>
    expect(writes).toEqual([
      {
        name: "Library reader",
        scopes: readOnly,
        expiresInDays: 90,
      },
    ]),
  );
  expect(
    (
      await screen.findByRole("link", {
        name: "Choose library or Project access",
      })
    ).getAttribute("href"),
  ).toBe("#agent-grants");
  await user.type(screen.getByLabelText("Token label"), "Library editor");
  await user.click(button("Full agent access"));
  expect(button("space:write").getAttribute("aria-pressed")).toBe("false");
  expect(button("documents:archive").getAttribute("aria-pressed")).toBe("true");
  await user.click(button("Create token"));
  await waitFor(() =>
    expect(writes[1]).toEqual({
      name: "Library editor",
      scopes: AGENT_FULL_OPERATIONS,
      expiresInDays: 90,
    }),
  );
  await user.click(button("All API permissions"));
  expect(button("space:write").getAttribute("aria-pressed")).toBe("true");
});
const expiryInput = () =>
  screen.getByLabelText<HTMLInputElement>("Expires on (UTC)");
const snapshotPrivate = "Snapshots private · Document source chunks private";
const snapshotShared = "Snapshots shared · Document source chunks shared";
const approve = "Allow Research client";

test("[control:project-picker] creates a grant from the Share Preview, reads audit history, and revokes it through tRPC", async () => {
  const { requested, writes, pages, previews } = mockDoors();
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await user.click(
    await screen.findByRole("button", { name: "Audit for Field notes agent" }),
  );
  await screen.findByText("documents.list · allowed");
  await screen.findByText("Updated Highlight · A short history of clocks");
  expect(screen.getByText("Reviewed Agent Request")).toBeDefined();
  expect(document.body.textContent).not.toContain(secondProjectId);
  await user.click(button("Revoke Field notes agent"));
  await screen.findByText(/keep a copy/);
  await user.click(button("Cancel"));
  expect(writes).toEqual([]);
  await user.click(button("Revoke Field notes agent"));
  await user.click(
    await screen.findByRole("button", { name: /^Revoke grant$/ }),
  );
  await screen.findByText("Revoked");
  expect(writes).toEqual([{ id: grantId }]);
  await user.click(button("New grant"));
  await user.type(
    await screen.findByRole("textbox", { name: "Grant label" }),
    "New research grant",
  );
  await user.click(radio("Selected Projects"));
  expect(button("Create grant").disabled).toBe(true);
  const fieldNotesToggle = await screen.findByRole("button", {
    name: "Field notes",
  });
  await user.click(fieldNotesToggle);
  const deepReadingToggle = await screen.findByRole("button", {
    name: "Deep reading",
  });
  await user.click(deepReadingToggle);
  expect(pages).toEqual([
    { limit: 100, offset: 0 },
    { limit: 100, offset: 100 },
  ]);
  await user.click(radio("Custom"));
  const sourceReadToggle = button(
    "Read source text, Snapshots and linked media with the matching read permission.",
  );
  const docReadToggle = button("Find and cite Documents by title and author.");
  await screen.findByText(snapshotPrivate);
  await screen.findByText(
    "To see source text in search, the app also needs access to Documents or Evergreen Notes.",
  );
  await user.click(sourceReadToggle);
  await screen.findByText(snapshotShared);
  expect(fieldNotesToggle.getAttribute("aria-pressed")).toBe("true");
  expect(deepReadingToggle.getAttribute("aria-pressed")).toBe("true");
  expect(docReadToggle.getAttribute("aria-pressed")).toBe("true");
  expect(sourceReadToggle.getAttribute("aria-pressed")).toBe("true");
  await screen.findByText("3");
  const choice = {
    credential: { kind: "pat", apiTokenId: secondTokenId },
    scopeKind: "selected_projects",
    projectIds: [projectId, secondProjectId],
    operations: [...readOnly, "source:read"],
    expiresAt: expiryInput().value + "T00:00:00.000Z",
  };
  expect(previews.at(-1)).toEqual(choice);
  await user.click(button("Create grant"));
  await screen.findByText("New research grant");
  expect(writes.at(-1)).toEqual({
    ...choice,
    label: "New research grant",
    previewKey: "preview-" + previews.length,
  });
  expect(requested.every((url) => url.startsWith("/trpc/"))).toBe(true);
});

test("shows the OAuth client and selected Project before issuing consent through tRPC", async () => {
  const { requested, writes, previews } = mockDoors();
  const user = userEvent.setup();
  const redirects: string[] = [];
  const limited = {
    ...request,
    scopes: ["documents:read"] satisfies ApiScope[],
  };
  render(
    <OAuthGrantConsent
      request={limited}
      onRedirect={(url) => redirects.push(url)}
    />,
  );
  await screen.findByText("Research client");
  await screen.findByText("agent.example:444");
  await screen.findByText("Maya’s library");
  await user.click(radio("Selected Projects"));
  expect(button(approve).disabled).toBe(true);
  const search = await screen.findByRole("searchbox", {
    name: "Search Projects",
  });
  await user.type(search, "deep");
  expect(screen.queryByRole("button", { name: project.name })).toBeNull();
  await user.click(
    await screen.findByRole("button", { name: secondProject.name }),
  );
  await screen.findByText("3");
  await screen.findByText(/1 of 50 selected/);
  expect(screen.queryByRole("radio", { name: "Full access" })).toBeNull();
  expect(
    screen.getByRole("region", { name: "Share Preview" }).textContent,
  ).toContain("Custom");
  const choice = {
    scopeKind: "selected_projects",
    projectIds: [secondProjectId],
    operations: limited.scopes,
    expiresAt: expiryInput().value + "T00:00:00.000Z",
  };
  expect(previews.at(-1)).toEqual({
    ...choice,
    scopes: limited.scopes,
    credential: { kind: "oauth_client", clientId: request.clientId },
  });
  await user.click(button(approve));
  await waitFor(() =>
    expect(redirects).toEqual([
      "https://agent.example:444/callback?code=issued",
    ]),
  );
  expect(writes).toEqual([
    {
      ...limited,
      ...choice,
      label: "Research client",
      previewKey: "preview-" + previews.length,
    },
  ]);
  expect(requested.every((url) => url.startsWith("/trpc/"))).toBe(true);
});

test("[control:read-only-consent] keyboard consent at zero Projects grants only search and citations when OAuth omits scopes [criterion:GRANT-SCOPE]", async () => {
  const { previews, writes } = mockDoors({ empty: true });
  const user = userEvent.setup();
  const redirects: string[] = [];
  render(
    <OAuthGrantConsent
      request={request}
      onRedirect={(url) => redirects.push(url)}
    />,
  );
  await screen.findByText(snapshotPrivate);
  expect(
    screen
      .getByRole("radiogroup", { name: "What can this app see?" })
      .contains(radio("Entire library")),
  ).toBe(true);
  expect(
    screen
      .getByRole("radiogroup", { name: "What can this app do?" })
      .contains(radio("Read only")),
  ).toBe(true);
  expect(radio("Entire library").getAttribute("aria-checked")).toBe("true");
  expect(radio("Read only").getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("radio", { name: "Full access" })).toBeNull();
  await screen.findByText(/unfiled material and future saves/);
  await user.tab();
  expect(document.activeElement).toBe(radio("Entire library"));
  await user.keyboard("{ArrowRight}");
  await screen.findByText(/no Projects/i);
  expect(button(approve).disabled).toBe(true);
  await user.keyboard("{ArrowLeft}");
  await screen.findByText(snapshotPrivate);
  await user.tab();
  expect(document.activeElement).toBe(radio("Read only"));
  await user.keyboard("{ArrowRight}");
  expect(radio("Custom").getAttribute("aria-checked")).toBe("true");
  expect(screen.queryByRole("button", { name: /Read source text/ })).toBeNull();
  await user.keyboard("{ArrowLeft}");
  await screen.findByText(snapshotPrivate);
  const grantChoice = {
    scopeKind: "entire_library",
    operations: readOnly,
    expiresAt: expiryInput().value + "T00:00:00.000Z",
  };
  expect(previews.at(-1)).toEqual({
    ...grantChoice,
    credential: { kind: "oauth_client", clientId: request.clientId },
  });
  expect(writes).toEqual([]);
  for (let i = 0; i < 6 && document.activeElement !== button(approve); i += 1)
    await user.tab();
  expect(document.activeElement).toBe(button(approve));
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(redirects).toEqual([
      "https://agent.example:444/callback?code=issued",
    ]),
  );
  expect(writes).toEqual([
    {
      ...request,
      ...grantChoice,
      label: "Research client",
      previewKey: "preview-" + previews.length,
    },
  ]);
});

test("[control:explicit-consent] only an explicit Full access choice adds supported writes and Cancel returns state without a grant [criterion:GRANT-OWNER]", async () => {
  const { previews, writes } = mockDoors({ empty: true });
  const user = userEvent.setup();
  const redirects: string[] = [];
  render(
    <OAuthGrantConsent
      request={{ ...request, scopes: [...AGENT_FULL_OPERATIONS] }}
      onRedirect={(url) => redirects.push(url)}
    />,
  );
  await screen.findByText(snapshotPrivate);
  expect(previews[0]).toMatchObject({ operations: readOnly });
  await user.click(radio("Full access"));
  await screen.findByText(snapshotShared);
  expect(previews.at(-1)).toMatchObject({
    scopeKind: "entire_library",
    operations: AGENT_FULL_OPERATIONS,
  });
  await screen.findByText(/links go to Inbox/i);
  await user.click(radio("Custom"));
  const grade = button("Record grades for answers the app observes.");
  await user.click(grade);
  await waitFor(() =>
    expect(previews.at(-1)).toMatchObject({
      operations: AGENT_FULL_OPERATIONS.filter((op) => op !== "recall:write"),
    }),
  );
  await user.click(button("Cancel"));
  expect(redirects).toEqual([
    request.redirectUri + "&error=access_denied&state=return+here",
  ]);
  expect(writes).toEqual([]);
});

test("[control:outdated-preview] a late preview cannot approve a different expiry or restore its access after failure [criterion:GRANT-CHANGE]", async () => {
  const slow = Promise.withResolvers<Response>();
  const { previews, writes } = mockDoors({
    preview: (index, result) => {
      if (index === 2) return slow.promise;
      if (index === 3) return new Response("unavailable", { status: 503 });
      return result;
    },
  });
  const user = userEvent.setup();
  render(
    <OAuthGrantConsent
      request={{ ...request, scopes: [...AGENT_FULL_OPERATIONS] }}
      onRedirect={() => {}}
    />,
  );
  await screen.findByText(snapshotPrivate);
  await user.click(radio("Full access"));
  await waitFor(() => expect(previews).toHaveLength(2));
  expect(button(approve).disabled).toBe(true);
  expect(screen.queryByText(snapshotPrivate)).toBeNull();
  const expiry = futureDate(16);
  fireEvent.input(expiryInput(), { target: { value: expiry } });
  await screen.findByText(/Preview unavailable/);
  slow.resolve(
    trpcOk({
      previewKey: "stale",
      operations: [...AGENT_FULL_OPERATIONS],
      preset: "full",
      expiresAt: futureDate(50) + "T00:00:00.000Z",
      documentCount: 999,
      highlightCount: 0,
      noteCount: 0,
      projectCount: 0,
      recallCardCount: 0,
      snapshotsShared: true,
      documentChunksShared: true,
    }),
  );
  await user.click(button(approve));
  expect(writes).toEqual([]);
  expect(screen.queryByText("999")).toBeNull();
  expect(radio("Full access").getAttribute("aria-checked")).toBe("true");
  await user.click(button("Retry preview"));
  await screen.findByText(snapshotShared);
  await user.click(button(approve));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({
    expiresAt: expiry + "T00:00:00.000Z",
    previewKey: "preview-4",
  });
});

test("Settings copies one MCP address and previews only the chosen unused token", async () => {
  const { previews, writes } = mockDoors({ empty: true });
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await user.click(await screen.findByRole("button", { name: "Copy address" }));
  expect(await navigator.clipboard.readText()).toBe(
    DEFAULT_API_BASE_URL.replace(/\/$/, "") + "/mcp",
  );
  await user.click(button("New grant"));
  const label = await screen.findByRole("textbox", { name: "Grant label" });
  await user.type(label, "New research grant");
  await screen.findByText(snapshotPrivate);
  expect(previews[0]).toMatchObject({
    credential: { kind: "pat", apiTokenId: secondTokenId },
  });
  const select = screen.getByRole("combobox", {
    name: "Personal access token",
  });
  expect(select.textContent).toContain("Research PAT");
  await user.click(select);
  expect(
    screen.getAllByRole("option").map((option) => option.textContent),
  ).toEqual(["Research PAT", "Reading PAT"]);
  await user.click(screen.getByRole("option", { name: "Reading PAT" }));
  await waitFor(() =>
    expect(previews.at(-1)).toMatchObject({
      credential: { kind: "pat", apiTokenId: nextTokenId },
      operations: ["documents:read"],
    }),
  );
  await screen.findByText(snapshotPrivate);
  expect(
    screen.getByRole("region", { name: "Share Preview" }).textContent,
  ).toContain(futureDate(10));
  await user.click(button("Create grant"));
  await screen.findByText("New research grant");
  expect(writes).toEqual([
    {
      credential: { kind: "pat", apiTokenId: nextTokenId },
      operations: ["documents:read"],
      scopeKind: "entire_library",
      label: "New research grant",
      expiresAt: previewFields.parse(previews.at(-1)).expiresAt,
      previewKey: "preview-" + previews.length,
    },
  ]);
});

test("Settings shows expiry and use, keeps renewal separate, and submits a matching rights preview", async () => {
  const { previews, writes } = mockDoors({
    update: (input) =>
      trpcOk({ ...grant, ...z.object({ expiresAt: z.string() }).parse(input) }),
  });
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await screen.findByText("Field notes agent");
  expect(document.body.textContent).toContain(project.name);
  expect(document.body.textContent).toContain(futureDate(60) + " 14:30");
  expect(document.body.textContent).toContain(futureDate(10) + " 18:45");
  expect(document.body.textContent).toContain("2026-12-05 17:28");
  expect(document.body.textContent).not.toContain(projectId);
  await user.click(button("Inspect Field notes agent"));
  await screen.findByText("Find and cite Documents by title and author.");
  await user.click(button("Edit Field notes agent"));
  const renewed = futureDate(75) + "T00:00:00.000Z";
  fireEvent.input(expiryInput(), { target: { value: renewed.slice(0, 10) } });
  await user.click(button("Save changes"));
  await waitFor(() =>
    expect(writes).toEqual([
      { id: grantId, label: grant.label, expiresAt: renewed },
    ]),
  );
  await user.click(button("Edit access for Field notes agent"));
  await screen.findByText(snapshotPrivate);
  expect(radio("Selected Projects").getAttribute("aria-checked")).toBe("true");
  expect(button(project.name).getAttribute("aria-pressed")).toBe("true");
  await user.click(button(project.name));
  expect(button("Save access").disabled).toBe(true);
  await user.click(radio("Entire library"));
  await screen.findByText(snapshotPrivate);
  const choice = {
    scopeKind: "entire_library",
    operations: grant.operations,
    expiresAt: renewed,
  };
  expect(previews.at(-1)).toEqual({
    ...choice,
    replaceId: grantId,
    credential: grant.credential,
  });
  await user.click(button("Save access"));
  await waitFor(() =>
    expect(writes[1]).toEqual({
      ...choice,
      id: grantId,
      label: grant.label,
      previewKey: "preview-" + previews.length,
    }),
  );
});

test("changing tokens preserves a restricted Project choice and expiry while dropping previous write rights", async () => {
  const { previews } = mockDoors();
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await screen.findByText(grant.label);
  await user.click(button("New grant"));
  await screen.findByText(snapshotPrivate);
  await user.click(radio("Full access"));
  await user.click(radio("Selected Projects"));
  await user.click(await screen.findByRole("button", { name: project.name }));
  const date = futureDate(8);
  fireEvent.input(expiryInput(), { target: { value: date } });
  await screen.findByText(snapshotShared);
  await user.click(
    screen.getByRole("combobox", { name: "Personal access token" }),
  );
  await user.click(screen.getByRole("option", { name: "Reading PAT" }));
  await screen.findByText(snapshotPrivate);
  expect(previews.at(-1)).toEqual({
    credential: { kind: "pat", apiTokenId: nextTokenId },
    operations: ["documents:read"],
    scopeKind: "selected_projects",
    projectIds: [project.id],
    expiresAt: date + "T00:00:00.000Z",
  });
});

test("Project search keeps hidden selections and caps consent at 50 distinct Projects [criterion:GRANT-SELECT]", async () => {
  const projects = Array.from({ length: 51 }, (_, index) => ({
    ...project,
    id: `99999999-9999-4999-8999-${String(index).padStart(12, "0")}`,
    name: "Topic " + index,
  }));
  const initial = projects.slice(0, 50);
  const { previews } = mockDoors({
    projects,
    grant: {
      ...grant,
      projectIds: initial.map((entry) => entry.id),
      projectNames: initial.map((entry) => entry.name),
    },
  });
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await user.click(
    await screen.findByRole("button", {
      name: "Edit access for Field notes agent",
    }),
  );
  await screen.findByText(/50 of 50 selected/);
  expect(button("Topic 50").getAttribute("aria-disabled")).toBe("true");
  await user.click(button("Topic 0"));
  const search = screen.getByRole("searchbox", { name: "Search Projects" });
  await user.type(search, "Topic 50");
  await user.tab();
  expect(document.activeElement).toBe(button("Topic 50"));
  await user.keyboard(" ");
  await screen.findByText(/50 of 50 selected/);
  expect(previews.at(-1)).toMatchObject({
    scopeKind: "selected_projects",
    projectIds: projects.slice(1).map((entry) => entry.id),
  });
});

test("Project media access never switches to library media without a matching read [control:project-media-preview]", async () => {
  const { previews } = mockDoors();
  const user = userEvent.setup();
  render(
    <OAuthGrantConsent
      request={{ ...request, scopes: ["projects:read", "source:read"] }}
    />,
  );
  await screen.findByText(snapshotPrivate);
  await user.click(radio("Selected Projects"));
  await user.click(await screen.findByRole("button", { name: "Field notes" }));
  await screen.findByText(snapshotPrivate);
  await user.click(screen.getByRole("button", { name: /Read .*linked media/ }));
  await screen.findByText(
    "The app can open media linked to Documents in the selected Projects.",
  );
  expect(screen.getByText(snapshotPrivate)).toBeTruthy();
  expect(previews.at(-1)).toMatchObject({
    scopeKind: "selected_projects",
    projectIds: [projectId],
    operations: ["projects:read", "source:read"],
  });
  await user.click(radio("Entire library"));
  await screen.findByText(snapshotPrivate);
  expect(screen.queryByText(/The app can open media/)).toBeNull();
  expect(previews.at(-1)).toMatchObject({
    scopeKind: "entire_library",
    operations: ["projects:read"],
  });
});

test("Custom keeps source access dependent on matching reads and removes implied writes with their reads [criterion:GRANT-MASK]", async () => {
  const { previews } = mockDoors();
  const user = userEvent.setup();
  render(
    <OAuthGrantConsent
      request={{
        ...request,
        scopes: ["documents:archive", "brain:read", "source:read"],
      }}
    />,
  );
  await screen.findByText(snapshotPrivate);
  const source = button(
    "Read source text, Snapshots and linked media with the matching read permission.",
  );
  const archive = button("Move Documents to Archive.");
  await user.click(source);
  await screen.findByText(snapshotShared);
  await user.click(archive);
  await user.click(button("Find and cite Documents by title and author."));
  await screen.findByText("Snapshots private · Document source chunks shared");
  expect(archive.getAttribute("aria-pressed")).toBe("false");
  expect(previews.at(-1)).toMatchObject({
    operations: ["brain:read", "source:read"],
  });
  await user.click(
    button("Find and cite Evergreen Notes and related Highlights."),
  );
  expect(source.disabled).toBe(true);
  expect(source.getAttribute("aria-pressed")).toBe("false");
  expect(button(approve).disabled).toBe(true);
  await user.click(archive);
  await screen.findByText(snapshotPrivate);
  expect(previews.at(-1)).toMatchObject({
    operations: ["documents:archive", "documents:read"],
  });
});

test("PAT replacement explains rotation and shows the new token only until dismissal [control:token-rotation]", async () => {
  const rawToken = "test-replacement-value";
  mockDoors({
    update: () => trpcOk({ ...grant, id: secondProjectId, rawToken }),
  });
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await user.click(
    await screen.findByRole("button", {
      name: "Edit access for Field notes agent",
    }),
  );
  await screen.findByText(snapshotPrivate);
  expect(
    screen.getByText(/Saving replaces your personal access token/),
  ).toBeTruthy();
  await user.click(button("Save access"));
  await screen.findByText(rawToken);
  await user.click(button("Copy new token"));
  expect(await navigator.clipboard.readText()).toBe(rawToken);
  await user.click(button("Hide new token"));
  await user.click(button("Audit for Field notes agent"));
  await screen.findByText(/documents.list/);
  expect(document.body.textContent).not.toContain(rawToken);
});

test.each(["pat", "oauth_client"] as const)(
  "Settings updates %s access when the token and then permission expire [control:live-status]",
  async (kind) => {
    const now = Date.now();
    setSystemTime(now);
    try {
      mockDoors({
        grant: {
          ...grant,
          credential:
            kind === "pat"
              ? grant.credential
              : { kind, clientId: request.clientId },
          credentialExpiresAt: new Date(now + 30).toISOString(),
          expiresAt: new Date(now + 60).toISOString(),
        },
      });
      render(<AgentGrantsManager />);
      await screen.findByText("Active");
      setSystemTime(now + 30);
      await screen.findByText(kind === "pat" ? "Token expired" : "Reconnect");
      expect(screen.queryByText("Active")).toBeNull();
      expect(screen.getByText(/No access/)).toBeTruthy();
      if (kind === "oauth_client") {
        expect(screen.getByText(/The token expired\. Reconnect/)).toBeTruthy();
      }
      setSystemTime(now + 60);
      await screen.findByText("Expired");
      expect(screen.queryByText("Reconnect")).toBeNull();
    } finally {
      setSystemTime();
    }
  },
);

test("Settings distinguishes a revoked token from expired access [control:renewal-reason]", async () => {
  mockDoors({
    grant: {
      ...grant,
      credential: { kind: "oauth_client", clientId: request.clientId },
      credentialStatus: "revoked",
      credentialExpiresAt: futureDate(-1) + "T14:30:00.000Z",
    },
  });
  render(<AgentGrantsManager />);
  await screen.findByText("Reconnect");
  expect(screen.getByText(/The token was revoked\. Reconnect/)).toBeTruthy();
  expect(screen.getByText(/No access/)).toBeTruthy();
});

test("OAuth changes explain reconnection and never label a missing token active [control:oauth-reconnect]", async () => {
  const oauth = {
    ...grant,
    credential: { kind: "oauth_client" as const, clientId: request.clientId },
  };
  mockDoors({
    grant: oauth,
    update: () =>
      trpcOk({
        ...oauth,
        id: secondProjectId,
        credentialStatus: null,
        credentialExpiresAt: null,
      }),
  });
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await user.click(
    await screen.findByRole("button", {
      name: "Edit access for Field notes agent",
    }),
  );
  await screen.findByText(snapshotPrivate);
  expect(screen.getByText(/Saving disconnects this app/)).toBeTruthy();
  await user.click(button("Save access"));
  await screen.findByText("Reconnect");
  expect(screen.queryByText("Active")).toBeNull();
  expect(screen.getByText(/^Reconnect from the app/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Copy new token" })).toBeNull();
});

test("[control:retry-replacement] failed replacement keeps the original grant visible and the draft ready for a fresh preview", async () => {
  let first = true;
  const { previews, writes } = mockDoors({
    update: () => {
      if (first) {
        first = false;
        return new Response("Conflict", { status: 409 });
      }
      return trpcOk({
        ...grant,
        label: "Updated grant",
        scopeKind: "entire_library",
        projectIds: [],
        projectNames: [],
      });
    },
  });
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await user.click(
    await screen.findByRole("button", {
      name: "Edit access for Field notes agent",
    }),
  );
  await screen.findByText(snapshotPrivate);
  await user.click(radio("Entire library"));
  await screen.findByText(snapshotPrivate);
  await user.click(button("Save access"));
  await screen.findByRole("alert");
  await screen.findByText(snapshotPrivate);
  expect(document.body.textContent).toContain(
    "Selected Projects · Field notes",
  );
  expect(radio("Entire library").getAttribute("aria-checked")).toBe("true");
  await user.click(button("Save access"));
  await screen.findByText("Updated grant");
  expect(previews).toHaveLength(3);
  expect(writes).toEqual(
    ["preview-2", "preview-3"].map((previewKey) => ({
      id: grant.id,
      scopeKind: "entire_library",
      label: grant.label,
      operations: grant.operations,
      expiresAt: grant.expiresAt,
      previewKey,
    })),
  );
});

test("[control:empty-selection] an empty selected grant shows no access and never becomes a library grant during editing", async () => {
  const { previews, writes } = mockDoors({
    grant: { ...grant, projectNames: [], projectIds: [] },
    empty: true,
  });
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await screen.findByText("No Projects shared · No access");
  await user.click(button("Edit access for Field notes agent"));
  await screen.findByText(/You have no Projects/i);
  expect(radio("Selected Projects").getAttribute("aria-checked")).toBe("true");
  expect(button("Save access").disabled).toBe(true);
  expect(previews).toEqual([]);
  expect(writes).toEqual([]);
});

test("a preview with more access than requested cannot enable approval", async () => {
  const { writes } = mockDoors({
    preview: (index, result) =>
      index === 1
        ? trpcOk({
            projectCount: 0,
            documentCount: 1,
            highlightCount: 0,
            noteCount: 0,
            recallCardCount: 0,
            operations: [...AGENT_FULL_OPERATIONS],
            preset: "full",
            snapshotsShared: true,
            documentChunksShared: true,
            previewKey: "wrong",
            expiresAt: futureDate(45) + "T00:00:00.000Z",
          })
        : result,
  });
  const user = userEvent.setup();
  render(<OAuthGrantConsent request={request} onRedirect={() => {}} />);
  await screen.findByText(/Preview unavailable/);
  expect(button(approve).disabled).toBe(true);
  expect(screen.queryByText(snapshotShared)).toBeNull();
  await user.click(button("Retry preview"));
  await screen.findByText(snapshotPrivate);
  await user.click(button(approve));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({
    previewKey: "preview-2",
    operations: readOnly,
  });
});

for (const scope of [
  ["projects:read", "brain:write"],
  "  ",
  "space:write",
  "unsupported",
]) {
  test(
    "rejects ambiguous or unsupported OAuth scopes before preview " +
      JSON.stringify(scope),
    async () => {
      const { default: OAuthAuthorizePage } =
        await import("../app/(portal)/oauth/authorize/page");
      const { requested } = mockDoors();
      render(
        await OAuthAuthorizePage({
          searchParams: Promise.resolve({
            client_id: request.clientId,
            redirect_uri: request.redirectUri,
            code_challenge: request.codeChallenge,
            code_challenge_method: request.codeChallengeMethod,
            response_type: "code",
            scope,
          }),
        }),
      );
      expect(screen.getByRole("heading").textContent).toBe(
        "Invalid OAuth request",
      );
      expect(requested).toEqual([]);
    },
  );
}

test("Settings links to token setup when every token already has a grant", async () => {
  const { previews, writes } = mockDoors({ noUnusedTokens: true });
  const user = userEvent.setup();
  render(<AgentGrantsManager />);
  await screen.findByText(grant.label);
  await user.click(button("New grant"));
  const link = await screen.findByRole("link", {
    name: "Create a personal access token",
  });
  expect(link.getAttribute("href")).toBe("/settings#tokens");
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(previews).toEqual([]);
  expect(writes).toEqual([]);
});

test("a client registered for sign-in alone cannot offer automatic renewal [control:renewal-registration]", async () => {
  const { previews, writes } = mockDoors({ allowRefresh: false });
  render(<OAuthGrantConsent request={{ ...request, offlineAccess: true }} />);
  await screen.findByText("Research client");
  expect(screen.queryByText(/can renew access automatically/i)).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(
    "without automatic renewal",
  );
  expect(screen.queryByRole("button", { name: approve })).toBeNull();
  expect(previews).toEqual([]);
  expect(writes).toEqual([]);
});

test("offline consent keeps automatic renewal separate from actions and previews once [control:renewal-consent]", async () => {
  const { previews, writes } = mockDoors({ empty: true });
  const user = userEvent.setup();
  render(
    <OAuthGrantConsent
      request={{ ...request, offlineAccess: true }}
      onRedirect={() => {}}
    />,
  );
  await screen.findByText("Research client");
  expect(screen.getByText(/can renew access automatically/i)).toBeTruthy();
  expect(screen.queryByRole("radio", { name: "Full access" })).toBeNull();
  await waitFor(() => expect(button(approve).disabled).toBe(false));
  expect(previews.at(-1)).toMatchObject({
    offlineAccess: true,
    operations: readOnly,
  });
  await user.click(button(approve));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({
    offlineAccess: true,
    operations: readOnly,
  });
});

test("Settings separates an expired renewable token from a disconnected client [control:renewal-settings]", async () => {
  const { previews, writes } = mockDoors({
    grant: {
      ...grant,
      operations: ["documents:read", "capture:read", "capture:write"],
      credential: { kind: "oauth_client", clientId: request.clientId },
      credentialStatus: "expired",
      credentialExpiresAt: token.createdAt,
      renewableUntil: futureDate(5) + "T11:30:00.000Z",
    },
  });
  render(<AgentGrantsManager />);
  await screen.findByText(grant.label);
  expect(screen.getByText("Can renew")).toBeTruthy();
  expect(screen.getByText(/The app can renew/).textContent).toContain(
    futureDate(5) + " 11:30:00 UTC",
  );
  expect(screen.queryByText("Reconnect")).toBeNull();
  expect(screen.queryByText("Active")).toBeNull();
  expect(
    screen
      .getByRole("link", { name: "ChatGPT and Claude setup" })
      .getAttribute("href"),
  ).toBe("https://docs.almetia.com/api-and-mcp#connect-an-assistant");
  expect(writes).toEqual([]);
  const user = userEvent.setup();
  await user.click(button("Inspect Field notes agent"));
  expect(screen.queryByText("None")).toBeNull();
  await user.click(button("Edit access for Field notes agent"));
  await screen.findByText(snapshotPrivate);
  await user.click(radio("Read only"));
  await waitFor(() =>
    expect(previews.at(-1)).toMatchObject({
      operations: ["documents:read"],
      replaceId: grant.id,
    }),
  );
  await waitFor(() => expect(button("Save access").disabled).toBe(false));
  await user.click(button("Save access"));
  expect(writes).toMatchObject([
    { id: grant.id, operations: ["documents:read"] },
  ]);
});
