import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  convertAppleCoreDataTimestamp,
  extractAppleBooksRowsFromSqlite,
  extractInboxSlugFromRecipients,
  extractKoboRowsFromSqlite,
  parseAppleBooksAnnotations,
  parseInboundNewsletter,
  parseKoboBookmarks,
  parseRankedSrcsetUrls,
  type SqliteReadableDatabase,
} from "./index";

const RowListSchema = z.array(z.record(z.string(), z.unknown()));

function wrapBunSqlite(db: Database): SqliteReadableDatabase {
  return {
    queryAll(sql: string) {
      return RowListSchema.parse(db.query(sql).all());
    },
  };
}

describe("Apple Books connector", () => {
  test("extracts annotations from Apple Books SQLite schemas and deduplicates cleanly", () => {
    const libraryDb = new Database(":memory:");
    libraryDb.exec(`
      CREATE TABLE ZBKLIBRARYASSET (ZASSETID TEXT, ZTITLE TEXT, ZAUTHOR TEXT);
      INSERT INTO ZBKLIBRARYASSET VALUES ('ASSET-1', 'Thinking in Systems', 'Donella H. Meadows');
    `);

    const annotationDb = new Database(":memory:");
    annotationDb.exec(`
      CREATE TABLE ZAEANNOTATION (
        ZANNOTATIONASSETID TEXT,
        ZANNOTATIONSELECTEDTEXT TEXT,
        ZANNOTATIONNOTE TEXT,
        ZFUTUREPROOFING5 TEXT,
        ZANNOTATIONLOCATION TEXT,
        ZANNOTATIONSTYLE INTEGER,
        ZANNOTATIONCREATIONDATE REAL,
        ZANNOTATIONDELETED INTEGER
      );
      INSERT INTO ZAEANNOTATION VALUES (
        'ASSET-1',
        'A system is more than the sum of its parts.',
        'Core leverage point insight',
        'Chapter 1',
        'epubcfi(/6/4!/4/2)',
        3,
        754600000,
        0
      );
      INSERT INTO ZAEANNOTATION VALUES (
        'ASSET-1',
        'A system is more than the sum of its parts.',
        'Duplicate highlight',
        'Chapter 1',
        'epubcfi(/6/4!/4/2)',
        3,
        754600000,
        0
      );
      INSERT INTO ZAEANNOTATION VALUES (
        'ASSET-1',
        'Deleted passage must be ignored.',
        NULL,
        'Chapter 2',
        'epubcfi(/6/6!/4/2)',
        1,
        754600001,
        1
      );
    `);

    const rows = extractAppleBooksRowsFromSqlite(
      wrapBunSqlite(annotationDb),
      wrapBunSqlite(libraryDb),
    );
    const batch = parseAppleBooksAnnotations({ annotations: rows });

    expect(batch.sourceKind).toBe("apple_books");
    expect(batch.documents).toHaveLength(1);
    const book = batch.documents[0];
    expect(book?.title).toBe("Thinking in Systems");
    expect(book?.author).toBe("Donella H. Meadows");
    expect(book?.brainStatus).toBe("evergreen");
    expect(book?.highlights).toHaveLength(1);
    expect(book?.highlights[0]?.color).toBe("yellow");
    expect(book?.highlights[0]?.note).toBe("Core leverage point insight");
    expect(convertAppleCoreDataTimestamp(0)).toBe("2001-01-01T00:00:00.000Z");
  });

  test("preserves optional annotationId from Apple Books JSON and SQLite ZANNOTATIONUUID", () => {
    const batch = parseAppleBooksAnnotations({
      annotations: [
        {
          annotationId: "AB-UUID-1",
          assetId: "ASSET-2",
          title: "The Odyssey",
          author: "Homer",
          selectedText: "Sing in me, Muse.",
          note: "Opening",
        },
      ],
    });
    expect(batch.documents[0]?.highlights[0]?.externalId).toBe(
      "apple_books:AB-UUID-1",
    );

    const libraryDb = new Database(":memory:");
    libraryDb.exec(`
      CREATE TABLE ZBKLIBRARYASSET (ZASSETID TEXT, ZTITLE TEXT, ZAUTHOR TEXT);
      INSERT INTO ZBKLIBRARYASSET VALUES ('ASSET-2', 'The Odyssey', 'Homer');
    `);
    const annotationDb = new Database(":memory:");
    annotationDb.exec(`
      CREATE TABLE ZAEANNOTATION (
        ZANNOTATIONUUID TEXT,
        ZANNOTATIONASSETID TEXT,
        ZANNOTATIONSELECTEDTEXT TEXT,
        ZANNOTATIONNOTE TEXT,
        ZFUTUREPROOFING5 TEXT,
        ZANNOTATIONLOCATION TEXT,
        ZANNOTATIONSTYLE INTEGER,
        ZANNOTATIONCREATIONDATE REAL,
        ZANNOTATIONDELETED INTEGER
      );
      INSERT INTO ZAEANNOTATION VALUES (
        'SQLITE-AB-99', 'ASSET-2', 'Many turns.', NULL, 'Book 1', 'loc1', 3, 754600000, 0
      );
    `);
    const rows = extractAppleBooksRowsFromSqlite(
      wrapBunSqlite(annotationDb),
      wrapBunSqlite(libraryDb),
    );
    expect(rows[0]?.annotationId).toBe("SQLITE-AB-99");
  });
});

