import { createRoot } from "react-dom/client";
import { ExtensionShell } from "./components/extension-shell";
import type { FetchLike } from "./lib/clipper";

export interface ClipperPopupProps {
  readonly fetchImpl?: FetchLike;
}

export function ClipperPopup({ fetchImpl }: ClipperPopupProps) {
  return <ExtensionShell surface="popup" fetchImpl={fetchImpl} />;
}

const mountNode =
  typeof document !== "undefined" ? document.getElementById("root") : null;
if (mountNode !== null) {
  createRoot(mountNode).render(<ClipperPopup />);
}
