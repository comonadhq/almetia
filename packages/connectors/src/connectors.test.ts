import { describe, expect, test } from "bun:test";
import { micromark } from "micromark";
import { normalizeBookKey, normalizeImportBatch } from "./canonical";
import { parseInstapaperCsv, parseInstapaperHtml } from "./instapaper";
import { parseKindleClippings } from "./kindle-clippings";
import {
  parseKindleNotebookBooksHtml,
  parseKindleNotebookHighlightsHtml,
} from "./kindle-cloud";
import { htmlToCleanMarkdown } from "./newsletter";
import { parsePocketCsv, parsePocketHtml } from "./pocket";
import {
  parseReadwiseCsv,
  parseReadwiseReaderV3,
  parseReadwiseV2Export,
} from "./readwise";

describe("@almetia/connectors", () => {
  test("parses Readwise v2 export JSON deterministically and deduplicates identical highlights", () => {
    const payload = {
      results: [
        {
          user_book_id: 42,
          title: "The Odyssey",
          author: "Homer",
          category: "books",
          asin: "B000ODYSSEY",
          book_tags: [{ name: "classics" }],
          highlights: [
            {
              text: "Tell me, Muse, of the man of many ways.",
              note: "Polytropos = resourceful mind",
              color: "yellow",
              location: 101,
              tags: [{ name: "metis" }],
            },
            {
              text: "Tell me,  Muse, of the man of many ways.",
              note: null,
              location: 101,
            },
          ],
        },
      ],
    };

    const batch = parseReadwiseV2Export(payload);
    expect(batch.documents.length).toBe(1);
    const doc = batch.documents[0];
    expect(doc?.asin).toBe("B000ODYSSEY");
    expect(doc?.brainStatus).toBe("evergreen");
    expect(doc?.highlights.length).toBe(1);
    expect(doc?.highlights[0]?.note).toBe("Polytropos = resourceful mind");
    expect(doc?.highlights[0]?.tags).toEqual(["metis"]);
  });

  test("parses Readwise CSV export and Readwise Reader v3 JSON", () => {
    const csv = [
      "Highlight,Book Title,Book Author,Amazon Book ID,Note,Color,Tags,Location Type,Location,Highlighted at",
      '"Resourceful wisdom outlasts brute force.","The Odyssey","Homer","B000ODYSSEY","Core metis idea","blue","greek, wisdom","location","220","2026-01-10T10:00:00Z"',
    ].join("\n");

    const csvBatch = parseReadwiseCsv(csv);
    expect(csvBatch.documents.length).toBe(1);
    expect(csvBatch.documents[0]?.highlights[0]?.tags).toEqual([
      "greek",
      "wisdom",
    ]);

    const readerBatch = parseReadwiseReaderV3({
      results: [
        {
          id: "rdr-1",
          source_url: "https://example.com/essay",
          title: "Mnemonic Medium",
          author: "Andy Matuschak",
          category: "article",
          location: "later",
          html_content: "<article><p>Active recall works.</p></article>",
          tags: { srs: {} },
        },
      ],
    });
    expect(readerBatch.documents[0]?.readingStatus).toBe("later");
    expect(readerBatch.documents[0]?.brainStatus).toBe("none");
    expect(readerBatch.documents[0]?.tags).toEqual(["srs"]);
  });

  test("parses Kindle My Clippings.txt, deduplicates partial edits, and attaches notes by location", () => {
    const clippings = [
      "The Odyssey (Homer)",
      "- Your Highlight on page 12 | Location 140-145 | Added on Friday, November 1, 2026 9:00:00 AM",
      "",
      "Sing in me, Muse,",
      "==========",
      "The Odyssey (Homer)",
      "- Your Highlight on page 12 | Location 140-148 | Added on Friday, November 1, 2026 9:00:15 AM",
      "",
      "Sing in me, Muse, and through me tell the story.",
      "==========",
      "The Odyssey (Homer)",
      "- Your Note on page 12 | Location 145 | Added on Friday, November 1, 2026 9:01:00 AM",
      "",
      "Opening invocation",
      "==========",
    ].join("\n");

    const batch = parseKindleClippings(clippings);
    expect(batch.sourceKind).toBe("kindle_usb");
    expect(batch.documents.length).toBe(1);
    const hl = batch.documents[0]?.highlights;
    expect(hl?.length).toBe(1);
    expect(hl?.[0]?.text).toBe(
      "Sing in me, Muse, and through me tell the story.",
    );
    expect(hl?.[0]?.note).toBe("Opening invocation");
  });

  test("parses Kindle Cloud notebook HTML fixtures for books and highlights", () => {
    const booksHtml = `
      <div id="B000ODYSSEY" class="kp-notebook-library-each-book">
        <h2>The Odyssey</h2>
        <p>By: Homer</p>
        <input name="lastAnnotatedDate" value="2026-11-28" />
      </div>
    `;
    const books = parseKindleNotebookBooksHtml(booksHtml);
    expect(books).toEqual([
      {
        asin: "B000ODYSSEY",
        title: "The Odyssey",
        author: "Homer",
        lastAnnotatedDate: "2026-11-28",
      },
    ]);

    const highlightsHtml = `
      <div id="kp-notebook-annotations">
        <div class="a-row a-spacing-base">
          <span id="annotationHighlightHeader">Yellow highlight | Location: 1,234</span>
          <span id="highlight">Of many turns and counsels.</span>
          <span id="note">Metis theme</span>
        </div>
      </div>
    `;
    const highlights = parseKindleNotebookHighlightsHtml(
      highlightsHtml,
      "B000ODYSSEY",
    );
    expect(highlights.length).toBe(1);
    expect(highlights[0]?.locationStart).toBe("1234");
    expect(highlights[0]?.color).toBe("yellow");
    expect(highlights[0]?.note).toBe("Metis theme");
  });

  test("preserves Readwise v2 highlight externalId and normalizes book keys across punctuation and By: prefixes", () => {
    const batch = parseReadwiseV2Export({
      results: [
        {
          user_book_id: 99,
          title: "The Odyssey",
          author: "Homer",
          category: "books",
          highlights: [
            {
              id: 77701,
              text: "Tell me, Muse.",
              note: "First note",
              location: 10,
            },
            {
              id: 77701,
              text: "Tell me, Muse, updated.",
              note: "Duplicate external id",
              location: 10,
            },
          ],
        },
      ],
    });
    expect(batch.documents[0]?.highlights).toHaveLength(1);
    expect(batch.documents[0]?.highlights[0]?.externalId).toBe(
      "readwise:v2:77701",
    );

    expect(normalizeBookKey("The Odyssey", "Homer")).toBe(
      normalizeBookKey("  the   odyssey! ", "By: HOMER"),
    );
    expect(normalizeBookKey("Thinking, Fast and Slow", "Daniel Kahneman")).toBe(
      normalizeBookKey("Thinking Fast and Slow", "Kahneman, Daniel"),
    );
    expect(
      normalizeBookKey("The Odyssey", "Homer") !==
        normalizeBookKey("The Odyssey", "Emily Wilson"),
    ).toBe(true);

    const normalized = normalizeImportBatch(batch);
    expect(normalized.documents[0]?.highlights[0]?.externalId).toBe(
      "readwise:v2:77701",
    );
  });

  test("marks Pocket and Instapaper fallback titles with titleSource url_fallback only when raw title is empty", () => {
    const pocketHtml = parsePocketHtml(
      `<h1>Unread</h1><a href="https://example.com/no-title"></a><a href="https://example.com/titled">Real Pocket Title</a>`,
    );
    expect(pocketHtml.documents[0]?.title).toBe("example.com");
    expect(pocketHtml.documents[0]?.titleSource).toBe("url_fallback");
    expect(pocketHtml.documents[1]?.title).toBe("Real Pocket Title");
    expect(pocketHtml.documents[1]?.titleSource).toBeUndefined();

    const pocketCsv = parsePocketCsv(
      [
        "title,url,tags,status",
        ",https://news.example.org/a,,unread",
        "Named CSV,https://news.example.org/b,,unread",
      ].join("\n"),
    );
    expect(pocketCsv.documents[0]?.titleSource).toBe("url_fallback");
    expect(pocketCsv.documents[1]?.titleSource).toBeUndefined();

    const instapaperCsv = parseInstapaperCsv(
      [
        "URL,Title,Selection,Folder,Timestamp,Tags",
        "https://blog.example.net/x,,,Unread,,",
        "https://blog.example.net/y,Named Instapaper,,Unread,,",
      ].join("\n"),
    );
    expect(instapaperCsv.documents[0]?.title).toBe("blog.example.net");
    expect(instapaperCsv.documents[0]?.titleSource).toBe("url_fallback");
    expect(instapaperCsv.documents[1]?.titleSource).toBeUndefined();

    const instapaperHtml = parseInstapaperHtml(
      `<h1>Unread</h1><a href="https://notes.example.io/p">   </a><a href="https://notes.example.io/q">Explicit HTML Title</a>`,
    );
    expect(instapaperHtml.documents[0]?.titleSource).toBe("url_fallback");
    expect(instapaperHtml.documents[1]?.titleSource).toBeUndefined();

    const normalized = normalizeImportBatch(pocketHtml);
    expect(normalized.documents[0]?.titleSource).toBe("url_fallback");
  });

  test("escapes angle brackets in unresolved cid image alt text so CommonMark never parses unsafe autolinks", () => {
    const html =
      '<p>Hello</p><p><img src="cid:missing@x" alt="&lt;javascript:alert%281%29//&gt;"></p><p><img src="cid:missing2@x" alt="&lt;data:text/html,hi&gt;"></p>';
    const md = htmlToCleanMarkdown(html);
    expect(md).toContain("\\<javascript:alert%281%29//\\>");
    expect(md).toContain("\\<data:text/html,hi\\>");
    const rendered = micromark(md, { allowDangerousProtocol: true });
    expect(rendered).not.toContain("href=");
  });
});
