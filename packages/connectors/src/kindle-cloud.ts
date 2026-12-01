import { parseHTML } from "linkedom";
import {
  type CanonicalHighlight,
  computeHighlightHash,
  normalizeHighlightText,
} from "./canonical";

export interface KindleCloudBookMeta {
  readonly asin: string;
  readonly title: string;
  readonly author: string | null;
  readonly lastAnnotatedDate: string | null;
}

export function parseKindleNotebookBooksHtml(
  html: string,
): KindleCloudBookMeta[] {
  const { document } = parseHTML(html);
  const nodes = document.querySelectorAll(".kp-notebook-library-each-book");
  const books: KindleCloudBookMeta[] = [];

  for (const node of nodes) {
    const asin = node.getAttribute("id")?.trim() ?? "";
    const title = node.querySelector("h2")?.textContent?.trim() ?? "";
    if (asin.length === 0 || title.length === 0) continue;
    const rawAuthor = node.querySelector("p")?.textContent?.trim() ?? "";
    const author = rawAuthor.replace(/^By:\s*/i, "").trim();
    const dateInput = node
      .querySelector("input[name='lastAnnotatedDate']")
      ?.getAttribute("value");
    books.push({
      asin,
      title,
      author: author.length > 0 ? author : null,
      lastAnnotatedDate:
        dateInput && dateInput.trim().length > 0 ? dateInput.trim() : null,
    });
  }

  return books;
}

export function parseKindleNotebookHighlightsHtml(
  html: string,
  asin: string,
): CanonicalHighlight[] {
  const { document } = parseHTML(html);
  const rows = document.querySelectorAll(
    "#kp-notebook-annotations .a-row.a-spacing-base",
  );
  const seen = new Set<string>();
  const highlights: CanonicalHighlight[] = [];

  for (const row of rows) {
    const textEl = row.querySelector("#highlight");
    const text = normalizeHighlightText(textEl?.textContent ?? "");
    if (text.length === 0) continue;

    const noteRaw = row.querySelector("#note")?.textContent?.trim() ?? "";
    const headerText =
      row.querySelector("#annotationHighlightHeader")?.textContent ?? "";
    const locMatch = /location[:\s]+([\d,]+)/i.exec(headerText);
    const locationStart =
      locMatch?.[1] !== undefined ? locMatch[1].replaceAll(",", "") : null;

    const colorMatch = /(yellow|blue|pink|orange)\s+highlight/i.exec(
      headerText,
    );
    const color =
      colorMatch?.[1] !== undefined ? colorMatch[1].toLowerCase() : null;

    const contentHash = computeHighlightHash(asin, text, locationStart);
    if (seen.has(contentHash)) continue;
    seen.add(contentHash);

    const rawId =
      row.getAttribute("id")?.trim() ||
      row
        .querySelector("input[name='annotationId']")
        ?.getAttribute("value")
        ?.trim() ||
      null;
    const externalId =
      rawId !== null && rawId.length > 0 ? `kindle_cloud:${rawId}` : null;

    highlights.push({
      externalId,
      text,
      note: noteRaw.length > 0 ? noteRaw : null,
      color,
      locationStart,
      locationEnd: null,
      chapter: null,
      tags: [],
      contentHash,
      highlightedAt: null,
    });
  }

  return highlights;
}
