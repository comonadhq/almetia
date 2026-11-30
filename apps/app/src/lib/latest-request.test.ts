import { describe, expect, test } from "bun:test";
import { createLatestRequestGuard, runWithViewRefresh } from "./latest-request";

describe("createLatestRequestGuard", () => {
  test("ignores a stale request that resolves after a newer tab request finishes", async () => {
    const guard = createLatestRequestGuard();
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

    const load = async (fetcher: Promise<string>) => {
      const token = guard.begin();
      loading = true;
      try {
        const result = await fetcher;
        if (guard.isCurrent(token)) {
          visibleTab = result;
        }
      } finally {
        if (guard.isCurrent(token)) {
          loading = false;
        }
      }
    };

    const first = load(laterFetch);
    const second = load(archivedFetch);

    resolveArchived?.("archived-docs");
    await second;
    expect(visibleTab).toBe("archived-docs");
    expect(loading).toBe(false);

    resolveLater?.("later-docs");
    await first;
    expect(visibleTab).toBe("archived-docs");
    expect(loading).toBe(false);
  });

  test("invalidates in-flight requests on unmount", () => {
    const guard = createLatestRequestGuard();
    const token = guard.begin();
    expect(guard.isCurrent(token)).toBe(true);
    guard.invalidate();
    expect(guard.isCurrent(token)).toBe(false);
  });

  test("skips post-mutation refresh when the user switches tabs while a mutation is in flight", async () => {
    const guard = createLatestRequestGuard();
    const requestedTabs: string[] = [];
    let visibleDocs = "later-docs";

    const loadTab = async (tab: string) => {
      const token = guard.begin();
      requestedTabs.push(tab);
      const nextDocs = `${tab}-docs`;
      if (guard.isCurrent(token)) {
        visibleDocs = nextDocs;
      }
    };

    let finishMutation: (() => void) | undefined;
    const mutationPromise = new Promise<void>((resolve) => {
      finishMutation = resolve;
    });

    const capturedTab = "later";
    const triageRun = runWithViewRefresh(
      guard,
      () => mutationPromise,
      () => loadTab(capturedTab),
    );

    guard.invalidate();
    await loadTab("archived");
    expect(visibleDocs).toBe("archived-docs");

    finishMutation?.();
    const refreshed = await triageRun;

    expect(refreshed).toBe(false);
    expect(requestedTabs).toEqual(["archived"]);
    expect(visibleDocs).toBe("archived-docs");
  });

  test("refreshes the active tab after a mutation even if a manual refresh ran in between", async () => {
    const guard = createLatestRequestGuard();
    const requestedTabs: string[] = [];
    let visibleDocs = "later-initial";

    const loadTab = async (tab: string, label: string) => {
      const token = guard.begin();
      requestedTabs.push(`${tab}:${label}`);
      if (guard.isCurrent(token)) {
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
      () => loadTab("later", "post-mutation"),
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
