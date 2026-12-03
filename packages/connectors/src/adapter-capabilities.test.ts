import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { type SourceKind, SourceKindSchema } from "@almetia/schemas";
import { z } from "zod";
import {
  extractAppleBooksRowsFromSqlite,
  parseAppleBooksAnnotations,
  type SqliteReadableDatabase,
} from "./apple-books";
import type { CanonicalImportBatch } from "./canonical";
import {
  decodeStrictBase64,
  MAX_GOOGLE_PLAY_BOOKS_DOCX_RAW_BYTES,
  parseAdapterExport,
  parseGooglePlayBooksExport,
} from "./google-play-books";
import { parseInstapaperExport } from "./instapaper";
import { parseKindleClippings } from "./kindle-clippings";
import { parseKindleNotebookHighlightsHtml } from "./kindle-cloud";
import { extractKoboRowsFromSqlite, parseKoboBookmarks } from "./kobo";
import { parsePocketExport } from "./pocket";
import {
  parseReadwiseCsv,
  parseReadwiseReaderV3,
  parseReadwiseV2Export,
} from "./readwise";

function buildStoredZip(
  entries: readonly {
    readonly name: string;
    readonly data: Buffer;
    readonly compress?: boolean;
  }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? deflateRawSync(entry.data) : entry.data;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, payload);
    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

const SqliteRowsSchema = z.array(z.record(z.string(), z.unknown()));

function wrapBunSqlite(db: Database): SqliteReadableDatabase {
  return {
    queryAll(sql: string) {
      return SqliteRowsSchema.parse(db.query(sql).all());
    },
  };
}

function buildPlayBooksDocxBase64(): string {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Notes from "Designing Data-Intensive Applications"</w:t></w:r></w:p>
    <w:p><w:r><w:t>Martin Kleppmann</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Chapter 1: Reliable, Scalable, and Maintainable Applications</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Reliability means continuing to work correctly even when faults occur.</w:t></w:r></w:p><w:p><w:r><w:t>Core systems invariant.</w:t></w:r></w:p><w:p><w:r><w:t>January 10, 2026</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>12</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Reliability means continuing to work correctly even when faults occur.</w:t></w:r></w:p><w:p><w:r><w:t>Core systems invariant.</w:t></w:r></w:p><w:p><w:r><w:t>January 10, 2026</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>12</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;
  return buildStoredZip([
    {
      name: "word/document.xml",
      data: Buffer.from(xml, "utf8"),
      compress: true,
    },
  ]).toString("base64");
}

interface AdapterCapabilityCase {
  readonly id: string;
  readonly expectedSourceKind: SourceKind;
  readonly expectHighlights: boolean;
  readonly expectUnreadNone: boolean;
  readonly parse: () => CanonicalImportBatch;
  readonly parseEmpty: () => CanonicalImportBatch;
}

