import { describe, expect, test } from "bun:test";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import {
  extractEmailAttachment,
  extractInboxRecipientFromRecipients,
  extractInboxSlugFromRecipients,
  extractSenderAddress,
  MAX_EMAIL_ATTACHMENT_WIRE_BYTES,
  matchesEmailAllowlist,
  parseInboundNewsletter,
} from "./index";

function buildZipBuffer(
  entries: readonly {
    readonly name: string;
    readonly content: Buffer | string;
    readonly compress?: boolean;
    readonly fakeUncompressedSize?: number;
  }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const method = entry.compress ? 8 : 0;
    const dataBuf = entry.compress ? deflateRawSync(rawBuf) : rawBuf;
    const reportedUncompressed = entry.fakeUncompressedSize ?? rawBuf.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(reportedUncompressed, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(reportedUncompressed, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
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

function buildMinimalPdf(
  lines: readonly string[],
  options?: {
    readonly compress?: boolean;
    readonly title?: string;
    readonly extraPages?: number;
    readonly encrypted?: boolean;
  },
): Buffer {
  const ops = [
    "BT",
    "/F1 12 Tf",
    ...lines.map((line, idx) =>
      idx === 0 ? `(${line}) Tj` : `T* (${line}) Tj`,
    ),
    "ET",
  ].join("\n");
  const rawStream = Buffer.from(ops, "latin1");
  const streamBytes = options?.compress ? deflateSync(rawStream) : rawStream;
  const filterSpec = options?.compress ? "/Filter /FlateDecode " : "";
  const extraPageObjects = Array.from(
    { length: options?.extraPages ?? 0 },
    (_, i) => `${i + 10} 0 obj\n<< /Type /Page >>\nendobj\n`,
  ).join("");
  const encryptDict = options?.encrypted ? "/Encrypt 99 0 R " : "";
  const titleDict = options?.title ? `/Title (${options.title}) ` : "";

  const head = Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R ${encryptDict}${titleDict}>>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Contents 4 0 R >>\nendobj\n${extraPageObjects}4 0 obj\n<< ${filterSpec}/Length ${streamBytes.length} >>\nstream\n`,
    "latin1",
  );
  const tail = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return Buffer.concat([head, streamBytes, tail]);
}

function buildMinimalEpub(
  chapters: readonly { readonly name: string; readonly html: string }[],
): Buffer {
  const manifestItems = chapters
    .map(
      (ch, i) =>
        `<item id="c${i}" href="${ch.name}" media-type="application/xhtml+xml"/>`,
    )
    .join("");
  const spineItems = chapters
    .map((_, i) => `<itemref idref="c${i}"/>`)
    .join("");
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Pocket Systems Handbook</dc:title>
    <dc:creator>Edsger Dijkstra</dc:creator>
  </metadata>
  <manifest>${manifestItems}</manifest>
  <spine>${spineItems}</spine>
</package>`;
  const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  return buildZipBuffer([
    { name: "mimetype", content: "application/epub+zip", compress: false },
    { name: "META-INF/container.xml", content: container, compress: true },
    { name: "OEBPS/content.opf", content: opf, compress: true },
    ...chapters.map((ch) => ({
      name: `OEBPS/${ch.name}`,
      content: ch.html,
      compress: true,
    })),
  ]);
}

describe("B24 +alias parsing, RFC 5322 allowlist, and bounded attachment extraction", () => {
  test("parses inboxSlug+alias cleanly and prevents recipient display-name spoofing [prop:b24-email-project-alias]", () => {
    expect(
      extractInboxRecipientFromRecipients(
        '"Fake fake000001@inbox.almetia.com" <abc2345678+ai-research@inbox.almetia.com>',
      ),
    ).toEqual({
      inboxSlug: "abc2345678",
      projectAlias: "ai-research",
    });

    expect(
      extractInboxRecipientFromRecipients([
        "abc2345678@inbox.almetia.com",
        "abc2345678+Systems-Lab@inbox.almetia.com",
      ]),
    ).toEqual({
      inboxSlug: "abc2345678",
      projectAlias: "systems-lab",
    });

    expect(
      extractInboxSlugFromRecipients("abc2345678+notes@inbox.almetia.com"),
    ).toBe("abc2345678");

    const parsed = parseInboundNewsletter({
      from: "Editor <editor@journal.example.com>",
      to: "abc2345678+reading-list@inbox.almetia.com",
      subject: "Aliased Issue",
      text: "Hello project.",
    });
    expect(parsed.inboxSlug).toBe("abc2345678");
    expect(parsed.projectAlias).toBe("reading-list");
  });

  test("matches empty allowlist as allow-all and blocks RFC 5322 display-name spoofing [prop:b24-email-allowlist]", () => {
    expect(matchesEmailAllowlist("anyone@anywhere.example.com", [])).toBe(true);

    const rules = ["editor@stratechery.com", "@substack.com"];
    expect(
      matchesEmailAllowlist('"Ben Thompson" <Editor@Stratechery.com>', rules),
    ).toBe(true);
    expect(
      matchesEmailAllowlist(
        "Substack Digest (Weekly) <digest@substack.com>",
        rules,
      ),
    ).toBe(true);
    expect(
      matchesEmailAllowlist(
        '"editor@stratechery.com" <attacker@evil.example.com>',
        rules,
      ),
    ).toBe(false);
    expect(
      matchesEmailAllowlist(
        '"<editor@stratechery.com>" <attacker@evil.example.com>',
        rules,
      ),
    ).toBe(false);
    expect(
      matchesEmailAllowlist(
        "Spoof <editor@stratechery.com> <attacker@evil.example.com>",
        rules,
      ),
    ).toBe(false);
    expect(matchesEmailAllowlist("sender@evilsubstack.com", rules)).toBe(false);
    expect(matchesEmailAllowlist("sender@sub.substack.com", rules)).toBe(false);
    expect(extractSenderAddress("malformed <unclosed@example.com")).toBeNull();
  });

  test("extracts HTML, Markdown, plain text, compressed PDF, and EPUB attachments inline [prop:b24-email-attachments]", () => {
    const htmlRes = extractEmailAttachment({
      filename: "essay.html",
      contentType: "text/html",
      bytes: Buffer.from(
        "<html><head><title>Deep Essay</title></head><body><h1>Deep Essay</h1><p>Hello world.</p><script>alert(1)</script></body></html>",
      ),
    });
    expect(htmlRes.ok).toBe(true);
    if (htmlRes.ok) {
      expect(htmlRes.documentKind).toBe("web");
      expect(htmlRes.title).toBe("Deep Essay");
      expect(htmlRes.markdownBody).toContain("Hello world.");
      expect(htmlRes.markdownBody).not.toContain("alert(1)");
    }

    const mdRes = extractEmailAttachment({
      filename: "notes.md",
      contentType: "text/markdown",
      bytes: Buffer.from("# Field Notes\n\nKey takeaway."),
    });
    expect(mdRes.ok).toBe(true);
    if (mdRes.ok) {
      expect(mdRes.title).toBe("notes");
      expect(mdRes.markdownBody).toContain("Key takeaway.");
    }

    const txtRes = extractEmailAttachment({
      filename: "memo.txt",
      contentType: "text/plain",
      bytes: Buffer.from("Line one\r\nLine two"),
    });
    expect(txtRes.ok).toBe(true);
    if (txtRes.ok) {
      expect(txtRes.markdownBody).toBe("Line one\nLine two");
    }

    const pdfBytes = buildMinimalPdf(
      ["Structured Concurrency", "Second paragraph line."],
      { compress: true, title: "Concurrency Paper" },
    );
    const pdfRes = extractEmailAttachment({
      filename: "paper.pdf",
      contentType: "application/pdf",
      bytes: pdfBytes,
    });
    expect(pdfRes.ok).toBe(true);
    if (pdfRes.ok) {
      expect(pdfRes.documentKind).toBe("pdf");
      expect(pdfRes.title).toBe("Concurrency Paper");
      expect(pdfRes.markdownBody).toContain("Structured Concurrency");
      expect(pdfRes.markdownBody).toContain("Second paragraph line.");
    }

    const epubBytes = buildMinimalEpub([
      {
        name: "ch1.xhtml",
        html: "<html><body><h1>Chapter 1</h1><p>First insight.</p></body></html>",
      },
      {
        name: "ch2.xhtml",
        html: "<html><body><h2>Chapter 2</h2><p>Second insight.</p></body></html>",
      },
    ]);
    const epubRes = extractEmailAttachment({
      filename: "handbook.epub",
      contentType: "application/epub+zip",
      bytes: epubBytes,
    });
    expect(epubRes.ok).toBe(true);
    if (epubRes.ok) {
      expect(epubRes.documentKind).toBe("epub");
      expect(epubRes.title).toBe("Pocket Systems Handbook");
      expect(epubRes.author).toBe("Edsger Dijkstra");
      expect(epubRes.markdownBody).toContain("# Chapter 1");
      expect(epubRes.markdownBody).toContain("Second insight.");
    }
  });

  test("rejects oversized files, EPUB path traversal, ZIP bombs, excessive entries, and PDF bombs safely", () => {
    const tooLarge = extractEmailAttachment({
      filename: "huge.txt",
      bytes: new Uint8Array(MAX_EMAIL_ATTACHMENT_WIRE_BYTES + 1),
    });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.code).toBe("too_large");

    const traversalZip = buildZipBuffer([
      { name: "../etc/passwd", content: "root:x:0:0" },
    ]);
    const traversalRes = extractEmailAttachment({
      filename: "evil.epub",
      bytes: traversalZip,
    });
    expect(traversalRes.ok).toBe(false);
    if (!traversalRes.ok) expect(traversalRes.code).toBe("path_traversal");

    const manyEntriesZip = buildZipBuffer(
      Array.from({ length: 505 }, (_, i) => ({
        name: `file-${i}.txt`,
        content: "x",
      })),
    );
    const manyEntriesRes = extractEmailAttachment({
      filename: "many.epub",
      bytes: manyEntriesZip,
    });
    expect(manyEntriesRes.ok).toBe(false);
    if (!manyEntriesRes.ok) expect(manyEntriesRes.code).toBe("bomb_detected");

    const sixMbZeros = Buffer.alloc(6 * 1024 * 1024, 0x41);
    const zipBomb = buildZipBuffer([
      {
        name: "META-INF/container.xml",
        content: sixMbZeros,
        compress: true,
        fakeUncompressedSize: 128,
      },
    ]);
    const bombRes = extractEmailAttachment({
      filename: "bomb.epub",
      bytes: zipBomb,
    });
    expect(bombRes.ok).toBe(false);
    if (!bombRes.ok) expect(bombRes.code).toBe("bomb_detected");

    const manyPagesPdf = buildMinimalPdf(["Hi"], { extraPages: 505 });
    const pdfPagesRes = extractEmailAttachment({
      filename: "huge.pdf",
      bytes: manyPagesPdf,
    });
    expect(pdfPagesRes.ok).toBe(false);
    if (!pdfPagesRes.ok) expect(pdfPagesRes.code).toBe("bomb_detected");

    const encryptedPdf = buildMinimalPdf(["Secret"], { encrypted: true });
    const encryptedRes = extractEmailAttachment({
      filename: "locked.pdf",
      bytes: encryptedPdf,
    });
    expect(encryptedRes.ok).toBe(false);
    if (!encryptedRes.ok) expect(encryptedRes.code).toBe("corrupt");

    const pdfBombPayload = deflateSync(Buffer.alloc(21 * 1024 * 1024, 0x42));
    const pdfBomb = Buffer.concat([
      Buffer.from(
        `%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ${pdfBombPayload.length} >>\nstream\n`,
        "latin1",
      ),
      pdfBombPayload,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const pdfBombRes = extractEmailAttachment({
      filename: "bomb.pdf",
      bytes: pdfBomb,
    });
    expect(pdfBombRes.ok).toBe(false);
    if (!pdfBombRes.ok) expect(pdfBombRes.code).toBe("bomb_detected");
  });

  test("decodes CID PDF text via selected font /ToUnicode CMap and rejects unmapped CID glyph streams", () => {
    const cmapStream = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "2 beginbfchar",
      "<0001> <0048>",
      "<0002> <0069>",
      "endbfchar",
      "2 beginbfrange",
      "<0010> <0012> <0061>",
      "<0020> <0021> [<0021> <003F>]",
      "endbfrange",
      "endcmap",
      "end",
      "end",
    ].join("\n");
    const contentStream =
      "BT /F1 12 Tf <00010002> Tj T* [<001000110012> -200 <00200021>] TJ ET";
    const mappedCidPdf = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(contentStream.length)} >> stream\n${contentStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type0 /BaseFont /CustomCID /Encoding /Identity-H /ToUnicode 6 0 R >> endobj",
        `6 0 obj << /Length ${String(cmapStream.length)} >> stream\n${cmapStream}\nendstream endobj`,
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const mappedRes = extractEmailAttachment({
      filename: "cid-mapped.pdf",
      contentType: "application/pdf",
      bytes: mappedCidPdf,
    });
    expect(mappedRes.ok).toBe(true);
    if (mappedRes.ok) {
      expect(mappedRes.markdownBody).toBe("Hi\nabc !?");
    }

    const unmappedCidPdf = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(contentStream.length)} >> stream\n${contentStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type0 /BaseFont /UnmappedCID /Encoding /Identity-H >> endobj",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );
    const unmappedRes = extractEmailAttachment({
      filename: "cid-unmapped.pdf",
      contentType: "application/pdf",
      bytes: unmappedCidPdf,
    });
    expect(unmappedRes.ok).toBe(false);
    if (!unmappedRes.ok) {
      expect(unmappedRes.code).toBe("unsupported_encoding");
    }
  });

  test("aborts PDF CMap expansion bombs before exceeding the decoded output budget", () => {
    const longTargetHex = "0041".repeat(2048);
    const cmapStream = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "1 beginbfchar",
      `<0001> <${longTargetHex}>`,
      "endbfchar",
      "endcmap",
      "end",
      "end",
    ].join("\n");
    const contentStream = `BT /F1 12 Tf <${"0001".repeat(11_000)}> Tj ET`;
    const cmapBombPdf = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(contentStream.length)} >> stream\n${contentStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type0 /BaseFont /BombCID /Encoding /Identity-H /ToUnicode 6 0 R >> endobj",
        `6 0 obj << /Length ${String(cmapStream.length)} >> stream\n${cmapStream}\nendstream endobj`,
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const res = extractEmailAttachment({
      filename: "cmap-bomb.pdf",
      contentType: "application/pdf",
      bytes: cmapBombPdf,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("bomb_detected");
    }
  });

  test("extracts PDF pages in catalog page-tree order regardless of object serialization order", () => {
    const firstStream = "BT /F1 12 Tf (First page) Tj ET";
    const secondStream = "BT /F1 12 Tf (Second page) Tj ET";
    const thirdStream = "BT /F1 12 Tf (Third page) Tj ET";
    const outOfOrderPdf = Buffer.from(
      [
        "%PDF-1.4",
        `5 0 obj << /Length ${String(secondStream.length)} >> stream\n${secondStream}\nendstream endobj`,
        `7 0 obj << /Length ${String(thirdStream.length)} >> stream\n${thirdStream}\nendstream endobj`,
        `6 0 obj << /Length ${String(firstStream.length)} >> stream\n${firstStream}\nendstream endobj`,
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R 8 0 R] /Count 3 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Contents 6 0 R >> endobj",
        "8 0 obj << /Type /Pages /Parent 2 0 R /Kids [4 0 R 9 0 R] /Count 2 >> endobj",
        "4 0 obj << /Type /Page /Parent 8 0 R /Contents 5 0 R >> endobj",
        "9 0 obj << /Type /Page /Parent 8 0 R /Contents 7 0 R >> endobj",
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const res = extractEmailAttachment({
      filename: "ordered.pdf",
      contentType: "application/pdf",
      bytes: outOfOrderPdf,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.markdownBody).toBe("First page\n\nSecond page\n\nThird page");
    }
  });

  test("rejects deeply nested PDF page trees iteratively without overflowing the call stack", () => {
    const depth = 8_000;
    const parts: string[] = [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    ];
    for (let i = 2; i < depth + 2; i += 1) {
      parts.push(
        `${String(i)} 0 obj << /Type /Pages /Kids [${String(i + 1)} 0 R] /Count 1 >> endobj`,
      );
    }
    const pageObjNum = depth + 2;
    const contentObjNum = depth + 3;
    const stream = "BT /F1 12 Tf (Deep page) Tj ET";
    parts.push(
      `${String(pageObjNum)} 0 obj << /Type /Page /Contents ${String(contentObjNum)} 0 R >> endobj`,
    );
    parts.push(
      `${String(contentObjNum)} 0 obj << /Length ${String(stream.length)} >> stream\n${stream}\nendstream endobj`,
    );
    parts.push("trailer << /Root 1 0 R >>", "%%EOF");

    const res = extractEmailAttachment({
      filename: "deep-tree.pdf",
      contentType: "application/pdf",
      bytes: Buffer.from(parts.join("\n"), "latin1"),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("bomb_detected");
    }
  });

  test("extracts text from invoked PDF Form XObjects in invocation order including Form-only pages", () => {
    const page1Content =
      "BT /F1 12 Tf (Heading) Tj ET\nq 1 0 0 1 0 0 cm /Body Do Q\nBT /F1 12 Tf (Closing note) Tj ET";
    const bodyFormContent = "BT /F2 12 Tf <00010002> Tj ET";
    const bodyCmap = [
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "2 beginbfchar",
      "<0001> <004D00610069006E>",
      "<0002> <00200062006F00640079>",
      "endbfchar",
      "endcmap",
    ].join("\n");
    const page2Content = "q 1 0 0 1 0 0 cm /FormOnly Do Q";
    const formOnlyContent = "q /SubForm Do Q";
    const subFormContent = "BT /F1 12 Tf (Nested form paragraph) Tj ET";

    const formPdf = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R 9 0 R] /Count 2 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /Body 5 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(page1Content.length)} >> stream\n${page1Content}\nendstream endobj`,
        `5 0 obj << /Type /XObject /Subtype /Form /Resources << /Font << /F2 6 0 R >> >> /Length ${String(bodyFormContent.length)} >> stream\n${bodyFormContent}\nendstream endobj`,
        "6 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 7 0 R >> endobj",
        `7 0 obj << /Length ${String(bodyCmap.length)} >> stream\n${bodyCmap}\nendstream endobj`,
        "9 0 obj << /Type /Page /Parent 2 0 R /Resources << /XObject << /FormOnly 11 0 R >> >> /Contents 10 0 R >> endobj",
        `10 0 obj << /Length ${String(page2Content.length)} >> stream\n${page2Content}\nendstream endobj`,
        `11 0 obj << /Type /XObject /Subtype /Form /Resources << /XObject << /SubForm 12 0 R >> >> /Length ${String(formOnlyContent.length)} >> stream\n${formOnlyContent}\nendstream endobj`,
        `12 0 obj << /Type /XObject /Subtype /Form /Length ${String(subFormContent.length)} >> stream\n${subFormContent}\nendstream endobj`,
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const res = extractEmailAttachment({
      filename: "forms.pdf",
      contentType: "application/pdf",
      bytes: formPdf,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.markdownBody).toBe(
        "Heading\nMain body\nClosing note\n\nNested form paragraph",
      );
    }
  });

  test("restores the active PDF font across q and Q graphics-state scopes", () => {
    const cmap1 = [
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "1 beginbfchar",
      "<0001> <004F006E0065>",
      "endbfchar",
      "endcmap",
    ].join("\n");
    const cmap2 = [
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "1 beginbfchar",
      "<0001> <00540077006F>",
      "endbfchar",
      "endcmap",
    ].join("\n");
    const contentStream = [
      "BT /F1 12 Tf <0001> Tj ET",
      "q",
      "BT /F2 12 Tf <0001> Tj ET",
      "Q",
      "BT <0001> Tj ET",
    ].join("\n");
    const pdfBytes = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R /F2 7 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(contentStream.length)} >> stream\n${contentStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >> endobj",
        `6 0 obj << /Length ${String(cmap1.length)} >> stream\n${cmap1}\nendstream endobj`,
        "7 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 8 0 R >> endobj",
        `8 0 obj << /Length ${String(cmap2.length)} >> stream\n${cmap2}\nendstream endobj`,
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const res = extractEmailAttachment({
      filename: "graphics-state-font.pdf",
      contentType: "application/pdf",
      bytes: pdfBytes,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.markdownBody).toBe("One\nTwo\nOne");
    }
  });

  test("extracts EPUBs whose container and OPF documents use explicit XML namespace prefixes", () => {
    const container = `<?xml version="1.0" encoding="UTF-8"?>
<c:container version="1.0" xmlns:c="urn:oasis:names:tc:opendocument:xmlns:container">
  <c:rootfiles>
    <c:rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </c:rootfiles>
</c:container>`;
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf" xmlns:dublin="http://purl.org/dc/elements/1.1/" version="3.0">
  <opf:metadata>
    <dublin:title>Prefixed Handbook</dublin:title>
    <dublin:creator>Ada Lovelace</dublin:creator>
    <other:item xmlns:other="http://other.example/ns" id="c0" href="../etc/passwd" media-type="application/xhtml+xml"/>
  </opf:metadata>
  <opf:manifest>
    <opf:item id="c0" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </opf:manifest>
  <opf:spine>
    <opf:itemref idref="c0"/>
  </opf:spine>
</opf:package>`;
    const prefixedEpub = buildZipBuffer([
      { name: "mimetype", content: "application/epub+zip", compress: false },
      { name: "META-INF/container.xml", content: container, compress: true },
      { name: "OEBPS/content.opf", content: opf, compress: true },
      {
        name: "OEBPS/ch1.xhtml",
        content:
          "<html><body><h1>Prefixed Chapter</h1><p>Namespace aware body.</p></body></html>",
        compress: true,
      },
    ]);

    const res = extractEmailAttachment({
      filename: "prefixed.epub",
      contentType: "application/epub+zip",
      bytes: prefixedEpub,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.title).toBe("Prefixed Handbook");
      expect(res.author).toBe("Ada Lovelace");
      expect(res.markdownBody).toContain("# Prefixed Chapter");
      expect(res.markdownBody).toContain("Namespace aware body.");
    }
  });

  test("carries the active PDF font into Form XObjects without leaking inner font changes back", () => {
    const cmap1 = [
      "begincmap",
      "1 begincodespacerange",
      "<00> <FF>",
      "endcodespacerange",
      "1 beginbfchar",
      "<41> <005A>",
      "endbfchar",
      "endcmap",
    ].join("\n");
    const cmap2 = [
      "begincmap",
      "1 begincodespacerange",
      "<00> <FF>",
      "endcodespacerange",
      "1 beginbfchar",
      "<41> <0058>",
      "endbfchar",
      "endcmap",
    ].join("\n");
    const pageStream = [
      "BT /F1 12 Tf (A) Tj ET",
      "/InheritForm Do",
      "/OverrideForm Do",
      "BT (A) Tj ET",
    ].join("\n");
    const inheritFormStream = "BT (A) Tj ET";
    const overrideFormStream = "BT /F2 12 Tf (A) Tj ET";

    const pdfBytes = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R /F2 7 0 R >> /XObject << /InheritForm 9 0 R /OverrideForm 10 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(pageStream.length)} >> stream\n${pageStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >> endobj",
        `6 0 obj << /Length ${String(cmap1.length)} >> stream\n${cmap1}\nendstream endobj`,
        "7 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 8 0 R >> endobj",
        `8 0 obj << /Length ${String(cmap2.length)} >> stream\n${cmap2}\nendstream endobj`,
        `9 0 obj << /Type /XObject /Subtype /Form /Length ${String(inheritFormStream.length)} >> stream\n${inheritFormStream}\nendstream endobj`,
        `10 0 obj << /Type /XObject /Subtype /Form /Length ${String(overrideFormStream.length)} >> stream\n${overrideFormStream}\nendstream endobj`,
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const res = extractEmailAttachment({
      filename: "form-inherit-font.pdf",
      contentType: "application/pdf",
      bytes: pdfBytes,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.markdownBody).toBe("Z\nZ\nX\nZ");
    }
  });

  test("shares cached PDF font-resource maps across Forms and rejects unshared resource bombs", () => {
    const sharedFontEntries = Array.from(
      { length: 1_000 },
      (_, idx) => `/F${String(idx)} 5 0 R`,
    ).join(" ");
    const pageStream = "BT /F0 12 Tf (Shared resources ok) Tj ET";
    const sharedParts: string[] = [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /Resources 6 0 R /Contents 4 0 R >> endobj",
      `4 0 obj << /Length ${String(pageStream.length)} >> stream\n${pageStream}\nendstream endobj`,
      "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
      `6 0 obj << /Font 7 0 R >> endobj`,
      `7 0 obj << ${sharedFontEntries} >> endobj`,
    ];
    for (let idx = 0; idx < 2_000; idx += 1) {
      sharedParts.push(
        `${String(10 + idx)} 0 obj << /Type /XObject /Subtype /Form /Resources 6 0 R /Length 0 >> stream\n\nendstream endobj`,
      );
    }
    sharedParts.push("trailer << /Root 1 0 R >>", "%%EOF");

    const sharedStart = performance.now();
    const sharedRes = extractEmailAttachment({
      filename: "shared-resources.pdf",
      contentType: "application/pdf",
      bytes: Buffer.from(sharedParts.join("\n"), "latin1"),
    });
    const sharedElapsedMs = performance.now() - sharedStart;
    expect(sharedRes.ok).toBe(true);
    if (sharedRes.ok) {
      expect(sharedRes.markdownBody).toBe("Shared resources ok");
    }
    expect(sharedElapsedMs).toBeLessThan(1_000);

    const inlineFontEntries = Array.from(
      { length: 1_000 },
      (_, idx) => `/F${String(idx)} 5 0 R`,
    ).join(" ");
    const bombPageRefs: string[] = [];
    const bombParts: string[] = [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    ];
    for (let idx = 0; idx < 60; idx += 1) {
      const pageNum = 10 + idx;
      bombPageRefs.push(`${String(pageNum)} 0 R`);
      bombParts.push(
        `${String(pageNum)} 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << ${inlineFontEntries} >> >> /Contents 4 0 R >> endobj`,
      );
    }
    bombParts.splice(
      2,
      0,
      `2 0 obj << /Type /Pages /Kids [${bombPageRefs.join(" ")}] /Count 60 >> endobj`,
      `4 0 obj << /Length ${String(pageStream.length)} >> stream\n${pageStream}\nendstream endobj`,
      "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    );
    bombParts.push("trailer << /Root 1 0 R >>", "%%EOF");

    const bombRes = extractEmailAttachment({
      filename: "inline-resource-bomb.pdf",
      contentType: "application/pdf",
      bytes: Buffer.from(bombParts.join("\n"), "latin1"),
    });
    expect(bombRes.ok).toBe(false);
    if (!bombRes.ok) {
      expect(bombRes.code).toBe("bomb_detected");
    }
  });

  test("enforces an extraction-wide budget across multiple ToUnicode CMap streams", () => {
    const cmapBody = [
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "1 beginbfrange",
      "<0000> <0FFF> <0041>",
      "endbfrange",
      "endcmap",
    ].join("\n");
    const fontRefs: string[] = [];
    const parts: string[] = [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    ];
    for (let idx = 0; idx < 30; idx += 1) {
      const fontObjNum = 10 + idx * 2;
      const cmapObjNum = fontObjNum + 1;
      fontRefs.push(`/F${String(idx)} ${String(fontObjNum)} 0 R`);
      parts.push(
        `${String(fontObjNum)} 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode ${String(cmapObjNum)} 0 R >> endobj`,
      );
      parts.push(
        `${String(cmapObjNum)} 0 obj << /Length ${String(cmapBody.length)} >> stream\n${cmapBody}\nendstream endobj`,
      );
    }
    const contentStream = "BT /F0 12 Tf <0000> Tj ET";
    parts.splice(
      3,
      0,
      `3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << ${fontRefs.join(" ")} >> >> /Contents 4 0 R >> endobj`,
      `4 0 obj << /Length ${String(contentStream.length)} >> stream\n${contentStream}\nendstream endobj`,
    );
    parts.push("trailer << /Root 1 0 R >>", "%%EOF");

    const res = extractEmailAttachment({
      filename: "multi-cmap-bomb.pdf",
      contentType: "application/pdf",
      bytes: Buffer.from(parts.join("\n"), "latin1"),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("bomb_detected");
    }
  });

  test("honors simple-font WinAnsi encodings, /Differences overrides, and rejects unknown custom glyph names", () => {
    const diffStream =
      "BT /F1 12 Tf (ABC) Tj T* /F2 12 Tf (\\223Hello\\224 \\227 \\2005) Tj ET";
    const diffPdf = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R /F2 7 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(diffStream.length)} >> stream\n${diffStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding 6 0 R >> endobj",
        "6 0 obj << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /X /Y /Z] >> endobj",
        "7 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> endobj",
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const diffRes = extractEmailAttachment({
      filename: "winansi-diff.pdf",
      contentType: "application/pdf",
      bytes: diffPdf,
    });
    expect(diffRes.ok).toBe(true);
    if (diffRes.ok) {
      expect(diffRes.markdownBody).toBe(
        "XYZ\n\u201CHello\u201D \u2014 \u20AC5",
      );
    }

    const customStream = "BT /F1 12 Tf (ABC) Tj ET";
    const customPdf = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(customStream.length)} >> stream\n${customStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /g100 /g101 /g102] >> >> endobj",
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const customRes = extractEmailAttachment({
      filename: "custom-glyphs.pdf",
      contentType: "application/pdf",
      bytes: customPdf,
    });
    expect(customRes.ok).toBe(false);
    if (!customRes.ok) {
      expect(customRes.code).toBe("unsupported_encoding");
    }
  });

  test("applies PDF single-quote and double-quote line breaks before showing operand text", () => {
    const stream =
      "BT /F1 12 Tf (First line) Tj (Second line) ' 0 0 (Third line) \" ET";
    const pdfBytes = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(stream.length)} >> stream\n${stream}\nendstream endobj`,
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const res = extractEmailAttachment({
      filename: "quote-ops.pdf",
      contentType: "application/pdf",
      bytes: pdfBytes,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.markdownBody).toBe("First line\nSecond line\nThird line");
    }
  });

  test("decodes text, markdown, and HTML attachments using BOMs or declared charsets and rejects invalid encodings", () => {
    const latin1Res = extractEmailAttachment({
      filename: "resume.txt",
      contentType: "text/plain; charset=iso-8859-1",
      bytes: Buffer.from("R\xe9sum\xe9: caf\xe9", "latin1"),
    });
    expect(latin1Res.ok).toBe(true);
    if (latin1Res.ok) {
      expect(latin1Res.markdownBody).toBe("R\u00e9sum\u00e9: caf\u00e9");
    }

    const utf16LeBytes = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("\u65e5\u672c\u8a9e\u30e1\u30e2", "utf16le"),
    ]);
    const utf16Res = extractEmailAttachment({
      filename: "notes.md",
      contentType: "text/markdown",
      bytes: utf16LeBytes,
    });
    expect(utf16Res.ok).toBe(true);
    if (utf16Res.ok) {
      expect(utf16Res.markdownBody).toBe("\u65e5\u672c\u8a9e\u30e1\u30e2");
    }

    const htmlLatin1Res = extractEmailAttachment({
      filename: "cafe.html",
      contentType: "text/html",
      bytes: Buffer.from(
        '<html><head><meta charset="iso-8859-1"><title>Caf\xe9</title></head><body><p>Caf\xe9 notes</p></body></html>',
        "latin1",
      ),
    });
    expect(htmlLatin1Res.ok).toBe(true);
    if (htmlLatin1Res.ok) {
      expect(htmlLatin1Res.title).toBe("Caf\u00e9");
      expect(htmlLatin1Res.markdownBody).toContain("Caf\u00e9 notes");
    }

    const undeclaredInvalidUtf8 = extractEmailAttachment({
      filename: "broken.txt",
      contentType: "text/plain",
      bytes: Buffer.from("R\xe9sum\xe9", "latin1"),
    });
    expect(undeclaredInvalidUtf8.ok).toBe(false);
    if (!undeclaredInvalidUtf8.ok) {
      expect(undeclaredInvalidUtf8.code).toBe("unsupported_encoding");
    }

    const unknownCharsetRes = extractEmailAttachment({
      filename: "bogus.txt",
      contentType: "text/plain; charset=x-unknown-charset",
      bytes: Buffer.from("hello", "ascii"),
    });
    expect(unknownCharsetRes.ok).toBe(false);
    if (!unknownCharsetRes.ok) {
      expect(unknownCharsetRes.code).toBe("unsupported_encoding");
    }
  });

  test("bounds EPUB XML nesting and namespace expansion while restoring shadowed prefixes", () => {
    const deepOpen = Array.from(
      { length: 200 },
      (_, i) => `<d${i} xmlns:p${i}="urn:test:${i}">`,
    ).join("");
    const deepClose = Array.from(
      { length: 200 },
      (_, i) => `<s/></d${199 - i}>`,
    ).join("");
    const deepContainer = `<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">${deepOpen}<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>${deepClose}</container>`;
    const deepEpub = buildZipBuffer([
      { name: "mimetype", content: "application/epub+zip", compress: false },
      {
        name: "META-INF/container.xml",
        content: deepContainer,
        compress: true,
      },
      {
        name: "OEBPS/content.opf",
        content: `<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c0"/></spine></package>`,
        compress: true,
      },
      {
        name: "OEBPS/c0.xhtml",
        content: "<html><body><p>Deep chapter</p></body></html>",
        compress: true,
      },
    ]);
    const deepRes = extractEmailAttachment({
      filename: "deep-ns.epub",
      contentType: "application/epub+zip",
      bytes: deepEpub,
    });
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) {
      expect(deepRes.code).toBe("bomb_detected");
    }

    const nsFloodAttrs = Array.from(
      { length: 4_500 },
      (_, i) => `xmlns:x${i}="urn:flood:${i}"`,
    ).join(" ");
    const floodOpf = `<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" ${nsFloodAttrs}><manifest><item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c0"/></spine></package>`;
    const floodEpub = buildZipBuffer([
      { name: "mimetype", content: "application/epub+zip", compress: false },
      {
        name: "META-INF/container.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
        compress: true,
      },
      { name: "OEBPS/content.opf", content: floodOpf, compress: true },
      {
        name: "OEBPS/c0.xhtml",
        content: "<html><body><p>Flood chapter</p></body></html>",
        compress: true,
      },
    ]);
    const floodRes = extractEmailAttachment({
      filename: "flood-ns.epub",
      contentType: "application/epub+zip",
      bytes: floodEpub,
    });
    expect(floodRes.ok).toBe(false);
    if (!floodRes.ok) {
      expect(floodRes.code).toBe("bomb_detected");
    }

    const shadowedOpf = `<?xml version="1.0" encoding="UTF-8"?>
<opf:package xmlns:opf="http://www.idpf.org/2007/opf" version="3.0">
  <opf:metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Scoped Prefix Book</dc:title>
    <other xmlns:opf="urn:other:shadow"><opf:item id="ignored" href="bad.xhtml" media-type="application/xhtml+xml"/></other>
  </opf:metadata>
  <opf:manifest><opf:item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/></opf:manifest>
  <opf:spine><opf:itemref idref="c0"/></opf:spine>
</opf:package>`;
    const shadowedEpub = buildZipBuffer([
      { name: "mimetype", content: "application/epub+zip", compress: false },
      {
        name: "META-INF/container.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
        compress: true,
      },
      { name: "OEBPS/content.opf", content: shadowedOpf, compress: true },
      {
        name: "OEBPS/c0.xhtml",
        content: "<html><body><p>Restored scope body</p></body></html>",
        compress: true,
      },
    ]);
    const shadowedRes = extractEmailAttachment({
      filename: "shadowed.epub",
      contentType: "application/epub+zip",
      bytes: shadowedEpub,
    });
    expect(shadowedRes.ok).toBe(true);
    if (shadowedRes.ok) {
      expect(shadowedRes.title).toBe("Scoped Prefix Book");
      expect(shadowedRes.markdownBody).toContain("Restored scope body");
    }
  });

  test("decodes PDF filter chains in declared order and rejects unsupported page stream filters without partial success", () => {
    const headingStream = Buffer.from("BT /F1 12 Tf (Heading) Tj ET", "latin1");
    const bodyPlain = Buffer.from(
      "BT /F1 12 Tf (Main body via chained filters) Tj ET",
      "latin1",
    );
    const bodyHexFlate = Buffer.from(
      `${deflateSync(bodyPlain).toString("hex")}>`,
      "ascii",
    );
    const chainedPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Contents [4 0 R 5 0 R] /Resources << /XObject << /Im1 6 0 R >> >> >>\nendobj\n4 0 obj\n<< /Length ${headingStream.length} >>\nstream\n`,
        "latin1",
      ),
      headingStream,
      Buffer.from(
        `\nendstream\nendobj\n5 0 obj\n<< /Filter [/ASCIIHexDecode /FlateDecode] /Length ${bodyHexFlate.length} >>\nstream\n`,
        "latin1",
      ),
      bodyHexFlate,
      Buffer.from(
        `\nendstream\nendobj\n6 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length 4 >>\nstream\n\xff\xd8\xff\xd9\nendstream\nendobj\n%%EOF\n`,
        "latin1",
      ),
    ]);

    const chainedRes = extractEmailAttachment({
      filename: "chained.pdf",
      contentType: "application/pdf",
      bytes: chainedPdf,
    });
    expect(chainedRes.ok).toBe(true);
    if (chainedRes.ok) {
      expect(chainedRes.markdownBody).toContain("Heading");
      expect(chainedRes.markdownBody).toContain(
        "Main body via chained filters",
      );
    }

    const ascii85Encode = (input: Buffer): string => {
      let out = "";
      for (let i = 0; i < input.length; i += 4) {
        const chunkLen = Math.min(4, input.length - i);
        let value = 0;
        for (let j = 0; j < 4; j += 1) {
          value = value * 256 + (j < chunkLen ? (input[i + j] ?? 0) : 0);
        }
        if (chunkLen === 4 && value === 0) {
          out += "z";
          continue;
        }
        const digits: number[] = [];
        for (let d = 0; d < 5; d += 1) {
          digits.unshift(value % 85);
          value = Math.floor(value / 85);
        }
        for (let d = 0; d < chunkLen + 1; d += 1) {
          out += String.fromCharCode((digits[d] ?? 0) + 33);
        }
      }
      return `${out}~>`;
    };
    const ascii85Stream = Buffer.from(
      ascii85Encode(
        deflateSync(
          Buffer.from("BT /F1 12 Tf (ASCII85 Flate text) Tj ET", "latin1"),
        ),
      ),
      "ascii",
    );
    const ascii85Pdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Filter [/ASCII85Decode /FlateDecode] /Length ${ascii85Stream.length} >>\nstream\n`,
        "latin1",
      ),
      ascii85Stream,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const ascii85Res = extractEmailAttachment({
      filename: "ascii85.pdf",
      contentType: "application/pdf",
      bytes: ascii85Pdf,
    });
    expect(ascii85Res.ok).toBe(true);
    if (ascii85Res.ok) {
      expect(ascii85Res.markdownBody).toBe("ASCII85 Flate text");
    }

    const partialUnsupportedPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Contents [4 0 R 5 0 R] >>\nendobj\n4 0 obj\n<< /Length ${headingStream.length} >>\nstream\n`,
        "latin1",
      ),
      headingStream,
      Buffer.from(
        `\nendstream\nendobj\n5 0 obj\n<< /Filter /LZWDecode /Length 4 >>\nstream\n\x80\x00\x00\x81\nendstream\nendobj\n%%EOF\n`,
        "latin1",
      ),
    ]);
    const unsupportedRes = extractEmailAttachment({
      filename: "unsupported-filter.pdf",
      contentType: "application/pdf",
      bytes: partialUnsupportedPdf,
    });
    expect(unsupportedRes.ok).toBe(false);
    if (!unsupportedRes.ok) {
      expect(unsupportedRes.code).toBe("unsupported_encoding");
    }
  });

  test("resolves large CMap bfranges within the shared budget and rejects ranges exceeding the budget instead of dropping them", () => {
    const largeRangeCmap = [
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "2 beginbfchar",
      "<0001> <0048>",
      "<0002> <0069>",
      "endbfchar",
      "1 beginbfrange",
      "<1000> <2388> <4E00>",
      "endbfrange",
      "endcmap",
    ].join("\n");
    const pageStream = "BT /F1 12 Tf <00010002> Tj T* <10001001> Tj ET";
    const validLargeRangePdf = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(pageStream.length)} >> stream\n${pageStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >> endobj",
        `6 0 obj << /Length ${String(largeRangeCmap.length)} >> stream\n${largeRangeCmap}\nendstream endobj`,
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const largeRangeRes = extractEmailAttachment({
      filename: "cjk-bfrange.pdf",
      contentType: "application/pdf",
      bytes: validLargeRangePdf,
    });
    expect(largeRangeRes.ok).toBe(true);
    if (largeRangeRes.ok) {
      expect(largeRangeRes.markdownBody).toBe("Hi\n\u4e00\u4e01");
    }

    const oversizedRangeCmap = [
      "begincmap",
      "1 begincodespacerange",
      "<000000> <FFFFFF>",
      "endcodespacerange",
      "2 beginbfchar",
      "<000001> <0048>",
      "<000002> <0069>",
      "endbfchar",
      "1 beginbfrange",
      "<010000> <030000> <0041>",
      "endbfrange",
      "endcmap",
    ].join("\n");
    const oversizedPageStream = "BT /F1 12 Tf <000001000002> Tj ET";
    const oversizedPdf = Buffer.from(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj",
        `4 0 obj << /Length ${String(oversizedPageStream.length)} >> stream\n${oversizedPageStream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R >> endobj",
        `6 0 obj << /Length ${String(oversizedRangeCmap.length)} >> stream\n${oversizedRangeCmap}\nendstream endobj`,
        "trailer << /Root 1 0 R >>",
        "%%EOF",
      ].join("\n"),
      "latin1",
    );

    const oversizedRes = extractEmailAttachment({
      filename: "oversized-bfrange.pdf",
      contentType: "application/pdf",
      bytes: oversizedPdf,
    });
    expect(oversizedRes.ok).toBe(false);
    if (!oversizedRes.ok) {
      expect(oversizedRes.code).toBe("bomb_detected");
    }
  });

  test("resolves compressed PDF /ObjStm objects for font decoding and rejects unreadable or oversized object streams", () => {
    const fontBody =
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding 6 0 R >>";
    const encodingBody =
      "<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [65 /X /Y /Z] >>";
    const header = `5 0 6 ${String(fontBody.length + 1)} `;
    const objStmRaw = Buffer.from(
      `${header}${fontBody}\n${encodingBody}`,
      "latin1",
    );
    const objStmCompressed = deflateSync(objStmRaw);
    const pageStream = Buffer.from("BT /F1 12 Tf (ABC) Tj ET", "latin1");

    const pdfBytes = Buffer.concat([
      Buffer.from(
        `%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj\n4 0 obj << /Length ${String(pageStream.length)} >>\nstream\n`,
        "latin1",
      ),
      pageStream,
      Buffer.from(
        `\nendstream\nendobj\n7 0 obj << /Type /ObjStm /N 2 /First ${String(header.length)} /Filter /FlateDecode /Length ${String(objStmCompressed.length)} >>\nstream\n`,
        "latin1",
      ),
      objStmCompressed,
      Buffer.from(
        "\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n",
        "latin1",
      ),
    ]);

    const res = extractEmailAttachment({
      filename: "compressed-font-objstm.pdf",
      contentType: "application/pdf",
      bytes: pdfBytes,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.markdownBody).toBe("XYZ");
    }

    const unreadableObjStmPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj\n4 0 obj << /Length ${String(pageStream.length)} >>\nstream\n`,
        "latin1",
      ),
      pageStream,
      Buffer.from(
        `\nendstream\nendobj\n7 0 obj << /Type /ObjStm /N 1 /First 4 /Filter /LZWDecode /Length 4 >>\nstream\n\x80\x00\x00\x81\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
        "latin1",
      ),
    ]);
    const unreadableRes = extractEmailAttachment({
      filename: "unreadable-objstm.pdf",
      contentType: "application/pdf",
      bytes: unreadableObjStmPdf,
    });
    expect(unreadableRes.ok).toBe(false);
    if (!unreadableRes.ok) {
      expect(unreadableRes.code).toBe("unsupported_encoding");
    }

    const bombObjStmPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Length ${String(pageStream.length)} >>\nstream\n`,
        "latin1",
      ),
      pageStream,
      Buffer.from(
        `\nendstream\nendobj\n7 0 obj << /Type /ObjStm /N 15000 /First 0 /Length 0 >>\nstream\n\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
        "latin1",
      ),
    ]);
    const bombRes = extractEmailAttachment({
      filename: "bomb-objstm.pdf",
      contentType: "application/pdf",
      bytes: bombObjStmPdf,
    });
    expect(bombRes.ok).toBe(false);
    if (!bombRes.ok) {
      expect(bombRes.code).toBe("bomb_detected");
    }
  });

  const makeTestPng = (width = 4, height = 4): Buffer => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(width, 0);
    ihdrData.writeUInt32BE(height, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const idatData = deflateSync(Buffer.alloc(height * (1 + width * 3), 0));
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", idatData),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);
  };

  test("extracts EPUB chapter-relative images into embeddedMedia with encoded placeholders and blocks path traversal [criterion:B07-SOURCES-1]", () => {
    const pngBytes = makeTestPng();
    const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Illustrated Monograph</dc:title></metadata><manifest><item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const xhtml = `<html><body><h1>Chapter 1</h1><p>Diagram below:</p><img src="../images/fig (1).png" alt="Figure 1" /><img src="../../../etc/passwd" alt="Escape" /></body></html>`;
    const epubBytes = buildZipBuffer([
      {
        name: "META-INF/container.xml",
        content: containerXml,
      },
      { name: "OEBPS/content.opf", content: opf },
      { name: "OEBPS/text/ch1.xhtml", content: xhtml },
      { name: "OEBPS/images/fig (1).png", content: pngBytes },
    ]);

    const res = extractEmailAttachment({
      filename: "illustrated.epub",
      contentType: "application/epub+zip",
      bytes: epubBytes,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.embeddedMedia).toHaveLength(1);
    const placeholder = res.embeddedMedia?.[0]?.placeholderUri ?? "";
    expect(placeholder.startsWith("almetia-epub-asset:")).toBe(true);
    expect(placeholder).not.toContain(" ");
    expect(placeholder).not.toContain("(");
    expect(res.markdownBody).toContain(`![Figure 1](${placeholder})`);
    expect(res.markdownBody).not.toContain("etc/passwd");
  });

  test("extracts EPUB chapter-relative images nested inside pre blocks into embeddedMedia", () => {
    const pngBytes = makeTestPng();
    const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Pre Image Monograph</dc:title></metadata><manifest><item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const xhtml = `<html><body><h1>Chapter 1</h1><pre>Output\n<img src="../images/fig (1).png" alt="Figure 1" /></pre></body></html>`;
    const epubBytes = buildZipBuffer([
      { name: "META-INF/container.xml", content: containerXml },
      { name: "OEBPS/content.opf", content: opf },
      { name: "OEBPS/text/ch1.xhtml", content: xhtml },
      { name: "OEBPS/images/fig (1).png", content: pngBytes },
    ]);

    const res = extractEmailAttachment({
      filename: "pre-illustrated.epub",
      contentType: "application/epub+zip",
      bytes: epubBytes,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.embeddedMedia).toHaveLength(1);
    const placeholder = res.embeddedMedia?.[0]?.placeholderUri ?? "";
    expect(res.markdownBody).toContain("Output");
    expect(res.markdownBody).toContain(`![Figure 1](${placeholder})`);
  });

  test("ignores unsupported SVG, corrupt PNG, indexed PNG without PLTE, and 1x1 GIF EPUB srcset placeholders in favor of a valid lazy raster", () => {
    const chartPng = makeTestPng(4, 4);
    const corruptPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const indexedIhdr = Buffer.alloc(13);
    indexedIhdr.writeUInt32BE(4, 0);
    indexedIhdr.writeUInt32BE(4, 4);
    indexedIhdr[8] = 8;
    indexedIhdr[9] = 3;
    const indexedIdat = deflateSync(Buffer.alloc(4 * (1 + 4), 0));
    const makePngChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const missingPltePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makePngChunk("IHDR", indexedIhdr),
      makePngChunk("IDAT", indexedIdat),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    const pixelGif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      "base64",
    );
    const placeholderSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
      "utf8",
    );

    const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Lazy Raster Book</dc:title></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const xhtml = `<html><body><p><img src="pixel.gif" srcset="placeholder.svg .5x" data-srcset="chart.png 2x" alt="Chart" /></p><p><img src="pixel.gif" srcset="corrupt.png .5x" data-lazy-srcset="chart.png 2x" alt="Chart 2" /></p><p><img src="pixel.gif" srcset="chart.png .5x" alt="Chart 3" /></p><p><img srcset="broken-indexed.png 2x" data-srcset="chart.png 2x" alt="Chart 4" /></p></body></html>`;
    const epubBytes = buildZipBuffer([
      { name: "META-INF/container.xml", content: containerXml },
      { name: "OEBPS/content.opf", content: opf },
      { name: "OEBPS/ch1.xhtml", content: xhtml },
      { name: "OEBPS/pixel.gif", content: pixelGif },
      { name: "OEBPS/placeholder.svg", content: placeholderSvg },
      { name: "OEBPS/corrupt.png", content: corruptPng },
      { name: "OEBPS/broken-indexed.png", content: missingPltePng },
      { name: "OEBPS/chart.png", content: chartPng },
    ]);

    const res = extractEmailAttachment({
      filename: "lazy-raster.epub",
      contentType: "application/epub+zip",
      bytes: epubBytes,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.markdownBody).toBe(
      [
        "![Chart](almetia-epub-asset:OEBPS%2Fchart.png)",
        "![Chart 2](almetia-epub-asset:OEBPS%2Fchart.png)",
        "![Chart 3](almetia-epub-asset:OEBPS%2Fchart.png)",
        "![Chart 4](almetia-epub-asset:OEBPS%2Fchart.png)",
      ].join("\n\n"),
    );
    expect(res.embeddedMedia).toHaveLength(1);
    expect(res.embeddedMedia?.[0]?.placeholderUri).toBe(
      "almetia-epub-asset:OEBPS%2Fchart.png",
    );
  });

  test("extracts namespace-prefixed XHTML images in EPUB chapters while ignoring non-XHTML shadowed prefixes", () => {
    const chartPng = makeTestPng(4, 4);
    const otherPng = makeTestPng(6, 6);
    const pixelGif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      "base64",
    );
    const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Prefixed XHTML Book</dc:title></metadata><manifest><item id="ch1" href="chapters/chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const chapter1 = `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:x="http://www.w3.org/1999/xhtml"><head><title>Chart</title></head><body><p>Before <x:img src="../images/chart.png" alt="Chart"/> after.</p><div xmlns=""><img src="../images/other.png" alt="Unbound"/></div></body></html>`;

    const res1 = extractEmailAttachment({
      filename: "prefixed-img.epub",
      contentType: "application/epub+zip",
      bytes: buildZipBuffer([
        { name: "META-INF/container.xml", content: containerXml },
        { name: "OEBPS/content.opf", content: opf },
        { name: "OEBPS/chapters/chapter.xhtml", content: chapter1 },
        { name: "OEBPS/images/chart.png", content: chartPng },
        { name: "OEBPS/images/other.png", content: otherPng },
      ]),
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(res1.markdownBody).toBe(
      "Before ![Chart](almetia-epub-asset:OEBPS%2Fimages%2Fchart.png) after.",
    );
    expect(res1.embeddedMedia).toHaveLength(1);
    expect(res1.embeddedMedia?.[0]?.placeholderUri).toBe(
      "almetia-epub-asset:OEBPS%2Fimages%2Fchart.png",
    );

    const chapter2 = `<x:html xmlns:x="http://www.w3.org/1999/xhtml"><x:body><x:p>A &amp; B <x:picture><x:source srcset="../images/chart.png 2x"/><x:img src="../images/pixel.gif" alt="Picture"/></x:picture></x:p><x:div xmlns:x="http://example.com/other"><x:img src="../images/other.png" alt="Shadowed"/></x:div><x:p>Restored <x:img src="../images/chart.png" alt="Restored"/></x:p></x:body></x:html>`;
    const res2 = extractEmailAttachment({
      filename: "prefixed-picture-shadow.epub",
      contentType: "application/epub+zip",
      bytes: buildZipBuffer([
        { name: "META-INF/container.xml", content: containerXml },
        { name: "OEBPS/content.opf", content: opf },
        { name: "OEBPS/chapters/chapter.xhtml", content: chapter2 },
        { name: "OEBPS/images/chart.png", content: chartPng },
        { name: "OEBPS/images/other.png", content: otherPng },
        { name: "OEBPS/images/pixel.gif", content: pixelGif },
      ]),
    });
    expect(res2.ok).toBe(true);
    if (!res2.ok) return;
    expect(res2.markdownBody).toBe(
      [
        "A & B ![Picture](almetia-epub-asset:OEBPS%2Fimages%2Fchart.png)",
        "Restored ![Restored](almetia-epub-asset:OEBPS%2Fimages%2Fchart.png)",
      ].join("\n\n"),
    );
    expect(res2.embeddedMedia).toHaveLength(1);
    expect(res2.embeddedMedia?.[0]?.placeholderUri).toBe(
      "almetia-epub-asset:OEBPS%2Fimages%2Fchart.png",
    );
  });

  test("extracts images from EPUB XHTML chapters with non-ASCII namespace prefixes", () => {
    const figurePng = makeTestPng(4, 4);
    const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Unicode Prefix Book</dc:title></metadata><manifest><item id="ch1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const chapter = `<é:html xmlns:é="http://www.w3.org/1999/xhtml"><é:head><é:title>É</é:title></é:head><é:body><é:p>Before <é:img src="figure.png" alt="Chart"/> after.</é:p></é:body></é:html>`;

    const res = extractEmailAttachment({
      filename: "unicode-prefix.epub",
      contentType: "application/epub+zip",
      bytes: buildZipBuffer([
        { name: "META-INF/container.xml", content: containerXml },
        { name: "content.opf", content: opf },
        { name: "chapter.xhtml", content: chapter },
        { name: "figure.png", content: figurePng },
      ]),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.markdownBody).toBe(
      "Before ![Chart](almetia-epub-asset:figure.png) after.",
    );
    expect(res.embeddedMedia).toHaveLength(1);
    expect(res.embeddedMedia?.[0]?.placeholderUri).toBe(
      "almetia-epub-asset:figure.png",
    );
  });

  test("decodes EPUB 2 XHTML named entities in image attributes while keeping escaped entities and CDATA literal", () => {
    const cafePng = makeTestPng(4, 4);
    const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB 2 Entities Book</dc:title></metadata><manifest><item id="ch1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const chapter = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Caf&eacute;</title></head><body><p>Before <img src="caf&eacute;.png" alt="Caf&eacute;"/> after.</p><p><img src="caf&#233;.png" alt="Chart&nbsp;2"/></p><p>Literal &amp;nbsp; and <![CDATA[&eacute;]]></p></body></html>`;

    const res = extractEmailAttachment({
      filename: "epub2-entities.epub",
      contentType: "application/epub+zip",
      bytes: buildZipBuffer([
        { name: "META-INF/container.xml", content: containerXml },
        { name: "content.opf", content: opf },
        { name: "chapter.xhtml", content: chapter },
        { name: "café.png", content: cafePng },
      ]),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.markdownBody).toBe(
      [
        "Before ![Café](almetia-epub-asset:caf%C3%A9.png) after.",
        "![Chart 2](almetia-epub-asset:caf%C3%A9.png)",
        "Literal &nbsp; and &eacute;",
      ].join("\n\n"),
    );
    expect(res.embeddedMedia).toHaveLength(1);
    expect(res.embeddedMedia?.[0]?.placeholderUri).toBe(
      "almetia-epub-asset:caf%C3%A9.png",
    );
  });

  test("preserves EPUB 3 epub:switch epub:default fallback prose and archive images while skipping epub:case", () => {
    const formulaPng = makeTestPng(4, 4);
    const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Chemistry</dc:title></metadata><manifest><item id="ch1" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const chapter = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Chemistry</title></head>
<body>
<h1>Caffeine</h1>
<p>The structure of caffeine is shown below.</p>
<epub:switch id="caffeine">
  <epub:case required-namespace="http://www.xml-cml.org/schema">
    <cml:molecule xmlns:cml="http://www.xml-cml.org/schema"/>
    <p>Unsupported CML branch</p>
  </epub:case>
  <epub:default>
    <p>Caffeine is C8H10N4O2, a purine alkaloid.</p>
    <p><img src="formula.png" alt="Formula"/></p>
  </epub:default>
</epub:switch>
<p>It is a stimulant.</p>
</body></html>`;

    const res = extractEmailAttachment({
      filename: "chemistry.epub",
      contentType: "application/epub+zip",
      bytes: buildZipBuffer([
        { name: "META-INF/container.xml", content: containerXml },
        { name: "content.opf", content: opf },
        { name: "chapter.xhtml", content: chapter },
        { name: "formula.png", content: formulaPng },
      ]),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.markdownBody).toContain(
      "Caffeine is C8H10N4O2, a purine alkaloid.",
    );
    expect(res.markdownBody).toContain(
      "![Formula](almetia-epub-asset:formula.png)",
    );
    expect(res.markdownBody).not.toContain("Unsupported CML branch");
    expect(res.embeddedMedia).toHaveLength(1);
  });
});
