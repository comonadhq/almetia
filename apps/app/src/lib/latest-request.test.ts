import { describe, expect, test } from "bun:test";
import { createLatestRequestGuard, runWithViewRefresh } from "./latest-request";

type QueueTab = "inbox" | "later" | "archived";

describe("createLatestRequestGuard", () => {
  test("ignores a stale request that resolves after a newer tab request finishes", async () => {
    const guard = createLatestRequestGuard<QueueTab>("later");
    let visibleTab = "";
    let loading = false;

    let resolveLater: ((value: string) => void) | undefined;
    let resolveArchived: ((value: string) => void) | undefined;
    const laterFetch = new Promise<string>((resolve) => {
      resolveLater = resolve;
    });
    const archivedFetch = new Promise<string>((resolve) => {
      resolveArchived = resolve;
    });

    const load = async (tab: QueueTab, fetcher: Promise<string>) => {
      const token = guard.begin(tab);
      if (!guard.isCurrent(token, tab)) {
        return;
      }
      loading = true;
      try {
        const result = await fetcher;
        if (guard.isCurrent(token, tab)) {
          visibleTab = result;
        }
      } finally {
        if (guard.isCurrent(token, tab)) {
          loading = false;
        }
      }
    };

    const first = load("later", laterFetch);
    guard.setActiveView("archived");
    const second = load("archived", archivedFetch);

    resolveArchived?.("archived-docs");
    await second;
    expect(visibleTab).toBe("archived-docs");
    expect(loading).toBe(false);

    resolveLater?.("later-docs");
    await first;
    expect(visibleTab).toBe("archived-docs");
    expect(loading).toBe(false);
  });

  test("invalidates in-flight requests and skips post-mutation refresh on unmount", async () => {
    const guard = createLatestRequestGuard<QueueTab>("inbox");
    const token = guard.begin("inbox");
    expect(guard.isCurrent(token, "inbox")).toBe(true);

    const refreshedTabs: QueueTab[] = [];
    let finishMutation: (() => void) | undefined;
    const mutationPromise = new Promise<void>((resolve) => {
      finishMutation = resolve;
    });

    const run = runWithViewRefresh(
      guard,
      () => mutationPromise,
      async (tab) => {
        refreshedTabs.push(tab);
      },
    );

    guard.invalidate();
    expect(guard.isCurrent(token, "inbox")).toBe(false);
    expect(guard.isActive()).toBe(false);
    expect(guard.begin("inbox")).toBe(0);

    finishMutation?.();
    const refreshed = await run;

    expect(refreshed).toBe(false);
    expect(refreshedTabs).toEqual([]);
  });

  test.each([
    {
      label: "triage move from inbox to later",
      from: "inbox" as const,
      to: "later" as const,
    },
    {
      label: "library move from later to archived",
      from: "later" as const,
      to: "archived" as const,
    },
    {
      label: "save link from later then switch to inbox",
      from: "later" as const,
      to: "inbox" as const,
    },
  ])(
    "refreshes the active destination tab during $label",
    async ({ from, to }) => {
      const guard = createLatestRequestGuard<QueueTab>(from);
      const requestedTabs: QueueTab[] = [];
      let visibleDocs = `${from}:initial`;
      let mutationCompleted = false;

      const loadTab = async (tab: QueueTab) => {
        const token = guard.begin(tab);
        if (!guard.isCurrent(token, tab)) {
          return;
        }
        requestedTabs.push(tab);
        const nextDocs = mutationCompleted
          ? `${tab}:post-mutation`
          : `${tab}:pre-mutation`;
        if (guard.isCurrent(token, tab)) {
          visibleDocs = nextDocs;
        }
      };

      let finishMutation: (() => void) | undefined;
      const mutationPromise = new Promise<void>((resolve) => {
        finishMutation = () => {
          mutationCompleted = true;
          resolve();
        };
      });

      const mutationRun = runWithViewRefresh(
        guard,
        () => mutationPromise,
        loadTab,
      );

      guard.setActiveView(to);
      guard.invalidate();
      guard.setActiveView(to);
      await loadTab(to);
      expect(visibleDocs).toBe(`${to}:pre-mutation`);

      finishMutation?.();
      const refreshed = await mutationRun;

      expect(refreshed).toBe(true);
      expect(guard.getActiveView()).toBe(to);
      expect(requestedTabs).toEqual([to, to]);
      expect(visibleDocs).toBe(`${to}:post-mutation`);
    },
  );

  test("discards a stale post-mutation refresh when the user switches tabs again before it resolves", async () => {
    const guard = createLatestRequestGuard<QueueTab>("later");
    let visibleDocs = "later:initial";
    let loading = false;

    let resolveArchivedRefresh: ((value: string) => void) | undefined;
    let resolveLaterReturn: ((value: string) => void) | undefined;
    const archivedRefreshPromise = new Promise<string>((resolve) => {
      resolveArchivedRefresh = resolve;
    });
    const laterReturnPromise = new Promise<string>((resolve) => {
      resolveLaterReturn = resolve;
    });

    const loadTab = async (tab: QueueTab, fetcher: Promise<string>) => {
      const token = guard.begin(tab);
      if (!guard.isCurrent(token, tab)) {
        return;
      }
      loading = true;
      try {
        const result = await fetcher;
        if (guard.isCurrent(token, tab)) {
          visibleDocs = result;
        }
      } finally {
        if (guard.isCurrent(token, tab)) {
          loading = false;
        }
      }
    };

    let finishMutation: (() => void) | undefined;
    const mutationPromise = new Promise<void>((resolve) => {
      finishMutation = resolve;
    });

    const requestedRefreshTabs: QueueTab[] = [];
    const triageRun = runWithViewRefresh(
      guard,
      () => mutationPromise,
      async (tab) => {
        requestedRefreshTabs.push(tab);
        await loadTab(tab, archivedRefreshPromise);
      },
    );

    guard.setActiveView("archived");
    finishMutation?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(requestedRefreshTabs).toEqual(["archived"]);
    expect(loading).toBe(true);

    guard.setActiveView("later");
    const laterLoad = loadTab("later", laterReturnPromise);

    resolveArchivedRefresh?.("archived:stale-refresh");
    await triageRun;
    expect(visibleDocs).toBe("later:initial");
    expect(loading).toBe(true);

    resolveLaterReturn?.("later:fresh");
    await laterLoad;
    expect(visibleDocs).toBe("later:fresh");
    expect(loading).toBe(false);
  });

  test("refreshes the active tab after a mutation even if a manual refresh ran in between", async () => {
    const guard = createLatestRequestGuard<QueueTab>("later");
    const requestedTabs: string[] = [];
    let visibleDocs = "later:initial";

    const loadTab = async (tab: QueueTab, label: string) => {
      const token = guard.begin(tab);
      if (!guard.isCurrent(token, tab)) {
        return;
      }
      requestedTabs.push(`${tab}:${label}`);
      if (guard.isCurrent(token, tab)) {
        visibleDocs = `${tab}:${label}`;
      }
    };

    let finishMutation: (() => void) | undefined;
    const mutationPromise = new Promise<void>((resolve) => {
      finishMutation = resolve;
    });

    const triageRun = runWithViewRefresh(
      guard,
      () => mutationPromise,
      (tab) => loadTab(tab, "post-mutation"),
    );

    await loadTab("later", "manual-refresh");
    expect(visibleDocs).toBe("later:manual-refresh");

    finishMutation?.();
    const refreshed = await triageRun;

    expect(refreshed).toBe(true);
    expect(requestedTabs).toEqual([
      "later:manual-refresh",
      "later:post-mutation",
    ]);
    expect(visibleDocs).toBe("later:post-mutation");
  });
});