function buildCapabilityMatrix(): readonly AdapterCapabilityCase[] {
  const gpbHtml = `<!doctype html>
<html>
<head><title>Notes from "Thinking in Systems"</title></head>
<body>
  <h1>Notes from "Thinking in Systems"</h1>
  <p>Donella H. Meadows</p>
  <h2>Chapter 1: The Basics</h2>
  <table>
    <tr>
      <td>
        <p>A system is an interconnected set of elements coherently organized.</p>
        <p>Foundational definition</p>
        <p>February 2, 2026</p>
      </td>
      <td><a href="https://play.google.com/books/reader?id=abc&pg=GBS.PA11">11</a></td>
    </tr>
    <tr>
      <td>
        <p>A system is an interconnected set of elements coherently organized.</p>
      </td>
      <td><a href="https://play.google.com/books/reader?id=abc&pg=GBS.PA11">11</a></td>
    </tr>
  </table>
</body>
</html>`;

  const gpbMd = `# Notes from "Thinking in Systems"
By Donella H. Meadows

## Chapter 2: Leverage Points

> Purposes are deduced from behavior, not from rhetoric or stated goals.
> Note: Watch actual incentives.
> Page 14

> Purposes are deduced from behavior, not from rhetoric or stated goals.
> Page 14
`;

  const gpbDocxBase64 = buildPlayBooksDocxBase64();

  const pocketHtml = `<!doctype html>
<html><body>
<h1>Unread</h1>
<ul>
  <li><a href="https://example.com/pocket-unread" time_added="1700000000" tags="systems,reading">Pocket Unread Essay</a></li>
  <li><a href="javascript:alert(1)" time_added="1700000001">Unsafe Link</a></li>
</ul>
<h1>Read Archive</h1>
<ul>
  <li><a href="https://example.com/pocket-archived" time_added="1700000002" tags="notes">Pocket Archived Essay</a></li>
</ul>
</body></html>`;

  const pocketCsv = `title,url,time_added,cursor,tags,status
Pocket CSV Unread,https://example.com/pocket-csv-unread,1700000100,,systems|design,unread
Pocket CSV Bad,ftp://example.com/nope,1700000101,,,unread
Pocket CSV Archive,https://example.com/pocket-csv-arch,1700000102,,history,archive
`;

  const instapaperCsv = `URL,Title,Selection,Folder,Timestamp,Tags
https://example.com/insta-unread,Instapaper Unread,,Unread,1700000200,"[]"
https://example.com/insta-folder,Instapaper Folder,,Deep Work,1700000201,"[""focus""]"
https://example.com/insta-arch,Instapaper Archived,A highlighted passage worth keeping.,Archive,1700000202,"[""evergreen""]"
https://example.com/insta-arch-plain,Instapaper Archived Plain,,Archive,1700000203,"[]"
javascript:void(0),Bad Url,,Unread,1700000204,"[]"
`;

  const instapaperHtml = `<!doctype html>
<html><body>
<h1>Unread</h1>
<ol><li><a href="https://example.com/insta-html-unread">Instapaper HTML Unread</a></li></ol>
<h1>Focus</h1>
<ol><li><a href="https://example.com/insta-html-folder">Instapaper HTML Folder</a></li></ol>
<h1>Archive</h1>
<ol><li><a href="https://example.com/insta-html-arch">Instapaper HTML Archive</a></li></ol>
</body></html>`;

  return [
    {
      id: "readwise-v2",
      expectedSourceKind: "readwise_import",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () =>
        parseReadwiseV2Export({
          results: [
            {
              user_book_id: 101,
              title: "Deep Work",
              author: "Cal Newport",
              category: "books",
              highlights: [
                {
                  id: 1,
                  text: "Clarity about what matters provides clarity about what does not.",
                  location: 42,
                },
              ],
            },
          ],
        }),
      parseEmpty: () => parseReadwiseV2Export({ results: [] }),
    },
    {
      id: "readwise-csv",
      expectedSourceKind: "readwise_import",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () =>
        parseReadwiseCsv(
          `Highlight,Book Title,Book Author,Amazon Book ID,Note,Color,Tags,Location Type,Location,Highlighted at\n"Focus is a skill.",Deep Work,Cal Newport,B00X47ZVXM,Good note,yellow,focus,location,100,2026-01-01T00:00:00Z`,
        ),
      parseEmpty: () =>
        parseReadwiseCsv(
          `Highlight,Book Title,Book Author,Amazon Book ID,Note,Color,Tags,Location Type,Location,Highlighted at\n`,
        ),
    },
    {
      id: "readwise-reader-v3",
      expectedSourceKind: "readwise_import",
      expectHighlights: false,
      expectUnreadNone: true,
      parse: () =>
        parseReadwiseReaderV3({
          results: [
            {
              id: "r3-1",
              url: "https://example.com/reader-unread",
              title: "Reader Unread",
              category: "article",
              location: "new",
            },
          ],
        }),
      parseEmpty: () => parseReadwiseReaderV3({ results: [] }),
    },
    {
      id: "kindle-clippings",
      expectedSourceKind: "kindle_usb",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () =>
        parseKindleClippings(
          `Atomic Habits (James Clear)\n- Your Highlight on Location 100-105 | Added on Monday, January 1, 2026 10:00:00 AM\n\nYou do not rise to the level of your goals.\n==========\n`,
        ),
      parseEmpty: () => parseKindleClippings(""),
    },
    {
      id: "kindle-cloud",
      expectedSourceKind: "kindle_cloud",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () => {
        const html = `<div id="kp-notebook-annotations"><div class="a-row a-spacing-base" id="kc-1"><span id="annotationHighlightHeader">Yellow highlight | Location: 150</span><span id="highlight">Clear thinking precedes clear writing.</span><span id="note">Remember this</span></div></div>`;
        const highlights = parseKindleNotebookHighlightsHtml(
          html,
          "B00000TEST",
        );
        return {
          sourceKind: "kindle_cloud",
          sourceName: "Kindle Cloud Notebook",
          documents:
            highlights.length > 0
              ? [
                  {
                    externalId: "kindle:B00000TEST",
                    kind: "book",
                    title: "On Writing Well",
                    author: "William Zinsser",
                    canonicalUrl: null,
                    asin: "B00000TEST",
                    readingStatus: "archived",
                    brainStatus: "evergreen",
                    htmlContent: null,
                    tags: [],
                    highlights,
                  },
                ]
              : [],
        };
      },
      parseEmpty: () => ({
        sourceKind: "kindle_cloud",
        sourceName: "Kindle Cloud Notebook",
        documents: [],
      }),
    },
    {
      id: "apple-books-sqlite",
      expectedSourceKind: "apple_books",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () => {
        const lib = new Database(":memory:");
        const ann = new Database(":memory:");
        try {
          lib.exec(
            `CREATE TABLE ZBKLIBRARYASSET (ZASSETID TEXT, ZTITLE TEXT, ZAUTHOR TEXT);
             INSERT INTO ZBKLIBRARYASSET VALUES ('ab-1', 'The Timeless Way of Building', 'Christopher Alexander');`,
          );
          ann.exec(
            `CREATE TABLE ZAEANNOTATION (ZANNOTATIONUUID TEXT, ZANNOTATIONASSETID TEXT, ZANNOTATIONSELECTEDTEXT TEXT, ZANNOTATIONNOTE TEXT, ZANNOTATIONSTYLE INTEGER, ZANNOTATIONLOCATION TEXT, ZFUTUREPROOFING5 TEXT, ZANNOTATIONCREATIONDATE REAL, ZANNOTATIONDELETED INTEGER);
             INSERT INTO ZAEANNOTATION VALUES ('u-1', 'ab-1', 'There is one timeless way of building.', 'Key quote', 3, 'epubcfi(/6/2)', 'Chapter 1', 750000000, 0);`,
          );
          const rows = extractAppleBooksRowsFromSqlite(
            wrapBunSqlite(ann),
            wrapBunSqlite(lib),
          );
          return parseAppleBooksAnnotations({ annotations: rows });
        } finally {
          lib.close();
          ann.close();
        }
      },
      parseEmpty: () => parseAppleBooksAnnotations({ annotations: [] }),
    },
    {
      id: "kobo-sqlite",
      expectedSourceKind: "kobo",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () => {
        const db = new Database(":memory:");
        try {
          db.exec(
            `CREATE TABLE content (ContentID TEXT, Title TEXT, Attribution TEXT);
             CREATE TABLE Bookmark (BookmarkID TEXT, VolumeID TEXT, ContentID TEXT, Text TEXT, Annotation TEXT, StartContainerPath TEXT, Color INTEGER, DateCreated TEXT, Hidden TEXT);
             INSERT INTO content VALUES ('vol-1', 'A Pattern Language', 'Christopher Alexander');
             INSERT INTO content VALUES ('ch-1', 'Towns', NULL);
             INSERT INTO Bookmark VALUES ('bm-1', 'vol-1', 'ch-1', 'Patterns live in a network.', 'Note', 'span#1', 0, '2026-01-05T10:00:00Z', 'false');`,
          );
          const rows = extractKoboRowsFromSqlite(wrapBunSqlite(db));
          return parseKoboBookmarks({ bookmarks: rows });
        } finally {
          db.close();
        }
      },
      parseEmpty: () => parseKoboBookmarks({ bookmarks: [] }),
    },
    {
      id: "google-play-books-html",
      expectedSourceKind: "google_play_books",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () =>
        parseGooglePlayBooksExport({
          format: "html",
          filename: "Notes from Thinking in Systems.html",
          contentText: gpbHtml,
        }),
      parseEmpty: () =>
        parseGooglePlayBooksExport({
          format: "html",
          contentText: "<html><body><h1>Empty Notes</h1></body></html>",
        }),
    },
    {
      id: "google-play-books-markdown",
      expectedSourceKind: "google_play_books",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () =>
        parseAdapterExport({
          adapter: "google_play_books",
          format: "markdown",
          contentText: gpbMd,
        }),
      parseEmpty: () =>
        parseGooglePlayBooksExport({
          format: "markdown",
          contentText: "# Notes from Empty Book\n",
        }),
    },
    {
      id: "google-play-books-docx",
      expectedSourceKind: "google_play_books",
      expectHighlights: true,
      expectUnreadNone: false,
      parse: () =>
        parseGooglePlayBooksExport({
          format: "docx",
          filename: "DDIA.docx",
          contentBase64: gpbDocxBase64,
        }),
      parseEmpty: () => {
        const emptyXml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Empty</w:t></w:r></w:p></w:body></w:document>`;
        return parseGooglePlayBooksExport({
          format: "docx",
          contentBase64: buildStoredZip([
            { name: "word/document.xml", data: Buffer.from(emptyXml, "utf8") },
          ]).toString("base64"),
        });
      },
    },
    {
      id: "pocket-html",
      expectedSourceKind: "pocket",
      expectHighlights: false,
      expectUnreadNone: true,
      parse: () =>
        parsePocketExport({ format: "html", contentText: pocketHtml }),
      parseEmpty: () =>
        parsePocketExport({ format: "html", contentText: "<html></html>" }),
    },
    {
      id: "pocket-csv",
      expectedSourceKind: "pocket",
      expectHighlights: false,
      expectUnreadNone: true,
      parse: () => parsePocketExport({ format: "csv", contentText: pocketCsv }),
      parseEmpty: () =>
        parsePocketExport({
          format: "csv",
          contentText: "title,url,time_added,cursor,tags,status\n",
        }),
    },
    {
      id: "instapaper-csv",
      expectedSourceKind: "instapaper",
      expectHighlights: true,
      expectUnreadNone: true,
      parse: () =>
        parseInstapaperExport({ format: "csv", contentText: instapaperCsv }),
      parseEmpty: () =>
        parseInstapaperExport({
          format: "csv",
          contentText: "URL,Title,Selection,Folder,Timestamp,Tags\n",
        }),
    },
    {
      id: "instapaper-html",
      expectedSourceKind: "instapaper",
      expectHighlights: false,
      expectUnreadNone: true,
      parse: () =>
        parseInstapaperExport({ format: "html", contentText: instapaperHtml }),
      parseEmpty: () =>
        parseInstapaperExport({ format: "html", contentText: "<html></html>" }),
    },
  ];
}

describe("Shared 8-adapter capability test harness (B30/S1)", () => {
  const cases = buildCapabilityMatrix();

  test("[control:b30-adapter-capability-matrix] proves all 8 adapters are deterministic, schema-valid, deduplicated, and preserve ADR 0004 unread invariants", () => {
    const distinctSourceKinds = new Set<string>();
    for (const c of cases) {
      const first = c.parse();
      const second = c.parse();
      expect(first).toEqual(second);
      expect(first.sourceKind).toBe(c.expectedSourceKind);
      expect(SourceKindSchema.safeParse(first.sourceKind).success).toBe(true);
      distinctSourceKinds.add(first.sourceKind);
      expect(first.documents.length).toBeGreaterThan(0);

      let totalHighlights = 0;
      for (const doc of first.documents) {
        expect(doc.title.trim().length).toBeGreaterThan(0);
        if (doc.canonicalUrl !== null) {
          expect(doc.canonicalUrl).toMatch(/^https?:\/\//);
        }
        if (doc.readingStatus === "inbox" || doc.readingStatus === "later") {
          expect(doc.brainStatus).toBe("none");
        }
        const seenHashes = new Set<string>();
        for (const hl of doc.highlights) {
          expect(hl.text.trim().length).toBeGreaterThan(0);
          expect(hl.contentHash.length).toBeGreaterThan(0);
          expect(seenHashes.has(hl.contentHash)).toBe(false);
          seenHashes.add(hl.contentHash);
          totalHighlights += 1;
        }
      }
      if (c.expectHighlights) {
        expect(totalHighlights).toBeGreaterThan(0);
      }
      if (c.expectUnreadNone) {
        expect(
          first.documents.some(
            (d) =>
              (d.readingStatus === "inbox" || d.readingStatus === "later") &&
              d.brainStatus === "none",
          ),
        ).toBe(true);
      }

      const emptyBatch = c.parseEmpty();
      expect(emptyBatch.documents).toHaveLength(0);
    }

    expect(distinctSourceKinds.size).toBe(8);
  });

  test("enforces strict base64, .docx size/ZIP-bomb/path-traversal/XXE guards, and exact Pocket/Instapaper folder status mapping", () => {
    expect(() =>
      parseGooglePlayBooksExport({
        format: "docx",
        contentBase64: "not valid base64!!!",
      }),
    ).toThrow(/base64/i);

    const traversalZip = buildStoredZip([
      {
        name: "../word/document.xml",
        data: Buffer.from("<w:document/>", "utf8"),
      },
    ]).toString("base64");
    expect(() =>
      parseGooglePlayBooksExport({
        format: "docx",
        contentBase64: traversalZip,
      }),
    ).toThrow(/path|unsafe|traversal/i);

    const bombPayload = Buffer.alloc(6 * 1024 * 1024, "A");
    const bombZip = buildStoredZip([
      { name: "word/document.xml", data: bombPayload, compress: true },
    ]).toString("base64");
    expect(() =>
      parseGooglePlayBooksExport({
        format: "docx",
        contentBase64: bombZip,
      }),
    ).toThrow(/limit|exceeds|bomb/i);

    const xxeXml = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "boom">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>`;
    const xxeZip = buildStoredZip([
      { name: "word/document.xml", data: Buffer.from(xxeXml, "utf8") },
    ]).toString("base64");
    expect(() =>
      parseGooglePlayBooksExport({
        format: "docx",
        contentBase64: xxeZip,
      }),
    ).toThrow(/doctype|entity|unsupported/i);

    expect(MAX_GOOGLE_PLAY_BOOKS_DOCX_RAW_BYTES).toBe(15 * 1024 * 1024);

    const instaBatch = parseInstapaperExport({
      format: "csv",
      contentText: `URL,Title,Selection,Folder,Timestamp,Tags
https://example.com/u1,Unread Item,,Unread,1700000200,"[]"
https://example.com/f1,Folder Item,,Research,1700000201,"[""deep""]"
https://example.com/a1,Archived Plain,,Archive,1700000202,"[]"
https://example.com/a2,Archived Highlighted,Great line.,Archive,1700000203,"[]"
javascript:alert(1),XSS,,Unread,1700000204,"[]"`,
    });
    expect(
      instaBatch.documents.map((d) => [
        d.canonicalUrl,
        d.readingStatus,
        d.brainStatus,
      ]),
    ).toEqual([
      ["https://example.com/u1", "inbox", "none"],
      ["https://example.com/f1", "later", "none"],
      ["https://example.com/a1", "archived", "reference"],
      ["https://example.com/a2", "archived", "evergreen"],
    ]);
  });

  test("counts self-closing OOXML tags with attributes without inflating nesting depth", () => {
    const styledRows = Array.from(
      { length: 75 },
      (_, idx) =>
        `<w:tr><w:tc><w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Highlight ${String(idx + 1)}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>${String(idx + 1)}</w:t></w:r></w:p></w:tc></w:tr>`,
    ).join("");
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Notes from "Long Styled Export"</w:t></w:r></w:p>
    <w:p><w:r><w:t>Author Example</w:t></w:r></w:p>
    <w:tbl>${styledRows}</w:tbl>
  </w:body>
</w:document>`;
    const docxBase64 = buildStoredZip([
      {
        name: "word/document.xml",
        data: Buffer.from(xml, "utf8"),
        compress: true,
      },
    ]).toString("base64");
    const batch = parseGooglePlayBooksExport({
      format: "docx",
      contentBase64: docxBase64,
    });
    expect(batch.documents).toHaveLength(1);
    expect(batch.documents[0]?.highlights).toHaveLength(75);

    const deepXml = `${"<w:r>".repeat(70)}deep${"</w:r>".repeat(70)}`;
    const deepZip = buildStoredZip([
      { name: "word/document.xml", data: Buffer.from(deepXml, "utf8") },
    ]).toString("base64");
    expect(() =>
      parseGooglePlayBooksExport({ format: "docx", contentBase64: deepZip }),
    ).toThrow(/nesting depth/i);
  });

  test("validates multi-megabyte strict base64 payloads without regex backtracking exhaustion", () => {
    const largeValid = "A".repeat(16_000_000);
    const decoded = decodeStrictBase64(largeValid);
    expect(decoded.byteLength).toBe(12_000_000);

    expect(() => decodeStrictBase64("ABC")).toThrow(/base64/i);
    expect(() => decodeStrictBase64("AB=A")).toThrow(/base64/i);
    expect(() => decodeStrictBase64("A===")).toThrow(/base64/i);
    expect(() => decodeStrictBase64("AB$D")).toThrow(/base64/i);
  });

  test("preserves Unicode author names in Markdown exports with identical identity to HTML exports", () => {
    const mdSpanish = `# Notes from "One Hundred Years of Solitude"
By Gabriel García Márquez

> Many years later, as he faced the firing squad.
> Page 1`;
    const htmlSpanish = `<!doctype html><html><body>
      <h1>Notes from "One Hundred Years of Solitude"</h1>
      <p>Gabriel García Márquez</p>
      <table><tr><td><p>Many years later, as he faced the firing squad.</p></td><td>Page 1</td></tr></table>
    </body></html>`;

    const mdBatch = parseGooglePlayBooksExport({
      format: "markdown",
      contentText: mdSpanish,
    });
    const htmlBatch = parseGooglePlayBooksExport({
      format: "html",
      contentText: htmlSpanish,
    });
    expect(mdBatch.documents[0]?.author).toBe("Gabriel García Márquez");
    expect(mdBatch.documents[0]?.externalId).toBe(
      htmlBatch.documents[0]?.externalId,
    );
    expect(mdBatch.documents[0]?.highlights[0]?.contentHash).toBe(
      htmlBatch.documents[0]?.highlights[0]?.contentHash,
    );

    const mdJapanese = `# Notes from "Kokoro"
By 夏目漱石

> I always called him Sensei.
> Page 3`;
    const jpBatch = parseGooglePlayBooksExport({
      format: "markdown",
      contentText: mdJapanese,
    });
    expect(jpBatch.documents[0]?.author).toBe("夏目漱石");
  });

  test("decodes DOCX XML entities in a single pass without double-decoding literal entity notation", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Notes from &quot;HTML &amp; XML&quot;</w:t></w:r></w:p>
    <w:p><w:r><w:t>Ada &amp;amp; Co.</w:t></w:r></w:p>
    <w:tbl><w:tr>
      <w:tc><w:p><w:r><w:t>Use &amp;lt; and &amp;#65; for literal entities, and &lt;tag&gt; &amp; &#x41; for decoded text.</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>9</w:t></w:r></w:p></w:tc>
    </w:tr></w:tbl>
  </w:body>
</w:document>`;
    const docxBase64 = buildStoredZip([
      { name: "word/document.xml", data: Buffer.from(xml, "utf8") },
    ]).toString("base64");
    const batch = parseGooglePlayBooksExport({
      format: "docx",
      contentBase64: docxBase64,
    });
    expect(batch.documents[0]?.title).toBe("HTML & XML");
    expect(batch.documents[0]?.author).toBe("Ada &amp; Co.");
    expect(batch.documents[0]?.highlights[0]?.text).toBe(
      "Use &lt; and &#65; for literal entities, and <tag> & A for decoded text.",
    );
  });

  test("parses DOCX XML with 20,000 self-closing paragraphs in linear time without swallowing following highlights", () => {
    const emptySelfClosing = '<w:p w:rsidR="0001"/>'.repeat(20_000);
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Notes from "Sparse Export"</w:t></w:r></w:p>
    <w:p><w:r><w:t>Linear Author</w:t></w:r></w:p>
    ${emptySelfClosing}
    <w:tbl><w:tr>
      <w:tc><w:p/><w:p><w:r><w:t>Surviving highlight after self-closing paragraphs.</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>42</w:t></w:r></w:p></w:tc>
    </w:tr></w:tbl>
    ${'<w:p w:rsidR="0002"/>'.repeat(20_000)}
  </w:body>
</w:document>`;
    const docxBase64 = buildStoredZip([
      {
        name: "word/document.xml",
        data: Buffer.from(xml, "utf8"),
        compress: true,
      },
    ]).toString("base64");
    const started = performance.now();
    const batch = parseGooglePlayBooksExport({
      format: "docx",
      contentBase64: docxBase64,
    });
    const elapsedMs = performance.now() - started;
    expect(batch.documents).toHaveLength(1);
    expect(batch.documents[0]?.highlights[0]?.text).toBe(
      "Surviving highlight after self-closing paragraphs.",
    );
    expect(elapsedMs).toBeLessThan(500);
  });

  test("parses highlight tables in Google Play Books Markdown Notes exports", () => {
    const mdTable = `# Notes from "Table Export Book"
By Ada Lovelace

## Chapter 1: Analytical Engine

| Highlight | Page |
| --- | --- |
| Important passage with escaped \\| pipe.<br>Key margin note<br>January 10, 2026 | [12](https://play.google.com/books/reader?id=abc&pg=GBS.PA12) |
| Second passage in table. | 24 |
`;
    const batch = parseGooglePlayBooksExport({
      format: "markdown",
      contentText: mdTable,
    });
    expect(batch.documents).toHaveLength(1);
    expect(batch.documents[0]?.title).toBe("Table Export Book");
    expect(batch.documents[0]?.author).toBe("Ada Lovelace");
    expect(batch.documents[0]?.highlights).toHaveLength(2);
    expect(batch.documents[0]?.highlights[0]).toMatchObject({
      text: "Important passage with escaped | pipe.",
      note: "Key margin note",
      chapter: "Chapter 1: Analytical Engine",
      locationStart: "Page 12",
    });
    expect(batch.documents[0]?.highlights[1]).toMatchObject({
      text: "Second passage in table.",
      locationStart: "Page 24",
    });
  });

  test("preserves DOCX line breaks and tabs between text runs", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Notes from "Breaks Book"</w:t></w:r></w:p>
    <w:p><w:r><w:t>Author Name</w:t></w:r></w:p>
    <w:tbl><w:tr>
      <w:tc><w:p><w:r><w:t>Hello</w:t><w:br/><w:t>world</w:t><w:tab/><w:t>again</w:t><w:cr/><w:t>done.</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>5</w:t></w:r></w:p></w:tc>
    </w:tr></w:tbl>
  </w:body>
</w:document>`;
    const docxBase64 = buildStoredZip([
      { name: "word/document.xml", data: Buffer.from(xml, "utf8") },
    ]).toString("base64");
    const batch = parseGooglePlayBooksExport({
      format: "docx",
      contentBase64: docxBase64,
    });
    expect(batch.documents[0]?.highlights[0]?.text).toBe(
      "Hello world again done.",
    );
  });

  test("preserves HTML line breaks inside Play Books paragraphs and blockquotes", () => {
    const html = `<!doctype html><html><body>
      <h1>Notes from "HTML Breaks Book"</h1>
      <p>Ada Lovelace</p>
      <table><tr><td><p>Hello<br>world</p></td><td>7</td></tr></table>
      <blockquote>First line<br/>second line</blockquote>
    </body></html>`;
    const batch = parseGooglePlayBooksExport({
      format: "html",
      contentText: html,
    });
    expect(batch.documents[0]?.highlights.map((h) => h.text)).toEqual([
      "Hello world",
      "First line second line",
    ]);
  });

  test("excludes HTML table header rows from imported Play Books highlights", () => {
    const headerOnlyHtml = `<!doctype html><html><body>
      <h1>Notes from "Empty Header Table"</h1>
      <table><thead><tr><th>Highlight</th><th>Page</th></tr></thead><tbody></tbody></table>
    </body></html>`;
    expect(
      parseGooglePlayBooksExport({
        format: "html",
        contentText: headerOnlyHtml,
      }).documents,
    ).toEqual([]);

    const withHeaderHtml = `<!doctype html><html><body>
      <h1>Notes from "Header Plus Body"</h1>
      <table>
        <tr><th>Highlight</th><th>Page</th></tr>
        <tr><td><p>Real imported passage.</p></td><td>19</td></tr>
      </table>
    </body></html>`;
    const batch = parseGooglePlayBooksExport({
      format: "html",
      contentText: withHeaderHtml,
    });
    expect(batch.documents).toHaveLength(1);
    expect(batch.documents[0]?.highlights.map((h) => h.text)).toEqual([
      "Real imported passage.",
    ]);
  });
});
