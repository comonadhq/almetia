export interface LatestRequestGuard {
  begin(): number;
  isCurrent(token: number): boolean;
  invalidate(): void;
}

export function createLatestRequestGuard(): LatestRequestGuard {
  let latestToken = 0;

  return {
    begin() {
      latestToken += 1;
      return latestToken;
    },
    isCurrent(token: number) {
      return token === latestToken;
    },
    invalidate() {
      latestToken += 1;
    },
  };
}
