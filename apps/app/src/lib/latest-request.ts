export interface LatestRequestGuard {
  begin(): number;
  isCurrent(token: number): boolean;
  captureView(): number;
  isViewCurrent(viewToken: number): boolean;
  invalidate(): void;
}

export function createLatestRequestGuard(): LatestRequestGuard {
  let latestToken = 0;
  let viewToken = 0;

  return {
    begin() {
      latestToken += 1;
      return latestToken;
    },
    isCurrent(token: number) {
      return token === latestToken;
    },
    captureView() {
      return viewToken;
    },
    isViewCurrent(token: number) {
      return token === viewToken;
    },
    invalidate() {
      latestToken += 1;
      viewToken += 1;
    },
  };
}

export async function runWithViewRefresh(
  guard: LatestRequestGuard,
  mutate: () => Promise<void>,
  refresh: () => Promise<void>,
): Promise<boolean> {
  const viewToken = guard.captureView();
  await mutate();
  if (!guard.isViewCurrent(viewToken)) {
    return false;
  }
  await refresh();
  return true;
}
