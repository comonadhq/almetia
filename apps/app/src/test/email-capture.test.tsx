import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  readTrpcInput,
  render,
  screen,
  testNavigation,
  trpcOk,
  userEvent,
  waitFor,
} from "./setup";

const ORIGINAL_FETCH = globalThis.fetch;

const SPACE_ID = "b2400000-0000-4000-8000-000000000001";
const PROJECT_ID = "b2400000-0000-4000-8000-000000000040";

function installTrpcMock(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): { readonly urls: string[] } {
  const urls: string[] = [];
  const mocked = async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    urls.push(url);
    return handler(url, init);
  };
  Reflect.set(globalThis, "fetch", mocked);
  return { urls };
}

afterEach(() => {
  cleanup();
  globalThis.fetch = ORIGINAL_FETCH;
  testNavigation.params = {};
  testNavigation.pathname = "/";
  testNavigation.pushed = [];
  testNavigation.searchParams = new URLSearchParams();
  window.history.replaceState(null, "", "/");
});

describe("B24 portal email allowlist and Project alias UI [criterion:B24-UI-1]", () => {
  test("manages email sender allowlist rules on /import over /trpc with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const updateInputs: unknown[] = [];
    let currentAllowlist: string[] = [];

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_ID,
          ownerId: "10000000-0000-4000-8000-000000000001",
          name: "Reader Space",
          inboxSlug: "abc2345678",
          inboxSlugRotatedAt: null,
          plan: "beta",
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 10,
            timezone: "UTC",
            emailAllowlist: currentAllowlist,
          },
          createdAt: "2026-12-01T08:00:00.000Z",
        });
      }
      if (url.includes("/trpc/space.updateSettings")) {
        const input = readTrpcInput(url, init) as { emailAllowlist?: string[] };
        updateInputs.push(input);
        currentAllowlist = input.emailAllowlist ?? [];
        return trpcOk({
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 10,
            timezone: "UTC",
            emailAllowlist: currentAllowlist,
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ImportSourcesPage } =
      await import("../app/(portal)/import/page");
    render(<ImportSourcesPage />);

    await user.click(screen.getByRole("tab", { name: /Newsletter/i }));

    await waitFor(() => {
      expect(screen.getByText("All senders allowed")).toBeTruthy();
    });

    const ruleInput = screen.getByLabelText("Allowed sender or domain");
    await user.type(ruleInput, "@trusted.example");
    await user.click(screen.getByRole("button", { name: /Add rule/i }));

    await waitFor(() => {
      expect(screen.getByText("@trusted.example")).toBeTruthy();
      expect(screen.getByText("1 rule active")).toBeTruthy();
    });

    expect(updateInputs).toEqual([{ emailAllowlist: ["@trusted.example"] }]);

    await user.click(
      screen.getByRole("button", { name: "Remove @trusted.example" }),
    );

    await waitFor(() => {
      expect(screen.getByText("All senders allowed")).toBeTruthy();
    });

    expect(updateInputs).toEqual([
      { emailAllowlist: ["@trusted.example"] },
      { emailAllowlist: [] },
    ]);
    expect(tracker.urls.every((url) => !url.includes("/v1"))).toBe(true);
  });

  test("sets, previews, and clears a Project email alias on /projects/[id] over /trpc with 0 /v1 calls", async () => {
    const user = userEvent.setup();
    const updateInputs: unknown[] = [];
    let currentAlias: string | null = null;
    testNavigation.params = { id: PROJECT_ID };
    testNavigation.pathname = `/projects/${PROJECT_ID}`;

    const projectRecord = () => ({
      id: PROJECT_ID,
      spaceId: SPACE_ID,
      name: "Systems Research",
      descriptionMarkdown: "Distributed systems reading list.",
      emailAlias: currentAlias,
      status: "active" as const,
      learningPaused: false,
      documentCount: 0,
      highlightCount: 0,
      noteCount: 0,
      syncSeq: 1,
      syncXid: 1,
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T08:00:00.000Z",
    });

    const tracker = installTrpcMock((url, init) => {
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: projectRecord(),
          documents: [],
          highlights: [],
          notes: [],
        });
      }
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_ID,
          ownerId: "10000000-0000-4000-8000-000000000001",
          name: "Reader Space",
          inboxSlug: "abc2345678",
          inboxSlugRotatedAt: null,
          plan: "beta",
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 10,
            timezone: "UTC",
            emailAllowlist: [],
          },
          createdAt: "2026-12-01T08:00:00.000Z",
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/projects.update")) {
        const input = readTrpcInput(url, init) as {
          id: string;
          emailAlias?: string | null;
        };
        updateInputs.push(input);
        currentAlias = input.emailAlias ?? null;
        return trpcOk({ project: projectRecord() });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ProjectDetailPage } =
      await import("../app/(portal)/projects/[id]/page");
    render(<ProjectDetailPage />);

    await waitFor(() => {
      expect(screen.getByText("Email Capture Alias")).toBeTruthy();
    });

    const aliasInput = screen.getByLabelText("Project email alias");
    await user.type(aliasInput, "research");

    await waitFor(() => {
      expect(
        screen.getByText("abc2345678+research@inbox.almetia.com"),
      ).toBeTruthy();
    });

    await user.click(screen.getByRole("button", { name: "Save alias" }));

    await waitFor(() => {
      expect(screen.getByText("+research")).toBeTruthy();
    });

    await user.click(screen.getByRole("button", { name: "Clear alias" }));

    await waitFor(() => {
      expect(screen.getByText("Not configured")).toBeTruthy();
    });

    expect(updateInputs).toEqual([
      { id: PROJECT_ID, emailAlias: "research" },
      { id: PROJECT_ID, emailAlias: null },
    ]);
    expect(tracker.urls.every((url) => !url.includes("/v1"))).toBe(true);
  });

  test("does not offer copying an unsaved or 409-rejected Project alias and binds copy strictly to the saved alias", async () => {
    const user = userEvent.setup();
    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });
    testNavigation.params = { id: PROJECT_ID };
    testNavigation.pathname = `/projects/${PROJECT_ID}`;

    let currentAlias: string | null = null;
    const projectRecord = () => ({
      id: PROJECT_ID,
      spaceId: SPACE_ID,
      name: "Systems Research",
      descriptionMarkdown: "",
      emailAlias: currentAlias,
      status: "active" as const,
      learningPaused: false,
      documentCount: 0,
      highlightCount: 0,
      noteCount: 0,
      syncSeq: 1,
      syncXid: 1,
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T08:00:00.000Z",
    });

    installTrpcMock((url, init) => {
      if (url.includes("/trpc/projects.get")) {
        return trpcOk({
          project: projectRecord(),
          documents: [],
          highlights: [],
          notes: [],
        });
      }
      if (url.includes("/trpc/space.me")) {
        return trpcOk({
          id: SPACE_ID,
          ownerId: "10000000-0000-4000-8000-000000000001",
          name: "Reader Space",
          inboxSlug: "abc2345678",
          inboxSlugRotatedAt: null,
          plan: "beta",
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 10,
            timezone: "UTC",
            emailAllowlist: [],
          },
          createdAt: "2026-12-01T08:00:00.000Z",
        });
      }
      if (url.includes("/trpc/learning.listEnrolments")) {
        return trpcOk({ enrolments: [] });
      }
      if (url.includes("/trpc/projects.update")) {
        const input = readTrpcInput(url, init) as {
          emailAlias?: string | null;
        };
        if (input.emailAlias === "taken") {
          return new Response(
            JSON.stringify({
              error: {
                json: {
                  message: "A Project with this email alias already exists",
                  code: -32009,
                  data: {
                    code: "CONFLICT",
                    httpStatus: 409,
                    path: "projects.update",
                  },
                },
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        currentAlias = input.emailAlias ?? null;
        return trpcOk({ project: projectRecord() });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ProjectDetailPage } =
      await import("../app/(portal)/projects/[id]/page");
    render(<ProjectDetailPage />);

    await waitFor(() => {
      expect(screen.getByText("Email Capture Alias")).toBeTruthy();
    });

    const aliasInput = screen.getByLabelText("Project email alias");
    await user.type(aliasInput, "taken");

    expect(
      screen.queryByRole("button", { name: /Copy address/i }) === null,
    ).toBe(true);

    await user.click(screen.getByRole("button", { name: "Save alias" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("already exists");
    });
    expect(
      screen.queryByRole("button", { name: /Copy address/i }) === null,
    ).toBe(true);

    await user.clear(aliasInput);
    await user.type(aliasInput, "saved-one");
    await user.click(screen.getByRole("button", { name: "Save alias" }));

    await waitFor(() => {
      expect(screen.getByText("+saved-one")).toBeTruthy();
    });

    const refreshedInput = screen.getByLabelText("Project email alias");
    await user.clear(refreshedInput);
    await user.type(refreshedInput, "taken");

    await user.click(screen.getByRole("button", { name: /Copy address/i }));
    expect(copiedTexts).toEqual(["abc2345678+saved-one@inbox.almetia.com"]);
  });

  test("disables email allowlist editing when space.me fails and preserves existing rules after retry", async () => {
    const user = userEvent.setup();
    let spaceMeAttempts = 0;
    const updateInputs: unknown[] = [];

    installTrpcMock((url, init) => {
      if (url.includes("/trpc/space.me")) {
        spaceMeAttempts += 1;
        if (spaceMeAttempts === 1) {
          return new Response("Internal Server Error", { status: 500 });
        }
        return trpcOk({
          id: SPACE_ID,
          ownerId: "10000000-0000-4000-8000-000000000001",
          name: "Reader Space",
          inboxSlug: "abc2345678",
          inboxSlugRotatedAt: null,
          plan: "beta",
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 10,
            timezone: "UTC",
            emailAllowlist: ["@existing.example"],
          },
          createdAt: "2026-12-01T08:00:00.000Z",
        });
      }
      if (url.includes("/trpc/space.updateSettings")) {
        const input = readTrpcInput(url, init) as { emailAllowlist?: string[] };
        updateInputs.push(input);
        return trpcOk({
          settings: {
            onboardingDismissed: false,
            onboardingDismissedAt: null,
            dailyRecallLimit: 10,
            timezone: "UTC",
            emailAllowlist: input.emailAllowlist ?? [],
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { default: ImportSourcesPage } =
      await import("../app/(portal)/import/page");
    render(<ImportSourcesPage />);

    await user.click(screen.getByRole("tab", { name: /Newsletter/i }));

    await waitFor(() => {
      expect(screen.getByText("Unavailable")).toBeTruthy();
    });

    expect(screen.queryByText("All senders allowed") === null).toBe(true);
    const ruleInput = screen.getByLabelText("Allowed sender or domain");
    expect((ruleInput as HTMLInputElement).disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: /Retry/i }));

    await waitFor(() => {
      expect(screen.getByText("@existing.example")).toBeTruthy();
    });
    expect((ruleInput as HTMLInputElement).disabled).toBe(false);

    await user.type(ruleInput, "editor@new.example");
    await user.click(screen.getByRole("button", { name: /Add rule/i }));

    await waitFor(() => {
      expect(screen.getByText("editor@new.example")).toBeTruthy();
    });

    expect(updateInputs).toEqual([
      { emailAllowlist: ["@existing.example", "editor@new.example"] },
    ]);
  });
});
