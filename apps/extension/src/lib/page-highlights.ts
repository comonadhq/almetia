import { GEIST_TOKENS } from "@almetia/ui/tokens";

export const HIGHLIGHT_MARK_ATTR = "data-almetia-highlight-id";
export const HIGHLIGHT_HOST_ATTR = "data-almetia-highlight-host";

export interface TextQuoteSelector {
  readonly exact: string;
  readonly prefix?: string | undefined;
  readonly suffix?: string | undefined;
}

export interface PageHighlightItem {
  readonly id: string;
  readonly text: string;
  readonly prefix?: string | undefined;
  readonly suffix?: string | undefined;
  readonly note?: string | null | undefined;
  readonly color?: string | null | undefined;
  readonly range?: Range | undefined;
}

export interface SelectionToolbarSaveEvent {
  readonly text: string;
  readonly prefix?: string | undefined;
  readonly suffix?: string | undefined;
  readonly range?: Range | undefined;
  readonly standalone: boolean;
}

const SKIP_TEXT_ANCESTORS = new Set([
  "script",
  "style",
  "noscript",
  "textarea",
  "input",
  "select",
  "template",
]);

interface IndexedTextRun {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

function isTextNode(node: Node): node is Text {
  return node.nodeType === 3 && "splitText" in node;
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === 1 && "tagName" in node && "hasAttribute" in node;
}

function isSkippedElement(el: Element | null): boolean {
  let current: Element | null = el;
  while (current !== null) {
    if (SKIP_TEXT_ANCESTORS.has(current.tagName.toLowerCase())) {
      return true;
    }
    if (current.hasAttribute(HIGHLIGHT_HOST_ATTR)) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

const BLOCK_BOUNDARY_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "dd",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);

function findEnclosingBlock(el: Element | null): Element | null {
  let current: Element | null = el;
  while (current !== null) {
    if (BLOCK_BOUNDARY_TAGS.has(current.tagName.toLowerCase())) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

function collectDocumentTextRuns(doc: Document): {
  readonly fullText: string;
  readonly runs: readonly IndexedTextRun[];
} {
  const root = doc.body ?? doc.documentElement;
  if (root === null) {
    return { fullText: "", runs: [] };
  }
  const runs: IndexedTextRun[] = [];
  const parts: string[] = [];
  let offset = 0;
  let lastBlock: Element | null = null;

  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    if (isTextNode(node)) {
      const value = node.nodeValue ?? "";
      if (value.length > 0 && !isSkippedElement(node.parentElement)) {
        const block = findEnclosingBlock(node.parentElement);
        if (
          parts.length > 0 &&
          block !== null &&
          lastBlock !== null &&
          block !== lastBlock
        ) {
          const prevPart = parts[parts.length - 1] ?? "";
          if (!/\s$/.test(prevPart) && !/^\s/.test(value)) {
            parts.push("\n");
            offset += 1;
          }
        }
        lastBlock = block;
        runs.push({ node, start: offset, end: offset + value.length });
        parts.push(value);
        offset += value.length;
      }
      continue;
    }
    if (isElementNode(node)) {
      const tag = node.tagName.toLowerCase();
      if (
        SKIP_TEXT_ANCESTORS.has(tag) ||
        node.hasAttribute(HIGHLIGHT_HOST_ATTR)
      ) {
        continue;
      }
      if (tag === "br") {
        if (parts.length > 0) {
          parts.push("\n");
          offset += 1;
        }
        continue;
      }
    }
    const children = node.childNodes;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }

  return { fullText: parts.join(""), runs };
}

function collapseWhitespaceWithMap(source: string): {
  readonly normalized: string;
  readonly mapToOriginal: readonly number[];
} {
  const chars: string[] = [];
  const mapToOriginal: number[] = [];
  let inWhitespace = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    if (/\s/.test(ch)) {
      if (!inWhitespace && chars.length > 0) {
        chars.push(" ");
        mapToOriginal.push(i);
        inWhitespace = true;
      }
    } else {
      chars.push(ch);
      mapToOriginal.push(i);
      inWhitespace = false;
    }
  }
  if (chars.length > 0 && chars[chars.length - 1] === " ") {
    chars.pop();
    mapToOriginal.pop();
  }
  return { normalized: chars.join(""), mapToOriginal };
}

function resolveRangeFromOffsets(
  doc: Document,
  runs: readonly IndexedTextRun[],
  startOffset: number,
  endOffset: number,
): Range | null {
  let startRun: IndexedTextRun | undefined;
  let endRun: IndexedTextRun | undefined;
  for (const run of runs) {
    if (
      startRun === undefined &&
      startOffset >= run.start &&
      startOffset < run.end
    ) {
      startRun = run;
    }
    if (endOffset > run.start && endOffset <= run.end) {
      endRun = run;
      break;
    }
  }
  if (startRun === undefined || endRun === undefined) {
    return null;
  }
  const range = doc.createRange();
  range.setStart(startRun.node, startOffset - startRun.start);
  range.setEnd(endRun.node, endOffset - endRun.start);
  return range;
}

function scoreContextMatch(
  fullText: string,
  index: number,
  length: number,
  prefix: string | undefined,
  suffix: string | undefined,
): number {
  let score = 0;
  if (prefix !== undefined && prefix.length > 0) {
    const actualPrefix = fullText.slice(
      Math.max(0, index - prefix.length),
      index,
    );
    if (actualPrefix.endsWith(prefix)) score += prefix.length;
  }
  if (suffix !== undefined && suffix.length > 0) {
    const actualSuffix = fullText.slice(
      index + length,
      index + length + suffix.length,
    );
    if (actualSuffix.startsWith(suffix)) score += suffix.length;
  }
  return score;
}

/** Finds a live DOM Range matching a W3C TextQuoteSelector with whitespace-normalized fallback. */
export function findQuoteRangeInDocument(
  doc: Document,
  selector: TextQuoteSelector,
): Range | null {
  const exact = selector.exact.trim();
  if (exact.length === 0) return null;

  const { fullText, runs } = collectDocumentTextRuns(doc);
  if (fullText.length === 0) return null;

  const directMatches: number[] = [];
  let cursor = fullText.indexOf(exact);
  while (cursor !== -1) {
    directMatches.push(cursor);
    cursor = fullText.indexOf(exact, cursor + 1);
  }

  if (directMatches.length > 0) {
    let bestStart = directMatches[0] ?? 0;
    let bestScore = -1;
    for (const candidate of directMatches) {
      const score = scoreContextMatch(
        fullText,
        candidate,
        exact.length,
        selector.prefix,
        selector.suffix,
      );
      if (score > bestScore) {
        bestScore = score;
        bestStart = candidate;
      }
    }
    return resolveRangeFromOffsets(
      doc,
      runs,
      bestStart,
      bestStart + exact.length,
    );
  }

  const collapsedExact = exact.replace(/\s+/g, " ");
  const { normalized, mapToOriginal } = collapseWhitespaceWithMap(fullText);
  const normMatches: number[] = [];
  let normCursor = normalized.indexOf(collapsedExact);
  while (normCursor !== -1) {
    normMatches.push(normCursor);
    normCursor = normalized.indexOf(collapsedExact, normCursor + 1);
  }
  if (normMatches.length === 0) return null;

  const collapsedPrefix = selector.prefix?.trim().replace(/\s+/g, " ");
  const collapsedSuffix = selector.suffix?.trim().replace(/\s+/g, " ");
  let bestNormStart = normMatches[0] ?? 0;
  let bestNormScore = -1;
  for (const candidate of normMatches) {
    let score = 0;
    if (collapsedPrefix !== undefined && collapsedPrefix.length > 0) {
      const before = normalized
        .slice(Math.max(0, candidate - collapsedPrefix.length - 2), candidate)
        .trimEnd();
      if (before.endsWith(collapsedPrefix)) {
        score += collapsedPrefix.length;
      }
    }
    if (collapsedSuffix !== undefined && collapsedSuffix.length > 0) {
      const after = normalized
        .slice(
          candidate + collapsedExact.length,
          candidate + collapsedExact.length + collapsedSuffix.length + 2,
        )
        .trimStart();
      if (after.startsWith(collapsedSuffix)) {
        score += collapsedSuffix.length;
      }
    }
    if (score > bestNormScore) {
      bestNormScore = score;
      bestNormStart = candidate;
    }
  }

  const origStart = mapToOriginal[bestNormStart];
  const origEndIndex = mapToOriginal[bestNormStart + collapsedExact.length - 1];
  if (origStart === undefined || origEndIndex === undefined) return null;
  return resolveRangeFromOffsets(doc, runs, origStart, origEndIndex + 1);
}

function resolveHighlightBackground(color: string | null | undefined): string {
  const key = (color ?? "amber").toLowerCase();
  if (key === "blue") return GEIST_TOKENS.colors["blue-100"].light;
  if (key === "green") return GEIST_TOKENS.colors["green-100"].light;
  if (key === "red" || key === "pink") {
    return GEIST_TOKENS.colors["red-100"].light;
  }
  return GEIST_TOKENS.colors["amber-100"].light;
}

function resolveHighlightBorder(color: string | null | undefined): string {
  const key = (color ?? "amber").toLowerCase();
  if (key === "blue") return GEIST_TOKENS.colors["blue-700"].light;
  if (key === "green") return GEIST_TOKENS.colors["green-700"].light;
  if (key === "red" || key === "pink") {
    return GEIST_TOKENS.colors["red-700"].light;
  }
  return GEIST_TOKENS.colors["amber-700"].light;
}

function collectTextNodesInRange(doc: Document, range: Range): Text[] {
  const { runs } = collectDocumentTextRuns(doc);
  const matched: Text[] = [];
  for (const run of runs) {
    if (range.intersectsNode(run.node)) {
      matched.push(run.node);
    }
  }
  return matched;
}

function extractQuoteContextFromRange(
  doc: Document,
  range: Range,
  contextChars = 48,
): { readonly prefix: string; readonly suffix: string } {
  const { fullText, runs } = collectDocumentTextRuns(doc);
  if (fullText.length === 0 || runs.length === 0) {
    return { prefix: "", suffix: "" };
  }
  let startOffset: number | null = null;
  let endOffset: number | null = null;
  for (const run of runs) {
    if (!range.intersectsNode(run.node)) continue;
    const nodeLen = run.node.nodeValue?.length ?? 0;
    const localStart =
      run.node === range.startContainer ? range.startOffset : 0;
    const localEnd =
      run.node === range.endContainer ? range.endOffset : nodeLen;
    if (localEnd <= localStart) continue;
    if (startOffset === null) {
      startOffset = run.start + localStart;
    }
    endOffset = run.start + localEnd;
  }
  if (startOffset === null || endOffset === null) {
    return { prefix: "", suffix: "" };
  }
  return {
    prefix: fullText.slice(
      Math.max(0, startOffset - contextChars),
      startOffset,
    ),
    suffix: fullText.slice(endOffset, endOffset + contextChars),
  };
}

/** Highlights a matching passage across DOM text nodes idempotently. */
export function applyPageHighlight(
  doc: Document,
  item: PageHighlightItem,
): boolean {
  const escapedId =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(item.id)
      : item.id.replace(/["\\]/g, "\\$&");
  if (doc.querySelector(`[${HIGHLIGHT_MARK_ATTR}="${escapedId}"]`) !== null) {
    return true;
  }
  const hasLiveRange =
    item.range !== undefined &&
    !item.range.collapsed &&
    item.range.startContainer.isConnected &&
    item.range.endContainer.isConnected;
  const range = hasLiveRange
    ? item.range
    : findQuoteRangeInDocument(doc, {
        exact: item.text,
        prefix: item.prefix,
        suffix: item.suffix,
      });
  if (range === null || range === undefined) return false;

  const textNodes = collectTextNodesInRange(doc, range);
  if (textNodes.length === 0) return false;

  const bg = resolveHighlightBackground(item.color);
  const border = resolveHighlightBorder(item.color);

  for (const node of textNodes) {
    const start = node === range.startContainer ? range.startOffset : 0;
    const end =
      node === range.endContainer
        ? range.endOffset
        : (node.nodeValue?.length ?? 0);
    if (end <= start) continue;

    let targetNode = node;
    if (start > 0) {
      targetNode = targetNode.splitText(start);
    }
    if (end - start < (targetNode.nodeValue?.length ?? 0)) {
      targetNode.splitText(end - start);
    }

    const mark = doc.createElement("mark");
    mark.setAttribute(HIGHLIGHT_MARK_ATTR, item.id);
    if (item.note !== undefined && item.note !== null && item.note.length > 0) {
      mark.setAttribute("title", item.note);
    }
    mark.style.backgroundColor = bg;
    mark.style.color = "inherit";
    mark.style.borderBottom = `2px solid ${border}`;
    mark.style.borderRadius = "2px";
    mark.style.padding = "0 1px";
    targetNode.parentNode?.insertBefore(mark, targetNode);
    mark.appendChild(targetNode);
  }
  return true;
}

/** Removes all Almetia highlight `<mark>` wrappers and restores text nodes. */
export function clearPageHighlights(doc: Document): number {
  const marks = Array.from(
    doc.querySelectorAll(`mark[${HIGHLIGHT_MARK_ATTR}]`),
  );
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (parent === null) continue;
    while (mark.firstChild !== null) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    parent.normalize();
  }
  return marks.length;
}

/** Mounts a Shadow DOM floating selection toolbar styled with Geist tokens. */
export function mountSelectionHighlightToolbar(
  doc: Document,
  onSave: (event: SelectionToolbarSaveEvent) => void | Promise<void>,
): () => void {
  const existing = doc.querySelector(`[${HIGHLIGHT_HOST_ATTR}]`);
  if (existing !== null) {
    existing.remove();
  }

  const host = doc.createElement("div");
  host.setAttribute(HIGHLIGHT_HOST_ATTR, "true");
  host.style.position = "fixed";
  host.style.zIndex = "2147483646";
  host.style.top = "0";
  host.style.left = "0";
  host.style.pointerEvents = "none";

  const shadow = host.attachShadow({ mode: "open" });
  const style = doc.createElement("style");
  style.textContent = `
    .bar {
      display: none;
      flex-wrap: wrap;
      box-sizing: border-box;
      max-width: calc(100vw - 16px);
      align-items: center;
      gap: 4px;
      padding: 4px 6px;
      border-radius: ${GEIST_TOKENS.radii.materialMenu};
      background: ${GEIST_TOKENS.colors["background-100"].dark};
      color: ${GEIST_TOKENS.colors["gray-1000"].dark};
      border: 1px solid ${GEIST_TOKENS.colors["gray-400"].dark};
      box-shadow: ${GEIST_TOKENS.shadows.menu.dark};
      font-family: ${GEIST_TOKENS.fonts.sans};
      font-size: 0.875rem;
      pointer-events: auto;
    }
    .bar[data-visible="true"] { display: inline-flex; }
    .action {
      border: none;
      background: transparent;
      color: ${GEIST_TOKENS.colors["gray-1000"].dark};
      padding: 4px 8px;
      border-radius: ${GEIST_TOKENS.radii.materialSmall};
      font-size: 0.875rem;
      font-weight: 500;
      cursor: pointer;
    }
    .action:focus-visible { outline: 2px solid currentColor; }
    .action:hover {
      background: ${GEIST_TOKENS.colors["gray-200"].dark};
    }
    .sep {
      width: 1px;
      height: 14px;
      background: ${GEIST_TOKENS.colors["gray-400"].dark};
    }
  `;
  const bar = doc.createElement("div");
  bar.className = "bar";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Almetia highlight actions");

  const highlightBtn = doc.createElement("button");
  highlightBtn.type = "button";
  highlightBtn.className = "action";
  highlightBtn.textContent = "Highlight";

  const sep = doc.createElement("span");
  sep.className = "sep";

  const standaloneBtn = doc.createElement("button");
  standaloneBtn.type = "button";
  standaloneBtn.className = "action";
  standaloneBtn.textContent = "Standalone";

  bar.append(highlightBtn, sep, standaloneBtn);
  shadow.append(style, bar);
  (doc.body ?? doc.documentElement)?.appendChild(host);

  let activeSelectionText = "";
  let activeSelectionRange: Range | null = null;
  let activePrefix: string | undefined;
  let activeSuffix: string | undefined;

  let returnTarget: Element | null = null;
  const hideBar = (): void => {
    if (
      doc.activeElement === host &&
      returnTarget &&
      "focus" in returnTarget &&
      typeof returnTarget.focus === "function"
    )
      returnTarget.focus({ preventScroll: true });
    returnTarget = null;
    activeSelectionText = "";
    activeSelectionRange = null;
    activePrefix = undefined;
    activeSuffix = undefined;
    bar.setAttribute("data-visible", "false");
  };

  const updateToolbarPosition = (event?: Event): void => {
    if (
      event !== undefined &&
      typeof event.composedPath === "function" &&
      event.composedPath().includes(host)
    ) {
      return;
    }
    if (
      event?.type === "keyup" &&
      "key" in event &&
      (event.key === "Escape" ||
        event.key === "Tab" ||
        event.key === "Enter" ||
        event.key === " ")
    )
      return;
    const sel = doc.defaultView?.getSelection();
    if (
      sel === null ||
      sel === undefined ||
      sel.rangeCount === 0 ||
      sel.isCollapsed
    ) {
      hideBar();
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) {
      hideBar();
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const clonedRange = range.cloneRange();
    const context = extractQuoteContextFromRange(doc, clonedRange);
    activeSelectionText = text;
    activeSelectionRange = clonedRange;
    activePrefix = context.prefix.length > 0 ? context.prefix : undefined;
    activeSuffix = context.suffix.length > 0 ? context.suffix : undefined;
    bar.setAttribute("data-visible", "true");
    const top = Math.max(8, rect.top - bar.offsetHeight - 8);
    const left = Math.max(
      8,
      Math.min(
        rect.left,
        (doc.defaultView?.innerWidth ?? doc.documentElement.clientWidth) -
          bar.offsetWidth -
          8,
      ),
    );
    host.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!activeSelectionText || event.defaultPrevented) return;
    if (event.key === "Escape") {
      if (doc.activeElement === host) event.preventDefault();
      hideBar();
    } else if (
      event.key === "Tab" &&
      !event.shiftKey &&
      doc.activeElement !== host
    ) {
      event.preventDefault();
      returnTarget = doc.activeElement;
      highlightBtn.focus({ preventScroll: true });
    } else if (
      event.key === "Tab" &&
      ((event.shiftKey && shadow.activeElement === highlightBtn) ||
        (!event.shiftKey && shadow.activeElement === standaloneBtn))
    ) {
      hideBar();
    }
  };

  const handleAction = (standalone: boolean) => (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    const captured = activeSelectionText;
    const capturedRange = activeSelectionRange;
    const capturedPrefix = activePrefix;
    const capturedSuffix = activeSuffix;
    hideBar();
    if (captured.length > 0) {
      void onSave({
        text: captured,
        ...(capturedPrefix !== undefined ? { prefix: capturedPrefix } : {}),
        ...(capturedSuffix !== undefined ? { suffix: capturedSuffix } : {}),
        ...(capturedRange !== null ? { range: capturedRange } : {}),
        standalone,
      });
    }
  };

  const onHighlightAction = handleAction(false);
  const onStandaloneAction = handleAction(true);
  const onScroll = (): void => {
    hideBar();
  };
  highlightBtn.addEventListener("mousedown", onHighlightAction);
  highlightBtn.addEventListener("click", onHighlightAction);
  standaloneBtn.addEventListener("mousedown", onStandaloneAction);
  standaloneBtn.addEventListener("click", onStandaloneAction);
  doc.addEventListener("mouseup", updateToolbarPosition);
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("keyup", updateToolbarPosition);
  doc.defaultView?.addEventListener("scroll", onScroll, {
    capture: true,
    passive: true,
  });

  return () => {
    highlightBtn.removeEventListener("mousedown", onHighlightAction);
    highlightBtn.removeEventListener("click", onHighlightAction);
    standaloneBtn.removeEventListener("mousedown", onStandaloneAction);
    standaloneBtn.removeEventListener("click", onStandaloneAction);
    doc.removeEventListener("mouseup", updateToolbarPosition);
    doc.removeEventListener("keydown", onKeyDown);
    doc.removeEventListener("keyup", updateToolbarPosition);
    doc.defaultView?.removeEventListener("scroll", onScroll, { capture: true });
    host.remove();
  };
}
