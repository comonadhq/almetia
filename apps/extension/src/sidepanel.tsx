import { createRoot } from "react-dom/client";
import { ExtensionShell } from "./components/extension-shell";
import type { FetchLike } from "./lib/clipper";

export interface ClipperSidepanelProps {
  readonly fetchImpl?: FetchLike;
}

export function ClipperSidepanel({ fetchImpl }: ClipperSidepanelProps) {
  return <ExtensionShell surface="sidepanel" fetchImpl={fetchImpl} />;
}

const mountNode =
  typeof document !== "undefined" ? document.getElementById("root") : null;
if (mountNode !== null) {
  createRoot(mountNode).render(<ClipperSidepanel />);
}