describe("Kobo connector", () => {
  test("extracts non-hidden bookmarks from KoboReader.sqlite schema", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE content (ContentID TEXT, Title TEXT, Attribution TEXT);
      CREATE TABLE Bookmark (
        VolumeID TEXT,
        ContentID TEXT,
        Text TEXT,
        Annotation TEXT,
        StartContainerPath TEXT,
        Color INTEGER,
        DateCreated TEXT,
        Hidden TEXT
      );
      INSERT INTO content VALUES ('file:///mnt/onboard/epubs/ddia.epub', 'Designing Data-Intensive Applications', 'Martin Kleppmann');
      INSERT INTO content VALUES ('ch-05', 'Replication', NULL);
      INSERT INTO Bookmark VALUES (
        'file:///mnt/onboard/epubs/ddia.epub',
        'ch-05',
        'Read-after-write consistency guarantees users see their own updates.',
        'Important for offline SQLite sync',
        'span#kobo.12.3',
        2,
        '2026-11-28T10:00:00Z',
        'false'
      );
      INSERT INTO Bookmark VALUES (
        'file:///mnt/onboard/epubs/ddia.epub',
        'ch-05',
        'Hidden bookmark should be skipped.',
        NULL,
        'span#kobo.99.1',
        0,
        '2026-11-28T10:05:00Z',
        'true'
      );
    `);

    const rows = extractKoboRowsFromSqlite(wrapBunSqlite(db));
    const batch = parseKoboBookmarks({ bookmarks: rows });

    expect(batch.sourceKind).toBe("kobo");
    expect(batch.documents).toHaveLength(1);
    const book = batch.documents[0];
    expect(book?.title).toBe("Designing Data-Intensive Applications");
    expect(book?.author).toBe("Martin Kleppmann");
    expect(book?.highlights).toHaveLength(1);
    expect(book?.highlights[0]?.color).toBe("blue");
    expect(book?.highlights[0]?.chapter).toBe("Replication");
  });

  test("preserves optional bookmarkId from Kobo JSON and SQLite BookmarkID", () => {
    const batch = parseKoboBookmarks({
      bookmarks: [
        {
          bookmarkId: "KOBO-BM-1",
          volumeId: "vol-1",
          title: "DDIA",
          author: "Martin Kleppmann",
          text: "Replication improves availability.",
        },
      ],
    });
    expect(batch.documents[0]?.highlights[0]?.externalId).toBe(
      "kobo:KOBO-BM-1",
    );

    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE content (ContentID TEXT, Title TEXT, Attribution TEXT);
      CREATE TABLE Bookmark (
        BookmarkID TEXT,
        VolumeID TEXT,
        ContentID TEXT,
        Text TEXT,
        Annotation TEXT,
        StartContainerPath TEXT,
        Color INTEGER,
        DateCreated TEXT,
        Hidden TEXT
      );
      INSERT INTO content VALUES ('vol-2', 'DDIA', 'Martin Kleppmann');
      INSERT INTO Bookmark VALUES (
        'KOBO-SQL-42', 'vol-2', 'ch-1', 'Consensus matters.', NULL, 'loc', 0, '2026-11-28T10:00:00Z', 'false'
      );
    `);
    const rows = extractKoboRowsFromSqlite(wrapBunSqlite(db));
    expect(rows[0]?.bookmarkId).toBe("KOBO-SQL-42");
  });
});

