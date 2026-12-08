import { ContentScriptMessageSchema } from "./lib/messages";
import {
  applyPageHighlight,
  clearPageHighlights,
  mountSelectionHighlightToolbar,
} from "./lib/page-highlights";
import { tryGetContentWebExtApi } from "./lib/webext";

const MOUNTED_KEY = "__ALMETIA_HIGHLIGHTS_MOUNTED__";

function bootContentHighlights(): void {
  if (Reflect.get(globalThis, MOUNTED_KEY) === true) {
    return;
  }
  Reflect.set(globalThis, MOUNTED_KEY, true);

  const webext = tryGetContentWebExtApi();
  mountSelectionHighlightToolbar(
    document,
    async ({ text, prefix, suffix, range, standalone }) => {
      if (webext?.runtime.sendMessage === undefined) return;
      const response: unknown = await webext.runtime.sendMessage({
        type: "almetia:create_highlight",
        url: window.location.href,
        title: document.title,
        text,
        standalone,
      });
      if (
        typeof response === "object" &&
        response !== null &&
        "ok" in response &&
        response.ok === true
      ) {
        const highlightId =
          "highlightId" in response && typeof response.highlightId === "string"
            ? response.highlightId
            : `local-${Date.now()}`;
        applyPageHighlight(document, {
          id: highlightId,
          text,
          prefix,
          suffix,
          range,
        });
      }
    },
  );

  webext?.runtime.onMessage?.addListener(
    (rawMessage, _sender, sendResponse) => {
      const parsed = ContentScriptMessageSchema.safeParse(rawMessage);
      if (!parsed.success) return undefined;

      if (parsed.data.type === "almetia:clear_highlights") {
        const removed = clearPageHighlights(document);
        sendResponse({ ok: true, removed });
        return false;
      }

      let matched = 0;
      for (const item of parsed.data.highlights) {
        if (applyPageHighlight(document, item)) {
          matched += 1;
        }
      }
      sendResponse({ ok: true, matched, total: parsed.data.highlights.length });
      return false;
    },
  );
}

if (typeof document !== "undefined") {
  bootContentHighlights();
}
