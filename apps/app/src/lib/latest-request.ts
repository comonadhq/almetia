export interface LatestRequestGuard<T> {
  begin(view: T): number;
  isCurrent(token: number, view: T): boolean;
  getActiveView(): T;
  setActiveView(view: T): void;
  isActive(): boolean;
  invalidate(): void;
}

export function createLatestRequestGuard<T>(
  initialView: T,
): LatestRequestGuard<T> {
  let latestToken = 0;
  let activeView: T = initialView;
  let active = true;

  return {
    begin(view: T) {
      if (!active || view !== activeView) {
        return 0;
      }
      latestToken += 1;
      return latestToken;
    },
    isCurrent(token: number, view: T) {
      return (
        active && token > 0 && token === latestToken && view === activeView
      );
    },
    getActiveView() {
      return activeView;
    },
    setActiveView(view: T) {
      if (view !== activeView) {
        activeView = view;
        latestToken += 1;
      }
      active = true;
    },
    isActive() {
      return active;
    },
    invalidate() {
      latestToken += 1;
      active = false;
    },
  };
}

export async function runWithViewRefresh<T>(
  guard: LatestRequestGuard<T>,
  mutate: () => Promise<void>,
  refresh: (view: T) => Promise<void>,
): Promise<boolean> {
  await mutate();
  if (!guard.isActive()) {
    return false;
  }
  await refresh(guard.getActiveView());
  return true;
}

export interface ViewItems<TView, TItem> {
  readonly view: TView;
  readonly items: readonly TItem[];
}

const EMPTY_ITEMS: readonly never[] = [];

export function switchViewItems<TView, TItem>(
  current: ViewItems<TView, TItem>,
  nextView: TView,
): ViewItems<TView, TItem> {
  return current.view === nextView
    ? current
    : { view: nextView, items: EMPTY_ITEMS };
}

export function selectViewItems<TView, TItem>(
  loaded: ViewItems<TView, TItem>,
  view: TView,
): readonly TItem[] {
  return loaded.view === view ? loaded.items : EMPTY_ITEMS;
}