describe("Inbound newsletter connector", () => {
  test("extracts inboxSlug, strips tracking pixels, and defaults to inbox/none (ADR 0004)", () => {
    const parsed = parseInboundNewsletter({
      from: '"Stratechery Daily" <ben@stratechery.com>',
      to: ["Almetia Inbox <k7m9p2q4x8@mail.almetia.com>"],
      subject: "AI Agents and Knowledge Synthesis",
      html: `
        <html><body>
          <style>.hidden { display: none; }</style>
          <h1>AI Agents and Knowledge Synthesis</h1>
          <p>Personal archives compound when highlights resurface in context.</p>
          <blockquote>Good curation beats infinite bookmarking.</blockquote>
          <img width="1" height="1" src="https://track.example/pixel.gif" />
        </body></html>
      `,
      messageId: "<msg-001@stratechery.com>",
    });

    expect(parsed.inboxSlug).toBe("k7m9p2q4x8");
    expect(extractInboxSlugFromRecipients("abc1234567@inbox.almetia.com")).toBe(
      "abc1234567",
    );
    expect(parsed.batch.sourceKind).toBe("newsletter");
    const doc = parsed.batch.documents[0];
    expect(doc?.kind).toBe("newsletter");
    expect(doc?.author).toBe("Stratechery Daily");
    expect(doc?.readingStatus).toBe("inbox");
    expect(doc?.brainStatus).toBe("none");
    expect(doc?.htmlContent).toContain("# AI Agents and Knowledge Synthesis");
    expect(doc?.htmlContent).toContain(
      "> Good curation beats infinite bookmarking.",
    );
    expect(doc?.htmlContent).not.toContain("pixel.gif");
  });

  test("preserves paragraphs after an unclosed raw-text tag in HTML newsletters while removing closed script payloads", () => {
    const unclosedScript = parseInboundNewsletter({
      from: "Frontend Weekly <fe@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Unclosed Script Mention",
      html: "<p>Intro mentions <script> before closing.</p><p>Second paragraph survives.</p>",
      messageId: "<msg-unclosed-script@example.com>",
    });
    expect(unclosedScript.markdownBody).toBe(
      "Intro mentions before closing.\n\nSecond paragraph survives.",
    );
    expect(unclosedScript.markdownBody).not.toContain("<script");

    const unclosedStyle = parseInboundNewsletter({
      from: "Frontend Weekly <fe@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Unclosed Style Mention",
      html: "<p>Intro mentions <style> inline.</p><p>After style survives.</p>",
      messageId: "<msg-unclosed-style@example.com>",
    });
    expect(unclosedStyle.markdownBody).toBe(
      "Intro mentions inline.\n\nAfter style survives.",
    );
    expect(unclosedStyle.markdownBody).not.toContain("<style");

    const closedScript = parseInboundNewsletter({
      from: "Frontend Weekly <fe@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Closed Script Payload",
      html: "<p>Safe opening.</p><script>alert(1)</script><p>Safe closing.</p>",
      messageId: "<msg-closed-script@example.com>",
    });
    expect(closedScript.markdownBody).toBe("Safe opening.\n\nSafe closing.");
    expect(closedScript.markdownBody).not.toContain("alert(1)");
    expect(closedScript.markdownBody).not.toContain("<script");
    expect(closedScript.batch.documents[0]?.contentFormat).toBe("text");

    const plainText = parseInboundNewsletter({
      from: "Plain Weekly <plain@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Plain Text Script Mention",
      text: 'Use <script>example</script>.\n\nMention <img src="x" onerror="alert(1)"> here.',
      messageId: "<msg-plain-text@example.com>",
    });
    expect(plainText.markdownBody).toBe(
      'Use <script>example</script>.\n\nMention <img src="x" onerror="alert(1)"> here.',
    );
    expect(plainText.batch.documents[0]?.contentFormat).toBe("text");
  });

  test("preserves paragraphs after a closed style block and unclosed script tag when earlier prose contains İ", () => {
    const parsed = parseInboundNewsletter({
      from: "Global Dispatch <dispatch@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Istanbul Style Script Scanner",
      html: "<p>İstanbul</p><style>p{color:red}</style><script><p>Second paragraph.</p>",
      messageId: "<msg-istanbul-style-script@example.com>",
    });
    expect(parsed.markdownBody).toBe("İstanbul\n\nSecond paragraph.");
    expect(parsed.markdownBody).not.toContain("<script");
    expect(parsed.markdownBody).not.toContain("color:red");

    const parsedInsideStyle = parseInboundNewsletter({
      from: "Global Dispatch <dispatch@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Istanbul Inside Style Tag",
      html: "<p>İstanbul</p><style>/* İstanbul */</STYLE><script><p>Second paragraph.</p>",
      messageId: "<msg-istanbul-inside-style@example.com>",
    });
    expect(parsedInsideStyle.markdownBody).toBe(
      "İstanbul\n\nSecond paragraph.",
    );
    expect(parsedInsideStyle.markdownBody).not.toContain("<script");
  });

  test("extracts largest raster candidate from picture, srcset, and lazy data-src attributes while preserving rawHtml [criterion:B07-SOURCES-1]", () => {
    const html = [
      "<article>",
      '<picture><source type="image/svg+xml" srcset="https://cdn.example/icon.svg" /><source type="image/webp" srcset="https://cdn.example/hero-400.webp 400w, https://cdn.example/hero-1200.webp 1200w" /><img src="https://cdn.example/fallback.jpg" alt="Hero" /></picture>',
      '<p><img data-src="https://cdn.example/lazy.png" alt="Lazy Chart" /></p>',
      '<p><img srcset="https://cdn.example/sm.png 1x, https://cdn.example/hi.png 2x" src="https://cdn.example/sm.png" alt="Retina" /></p>',
      "</article>",
    ].join("\n");
    const parsed = parseInboundNewsletter({
      from: "Visual Dispatch <visual@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Picture and Srcset Support",
      html,
      messageId: "<msg-picture-srcset@example.com>",
    });
    expect(parsed.rawHtml).toBe(html);
    expect(parsed.markdownBody).toContain(
      "![Hero](https://cdn.example/hero-1200.webp)",
    );
    expect(parsed.markdownBody).toContain(
      "![Lazy Chart](https://cdn.example/lazy.png)",
    );
    expect(parsed.markdownBody).toContain(
      "![Retina](https://cdn.example/hi.png)",
    );
    expect(parsed.markdownBody).not.toContain("icon.svg");
  });

  test("falls back from unresolvable or unsafe picture source srcset to valid img src", () => {
    const html = [
      '<picture><source srcset="javascript:alert(1) 2x" /><img src="https://cdn.example/safe-fallback.png" alt="Safe Hero" /></picture>',
      '<picture><source srcset="/relative-only.webp 2x" /><img src="https://cdn.example/abs-fallback.jpg" alt="Abs Hero" /></picture>',
      '<p><img srcset="/relative-only.png 2x" data-src="https://cdn.example/lazy-fallback.png" alt="Lazy Hero" /></p>',
    ].join("\n");
    const parsed = parseInboundNewsletter({
      from: "Visual Dispatch <visual@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Picture Fallback Order",
      html,
      messageId: "<msg-picture-fallback@example.com>",
    });
    expect(parsed.markdownBody).toContain(
      "![Safe Hero](https://cdn.example/safe-fallback.png)",
    );
    expect(parsed.markdownBody).toContain(
      "![Abs Hero](https://cdn.example/abs-fallback.jpg)",
    );
    expect(parsed.markdownBody).toContain(
      "![Lazy Hero](https://cdn.example/lazy-fallback.png)",
    );
  });

  test("preserves commas inside srcset URLs and parses scientific-notation density descriptors", () => {
    const html = [
      '<p><img src="https://cdn.example/fallback.jpg" srcset="https://res.cloudinary.com/demo/image/upload/w_500,h_500/sample.jpg 2x, https://res.cloudinary.com/demo/image/upload/w_200,h_200/sample.jpg 1x" alt="Cloudinary" /></p>',
      '<p><img srcset="https://cdn.example/one.png 1x, https://cdn.example/two.png 2e0x" alt="Sci Density" /></p>',
    ].join("\n");
    const parsed = parseInboundNewsletter({
      from: "Visual Dispatch <visual@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Comma and Sci Srcset",
      html,
      messageId: "<msg-comma-sci-srcset@example.com>",
    });
    expect(parsed.markdownBody).toContain(
      "![Cloudinary](https://res.cloudinary.com/demo/image/upload/w_500,h_500/sample.jpg)",
    );
    expect(parsed.markdownBody).toContain(
      "![Sci Density](https://cdn.example/two.png)",
    );
  });

  test("discards invalid WHATWG srcset candidates, accepts valid .5x/0x/w+h densities, and falls back to working img src", () => {
    expect(
      parseRankedSrcsetUrls("https://images.example.test/missing.png 4x 640w"),
    ).toEqual([]);
    expect(
      parseRankedSrcsetUrls("https://images.example.test/figure.png .5x"),
    ).toEqual(["https://images.example.test/figure.png"]);
    expect(
      parseRankedSrcsetUrls("https://images.example.test/sci-dot.png .5e+1x"),
    ).toEqual(["https://images.example.test/sci-dot.png"]);
    expect(
      parseRankedSrcsetUrls(
        "https://images.example.test/zero.png 0x, https://images.example.test/negzero.png -0x",
      ),
    ).toEqual([
      "https://images.example.test/zero.png",
      "https://images.example.test/negzero.png",
    ]);
    expect(
      parseRankedSrcsetUrls(
        [
          "https://images.example.test/a.png 0w",
          "https://images.example.test/b.png -2x",
          "https://images.example.test/c.png -.5x",
          "https://images.example.test/d.png 2X",
          "https://images.example.test/e.png 640W",
          "https://images.example.test/f.png 480h",
          "https://images.example.test/g.png 2.x",
          "https://images.example.test/g2.png .x",
          "https://images.example.test/g3.png +2x",
          "https://images.example.test/h.png 640w 640w",
          "https://images.example.test/i.png 2x 1x",
          "https://images.example.test/j.png ((foo,bar) 2x",
          "https://images.example.test/valid-wh.png 640w 480h",
        ].join(", "),
      ),
    ).toEqual(["https://images.example.test/valid-wh.png"]);

    expect(
      parseRankedSrcsetUrls(
        "https://images.example.test/missing.png .5x",
        "https://images.example.test/real.png",
      ),
    ).toEqual([
      "https://images.example.test/real.png",
      "https://images.example.test/missing.png",
    ]);
    expect(
      parseRankedSrcsetUrls(
        "https://images.example.test/missing.png 0x",
        "https://images.example.test/real.png",
      ),
    ).toEqual([
      "https://images.example.test/real.png",
      "https://images.example.test/missing.png",
    ]);

    const parsed = parseInboundNewsletter({
      from: "Visual Dispatch <visual@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Invalid Srcset Fallback",
      html: [
        '<p><img src="https://images.example.test/real.png" srcset="https://images.example.test/missing.png 4x 640w" alt="Figure"></p>',
        '<p><img srcset="https://images.example.test/half.png .5x" alt="Half"></p>',
        '<p><img src="https://images.example.test/real-half.png" srcset="https://images.example.test/missing.png .5x" alt="Default Over Half"></p>',
        '<p><img src="https://images.example.test/real-zero.png" srcset="https://images.example.test/missing.png 0x" alt="Default Over Zero"></p>',
        '<p><img src="https://images.example.test/placeholder.png" data-srcset="https://images.example.test/lazy-half.png .5x" alt="Lazy Data Srcset"></p>',
        '<p><img src="https://images.example.test/placeholder.png" data-lazy-srcset="https://images.example.test/lazy-half-2.png .5x" alt="Lazy Srcset"></p>',
        '<p><img src="https://images.example.test/pixel.gif" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7 .5x" data-srcset="https://images.example.test/lazy-after-data-1.png .5x" alt="Data Placeholder 1"></p>',
        '<p><img src="https://images.example.test/pixel.gif" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7 .5x" data-lazy-srcset="https://images.example.test/lazy-after-data-2.png .5x" alt="Data Placeholder 2"></p>',
        '<p><img src="https://images.example.test/pixel.gif" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7 1x, https://images.example.test/real-over-data-1x.png .5x" alt="Explicit Data 1x"></p>',
        '<p><img src="https://images.example.test/pixel.gif" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7 640w, https://images.example.test/real-over-data-w.png .5x" alt="Explicit Data Width"></p>',
        '<p>Before <img srcset="cid:missing@example.test 2x" alt="Visible chart"> after</p>',
      ].join("\n"),
      messageId: "<msg-invalid-srcset-fallback@example.com>",
    });
    expect(parsed.markdownBody).toBe(
      [
        "![Figure](https://images.example.test/real.png)",
        "![Half](https://images.example.test/half.png)",
        "![Default Over Half](https://images.example.test/real-half.png)",
        "![Default Over Zero](https://images.example.test/real-zero.png)",
        "![Lazy Data Srcset](https://images.example.test/lazy-half.png)",
        "![Lazy Srcset](https://images.example.test/lazy-half-2.png)",
        "![Data Placeholder 1](https://images.example.test/lazy-after-data-1.png)",
        "![Data Placeholder 2](https://images.example.test/lazy-after-data-2.png)",
        "![Explicit Data 1x](https://images.example.test/real-over-data-1x.png)",
        "![Explicit Data Width](https://images.example.test/real-over-data-w.png)",
        "Before Visible chart after",
      ].join("\n\n"),
    );
  });

  test("preserves img elements nested inside pre blocks during newsletter HTML conversion", () => {
    const parsed = parseInboundNewsletter({
      from: "Visual Dispatch <visual@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Pre Image Test",
      html: '<pre>Output\n<img src="https://example.com/a.png" alt="Figure"></pre>',
      messageId: "<msg-pre-img@example.com>",
    });
    expect(parsed.markdownBody).toContain("Output");
    expect(parsed.markdownBody).toContain(
      "![Figure](https://example.com/a.png)",
    );
  });

  test("resolves relative newsletter images against canonicalUrl when no attachments are present", () => {
    const parsed = parseInboundNewsletter({
      from: "Weekly Digest <weekly@example.com>",
      to: "k7m9p2q4x8@inbox.almetia.com",
      subject: "Relative Image Issue",
      canonicalUrl: "https://example.com/issues/weekly",
      html: '<p>Intro <img src="fig.png" alt="Figure"></p>',
      messageId: "<msg-relative-img@example.com>",
    });
    expect(parsed.markdownBody).toBe(
      "Intro ![Figure](https://example.com/issues/fig.png)",
    );
  });

  test("preserves legacy fallback externalId hash for Message-ID-less HTML newsletters with tildes, brackets, backticks, and angle brackets", () => {
    const approx = parseInboundNewsletter({
      from: "sender@example.test",
      to: "0123456789@inbox.almetia.com",
      subject: "Issue",
      html: "<p>Approx. ~5 min</p>",
    });
    expect(approx.batch.documents[0]?.externalId).toBe(
      "newsletter:5505074170f535fe26de239a",
    );

    const punctuation = parseInboundNewsletter({
      from: "sender@example.test",
      to: "0123456789@inbox.almetia.com",
      subject: "Punctuation",
      html: '<p>&gt; [Tag] &#96;code&#96; !<a href="https://example.test/p.png">A</a> <img src="https://example.test/i.png" alt="C:&#92;"></p>',
    });
    const expectedLegacyIdentity =
      "> [Tag] `code` ![A](https://example.test/p.png) ![C:\\](https://example.test/i.png)";
    const expectedHash = createHash("sha256")
      .update(
        `sender@example.test\0Punctuation\0${expectedLegacyIdentity.slice(0, 500)}`,
        "utf8",
      )
      .digest("hex")
      .slice(0, 24);
    expect(punctuation.batch.documents[0]?.externalId).toBe(
      `newsletter:${expectedHash}`,
    );
  });
});
