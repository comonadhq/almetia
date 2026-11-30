import { describe, expect, test } from "bun:test";
import { createLatestRequestGuard } from "./latest-request";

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
});
