import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import { parseInboundNewsletter } from "@almetia/connectors";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import {
  buildEmailImportBatchWithAttachments,
  downloadAttachmentBytesGuarded,
  mergeResendEmailAttachments,
  parseResendEmailAttachmentList,
} from "./email";
import { BlockedTarget, FetchFailed } from "./extract";

function buildMinimalPdf(text: string): Uint8Array {
  const escaped = text.replace(/([()\\])/g, "\\$1");
  const stream = `BT /F1 12 Tf (${escaped}) Tj ET`;
  const pdf = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj",
    `4 0 obj << /Length ${String(stream.length)} >> stream\n${stream}\nendstream endobj`,
    "%%EOF",
  ].join("\n");
  return new Uint8Array(Buffer.from(pdf, "utf8"));
}

function buildMinimalZip(
  entries: readonly { name: string; data: Uint8Array }[],
): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, compressed);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, centralBuf, eocd]));
}

function buildMinimalEpub(title: string, bodyText: string): Uint8Array {
  const containerXml = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>Ada Lovelace</dc:creator></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
  const xhtml = `<html><body><h1>${title}</h1><p>${bodyText}</p></body></html>`;
  return buildMinimalZip([
    { name: "META-INF/container.xml", data: Buffer.from(containerXml, "utf8") },
    { name: "OEBPS/content.opf", data: Buffer.from(opf, "utf8") },
    { name: "OEBPS/ch1.xhtml", data: Buffer.from(xhtml, "utf8") },
  ]);
}

describe("@almetia/domain-ingestion email attachments", () => {
  test("downloadAttachmentBytesGuarded rejects http:, private/loopback targets, and metadata IPs [criterion:B24-ATTACH-1]", async () => {
    await expect(
      downloadAttachmentBytesGuarded("http://example.com/report.pdf"),
    ).rejects.toThrow();

    await expect(
      downloadAttachmentBytesGuarded("https://127.0.0.1/secret.pdf"),
    ).rejects.toThrow();

    await expect(
      downloadAttachmentBytesGuarded(
        "https://169.254.169.254/latest/meta-data",
      ),
    ).rejects.toThrow();

    await expect(
      downloadAttachmentBytesGuarded("https://10.0.0.1/internal.pdf"),
    ).rejects.toThrow();
  });

  test("parseResendEmailAttachmentList parses both raw arrays and Resend { data } envelopes", () => {
    const parsed = parseResendEmailAttachmentList({
      data: [
        {
          id: "att_1",
          filename: "brief.pdf",
          content_type: "application/pdf",
          download_url: "https://cdn.example.com/brief.pdf",
        },
        { id: "att_bad", filename: "" },
      ],
    });
    expect(parsed).toEqual([
      {
        id: "att_1",
        filename: "brief.pdf",
        content_type: "application/pdf",
        download_url: "https://cdn.example.com/brief.pdf",
        content: null,
      },
    ]);
  });

  test("buildEmailImportBatchWithAttachments extracts PDF, EPUB, and Markdown while isolating corrupt/unsupported attachments and omitting empty parent body", async () => {
    const parsedWithBody = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678+research@inbox.almetia.com"],
      subject: "Quarterly Packet",
      text: "Please review the attached reports.",
      messageId: "<packet-1@trusted.example>",
    });

    const pdfBytes = buildMinimalPdf("Quarterly margins expanded 14 percent.");
    const epubBytes = buildMinimalEpub(
      "Systems Monograph",
      "Deep modules hide complexity behind simple interfaces.",
    );

    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedWithBody,
      emailKey: "email_packet_1",
      attachments: [
        {
          id: "a1",
          filename: "margins.pdf",
          content_type: "application/pdf",
          download_url: "https://files.example.com/margins.pdf",
        },
        {
          id: "a2",
          filename: "monograph.epub",
          content_type: "application/epub+zip",
          download_url: "https://files.example.com/monograph.epub",
        },
        {
          id: "a3",
          filename: "notes.md",
          content_type: "text/markdown",
          content: Buffer.from(
            "# Field Notes\n\nObserved stable latency.",
            "utf8",
          ).toString("base64"),
        },
        {
          id: "a4",
          filename: "logo.png",
          content_type: "image/png",
          download_url: "https://files.example.com/logo.png",
        },
        {
          id: "a5",
          filename: "broken.pdf",
          content_type: "application/pdf",
          download_url: "https://files.example.com/broken.pdf",
        },
      ],
      downloadBytes: async (url) => {
        if (url.endsWith("margins.pdf")) return pdfBytes;
        if (url.endsWith("monograph.epub")) return epubBytes;
        if (url.endsWith("broken.pdf"))
          return new Uint8Array(Buffer.from("not-a-pdf"));
        throw new Error(`Unexpected download ${url}`);
      },
    });

    expect(built.attachmentsExtracted).toBe(3);
    expect(built.attachmentsSkipped).toBe(2);
    expect(built.batch.documents.map((d) => d.kind)).toEqual([
      "newsletter",
      "pdf",
      "epub",
      "web",
    ]);
    expect(built.batch.documents[1]?.htmlContent).toContain(
      "Quarterly margins expanded 14 percent.",
    );
    expect(built.batch.documents[2]?.title).toBe("Systems Monograph");
    expect(built.batch.documents[2]?.author).toBe("Ada Lovelace");

    const parsedEmptyBody = parseInboundNewsletter({
      from: "reader@trusted.example",
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Attachment Only",
      text: "",
      html: null,
      messageId: "<attach-only@trusted.example>",
    });
    const builtEmptyParent = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedEmptyBody,
      emailKey: "email_attach_only",
      attachments: [
        {
          id: "a1",
          filename: "brief.txt",
          content_type: "text/plain",
          content: Buffer.from("Standalone plain text memo.", "utf8").toString(
            "base64",
          ),
        },
      ],
    });
    expect(builtEmptyParent.attachmentsExtracted).toBe(1);
    expect(builtEmptyParent.batch.documents).toHaveLength(1);
    expect(builtEmptyParent.batch.documents[0]?.kind).toBe("web");
    expect(builtEmptyParent.batch.documents[0]?.htmlContent).toBe(
      "Standalone plain text memo.",
    );
  });

  test("rethrows transient attachment download failures while skipping permanent blocked or 4xx failures", async () => {
    const parsed = parseInboundNewsletter({
      from: "reader@trusted.example",
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Transient Download Test",
      text: "Parent body.",
      messageId: "<transient-dl-1@trusted.example>",
    });

    await expect(
      buildEmailImportBatchWithAttachments({
        parsedNewsletter: parsed,
        emailKey: "email_transient_503",
        attachments: [
          {
            id: "a1",
            filename: "brief.pdf",
            content_type: "application/pdf",
            download_url: "https://files.example.com/brief.pdf",
          },
        ],
        downloadBytes: async () => {
          throw new FetchFailed({
            url: "https://files.example.com/brief.pdf",
            code: "http_error",
            reason: "HTTP 503",
            retryable: true,
          });
        },
      }),
    ).rejects.toThrow(/503/);

    const permanentSkipped = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "email_permanent_skip",
      attachments: [
        {
          id: "a1",
          filename: "blocked.pdf",
          content_type: "application/pdf",
          download_url: "https://127.0.0.1/blocked.pdf",
        },
        {
          id: "a2",
          filename: "missing.pdf",
          content_type: "application/pdf",
          download_url: "https://files.example.com/missing.pdf",
        },
      ],
      downloadBytes: async (url) => {
        if (url.includes("blocked")) {
          throw new BlockedTarget({
            url,
            code: "blocked_target",
            reason: "Private address blocked",
          });
        }
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 404",
          retryable: false,
        });
      },
    });
    expect(permanentSkipped.attachmentsExtracted).toBe(0);
    expect(permanentSkipped.attachmentsSkipped).toBe(2);
    expect(permanentSkipped.batch.documents).toHaveLength(1);
  });

  test("resolves message-bound inline cid: image attachments into parent embeddedMedia and ignores unreferenced CIDs [criterion:B07-SOURCES-1]", async () => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(4, 0);
    ihdrData.writeUInt32BE(4, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), 0);
    const idatData = deflateSync(rawScanlines);
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const inlinePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", idatData),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);
    const parsed = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Inline CID Dispatch",
      html: '<p>See figure:</p><p><img src="cid:hero-chart@newsletter" alt="Hero Chart" /></p>',
      messageId: "<cid-dispatch-1@trusted.example>",
    });

    const parsedList = parseResendEmailAttachmentList({
      data: [
        {
          id: "att_cid_1",
          filename: "",
          content_id: "<hero-chart@newsletter>",
          content_disposition: "inline",
          content_type: "image/png",
          content: inlinePng.toString("base64"),
        },
        {
          id: "att_cid_unused",
          filename: "unused.png",
          content_id: "<unreferenced@newsletter>",
          content_disposition: "inline",
          content_type: "image/png",
          content: inlinePng.toString("base64"),
        },
      ],
    });
    expect(parsedList).toHaveLength(2);
    expect(parsedList[0]?.content_id).toBe("<hero-chart@newsletter>");

    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "email_cid_1",
      attachments: parsedList,
    });
    expect(built.batch.documents).toHaveLength(1);
    const parent = built.batch.documents[0];
    expect(parent?.embeddedMedia).toHaveLength(1);
    const placeholder = parent?.embeddedMedia?.[0]?.placeholderUri ?? "";
    expect(placeholder).toBe("almetia-cid:hero-chart%40newsletter");
    expect(parent?.htmlContent).toContain(`![Hero Chart](${placeholder})`);
    expect(built.attachmentsSkipped).toBe(1);
  });

  test("rejects corrupt CID images before retaining and caps CID attempts and total wire bytes", async () => {
    const parsed = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "CID Bounds Test",
      html: Array.from(
        { length: 35 },
        (_, i) =>
          `<p><img src="cid:img-${String(i)}@example" alt="Img ${String(i)}" /></p>`,
      ).join("\n"),
      messageId: "<cid-bounds-1@trusted.example>",
    });

    let downloads = 0;
    const attachments = Array.from({ length: 35 }, (_, i) => ({
      id: `cid_${String(i)}`,
      filename: `img-${String(i)}.png`,
      content_id: `<img-${String(i)}@example>`,
      content_disposition: "inline",
      content_type: "image/png",
      download_url: `https://files.example.com/img-${String(i)}.png`,
    }));

    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "email_cid_bounds",
      attachments,
      downloadBytes: async () => {
        downloads += 1;
        return new TextEncoder().encode("<svg><script>alert(1)</script></svg>");
      },
    });

    expect(downloads).toBeLessThanOrEqual(30);
    expect(built.batch.documents[0]?.embeddedMedia ?? []).toHaveLength(0);
  });

  test("preserves alt text when an inline cid: image cannot be resolved", async () => {
    const parsed = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Missing CID Alt Text",
      html: '<p>Before <img src="cid:missing-chart@example" alt="Visible chart" /> after</p>',
      messageId: "<cid-missing-alt@trusted.example>",
    });
    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "email_cid_missing_alt",
      attachments: [],
    });
    expect(built.batch.documents[0]?.htmlContent).toBe(
      "Before Visible chart after",
    );
  });

  test("escapes unresolved cid alt text as literal Markdown and preserves legacy fallback Document identity without Message-ID", async () => {
    const html =
      '<p><img src="cid:missing-heading@example" alt="# Literal heading" /></p><p>Follow up paragraph.</p>';
    const from = '"Research Desk" <editor@trusted.example>';
    const subject = "No Message ID Dispatch";

    const parsed = parseInboundNewsletter({
      from,
      to: ["abc2345678@inbox.almetia.com"],
      subject,
      html,
    });

    const expectedLegacyKey = createHash("sha256")
      .update(`${from}\0${subject}\0Follow up paragraph.`, "utf8")
      .digest("hex")
      .slice(0, 24);
    expect(parsed.batch.documents[0]?.externalId).toBe(
      `newsletter:${expectedLegacyKey}`,
    );

    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "email_cid_literal_heading",
      attachments: [],
    });
    const body = built.batch.documents[0]?.htmlContent ?? "";
    const projected = projectMarkdownToReaderText(body);
    expect(projected.plainText).toContain("# Literal heading");
    expect(projected.blocks[0]?.kind).toBe("paragraph");
  });

  test("preserves legacy src-only fallback Document identity for srcset newsletters without Message-ID", () => {
    const from = '"Research Desk" <editor@trusted.example>';
    const subject = "Srcset No Message ID";
    const html =
      '<p><img src="https://cdn.example/small.png" srcset="https://cdn.example/large.png 1200w" alt="Hero" /></p><p>Body text.</p>';

    const parsed = parseInboundNewsletter({
      from,
      to: ["abc2345678@inbox.almetia.com"],
      subject,
      html,
    });

    const legacyBody = "![Hero](https://cdn.example/small.png)\n\nBody text.";
    const expectedLegacyKey = createHash("sha256")
      .update(`${from}\0${subject}\0${legacyBody.slice(0, 500)}`, "utf8")
      .digest("hex")
      .slice(0, 24);
    expect(parsed.batch.documents[0]?.externalId).toBe(
      `newsletter:${expectedLegacyKey}`,
    );
    expect(parsed.markdownBody).toContain("https://cdn.example/large.png");
  });

  test("resolves percent-encoded RFC 2392 cid: image references against attachment Content-ID headers", async () => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(4, 0);
    ihdrData.writeUInt32BE(4, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const idatData = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const inlinePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", idatData),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);

    const parsed = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Percent Encoded CID",
      html: '<p><img src="cid:figure%25one@example.com" alt="Figure One" /></p>',
      messageId: "<cid-pct-encoded@trusted.example>",
    });

    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "email_cid_pct_encoded",
      attachments: [
        {
          id: "att_pct_cid",
          filename: "figure.png",
          content_id: "<figure%one@example.com>",
          content_disposition: "inline",
          content_type: "image/png",
          content: inlinePng.toString("base64"),
        },
      ],
    });

    const parent = built.batch.documents[0];
    expect(parent?.embeddedMedia).toHaveLength(1);
    expect(parent?.htmlContent).toContain("![Figure One](almetia-cid:");
  });

  test("preserves legacy fallback Document identity for no-Message-ID div newsletters without adding block spaces", () => {
    const from = '"Research Desk" <editor@trusted.example>';
    const subject = "Div Newsletter No Message ID";
    const html = "<div>First</div><div>Second</div>";

    const parsed = parseInboundNewsletter({
      from,
      to: ["abc2345678@inbox.almetia.com"],
      subject,
      html,
    });

    const expectedLegacyKey = createHash("sha256")
      .update(`${from}\0${subject}\0FirstSecond`, "utf8")
      .digest("hex")
      .slice(0, 24);
    expect(parsed.batch.documents[0]?.externalId).toBe(
      `newsletter:${expectedLegacyKey}`,
    );
    expect(parsed.batch.documents[0]?.htmlContent).toBe("First\n\nSecond");
  });

  test("selects lazy CID attachment when native srcset only references a missing or corrupt CID", async () => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(4, 0);
    ihdrData.writeUInt32BE(4, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), 0);
    const idatData = deflateSync(rawScanlines);
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", idatData),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);

    const parsedMissing = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Missing Native CID With Lazy CID",
      html: '<p><img src="https://images.example.test/pixel.gif" srcset="cid:missing@example.test .5x" data-srcset="cid:chart@example.test 2x" alt="Chart"></p>',
      messageId: "<cid-missing-native@trusted.example>",
    });
    const builtMissing = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedMissing,
      emailKey: "email_cid_missing_native",
      attachments: [
        {
          id: "att_chart",
          filename: "chart.png",
          content_id: "<chart@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
      ],
    });
    expect(builtMissing.batch.documents[0]?.htmlContent).toBe(
      "![Chart](almetia-cid:chart%40example.test)",
    );
    expect(builtMissing.batch.documents[0]?.embeddedMedia).toHaveLength(1);

    const parsedCorrupt = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Corrupt Native CID With Lazy CID",
      html: '<p><img src="https://images.example.test/pixel.gif" srcset="cid:broken@example.test .5x" data-srcset="cid:chart@example.test 2x" alt="Chart"></p>',
      messageId: "<cid-corrupt-native@trusted.example>",
    });
    const builtCorrupt = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedCorrupt,
      emailKey: "email_cid_corrupt_native",
      attachments: [
        {
          id: "att_broken",
          filename: "broken.png",
          content_id: "<broken@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: Buffer.from("not a png").toString("base64"),
        },
        {
          id: "att_chart",
          filename: "chart.png",
          content_id: "<chart@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
      ],
    });
    expect(builtCorrupt.batch.documents[0]?.htmlContent).toBe(
      "![Chart](almetia-cid:chart%40example.test)",
    );
    expect(builtCorrupt.batch.documents[0]?.embeddedMedia).toHaveLength(1);
  });

  test("resolves HTML-entity-encoded cid URLs in srcset against inline attachments", async () => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(4, 0);
    ihdrData.writeUInt32BE(4, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const idatData = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", idatData),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);

    const parsedNumeric = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Entity Encoded CID Numeric",
      html: '<p>Before <img srcset="cid&#58;chart@example.test 2x" alt="Chart"> after.</p>',
      messageId: "<cid-entity-numeric@trusted.example>",
    });
    const builtNumeric = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedNumeric,
      emailKey: "email_cid_entity_numeric",
      attachments: [
        {
          id: "att_chart",
          filename: "chart.png",
          content_id: "<chart@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
      ],
    });
    expect(builtNumeric.batch.documents[0]?.htmlContent).toBe(
      "Before ![Chart](almetia-cid:chart%40example.test) after.",
    );
    expect(builtNumeric.batch.documents[0]?.embeddedMedia).toHaveLength(1);

    const parsedNamed = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Entity Encoded CID Named",
      html: '<p>Before <img src="cid&colon;chart@example.test" alt="Chart"> after.</p>',
      messageId: "<cid-entity-named@trusted.example>",
    });
    const builtNamed = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedNamed,
      emailKey: "email_cid_entity_named",
      attachments: [
        {
          id: "att_chart",
          filename: "chart.png",
          content_id: "<chart@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
      ],
    });
    expect(builtNamed.batch.documents[0]?.htmlContent).toBe(
      "Before ![Chart](almetia-cid:chart%40example.test) after.",
    );
    expect(builtNamed.batch.documents[0]?.embeddedMedia).toHaveLength(1);
  });

  test("retains only emitted CID placeholders in embeddedMedia when one Content-ID is a prefix of another", async () => {
    const buildDistinctPng = (fill: number): Buffer => {
      const ihdrData = Buffer.alloc(13);
      ihdrData.writeUInt32BE(4, 0);
      ihdrData.writeUInt32BE(4, 4);
      ihdrData[8] = 8;
      ihdrData[9] = 2;
      const scanlines = Buffer.alloc(4 * (1 + 4 * 3), fill);
      for (let row = 0; row < 4; row += 1) {
        scanlines[row * (1 + 4 * 3)] = 0;
      }
      const idatData = deflateSync(scanlines);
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
    const pngShort = buildDistinctPng(0x11);
    const pngLong = buildDistinctPng(0x22);

    const parsedSameImg = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Prefix CID Collision",
      html: '<p><img srcset="cid:figure@x.test 2x, cid:figure@x.test.long 3x" alt="Chart"></p>',
      messageId: "<cid-prefix-same@trusted.example>",
    });
    const builtSameImg = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedSameImg,
      emailKey: "email_cid_prefix_same",
      attachments: [
        {
          id: "att_short",
          filename: "short.png",
          content_id: "<figure@x.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: pngShort.toString("base64"),
        },
        {
          id: "att_long",
          filename: "long.png",
          content_id: "<figure@x.test.long>",
          content_disposition: "inline",
          content_type: "image/png",
          content: pngLong.toString("base64"),
        },
      ],
    });
    expect(builtSameImg.batch.documents[0]?.htmlContent).toBe(
      "![Chart](almetia-cid:figure%40x.test.long)",
    );
    expect(builtSameImg.batch.documents[0]?.embeddedMedia).toHaveLength(1);
    expect(
      builtSameImg.batch.documents[0]?.embeddedMedia?.[0]?.placeholderUri,
    ).toBe("almetia-cid:figure%40x.test.long");

    const parsedAcrossImgs = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Prefix CID Collision Across Images",
      html: [
        '<p><img src="https://images.example.test/real.png" srcset="cid:figure@x.test .5x" data-srcset="https://images.example.test/lazy.png 2x" alt="Img1"></p>',
        '<p><img src="cid:figure@x.test.long" alt="Img2"></p>',
      ].join("\n"),
      messageId: "<cid-prefix-across@trusted.example>",
    });
    const builtAcrossImgs = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedAcrossImgs,
      emailKey: "email_cid_prefix_across",
      attachments: [
        {
          id: "att_short",
          filename: "short.png",
          content_id: "<figure@x.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: pngShort.toString("base64"),
        },
        {
          id: "att_long",
          filename: "long.png",
          content_id: "<figure@x.test.long>",
          content_disposition: "inline",
          content_type: "image/png",
          content: pngLong.toString("base64"),
        },
      ],
    });
    expect(builtAcrossImgs.batch.documents[0]?.htmlContent).toBe(
      [
        "![Img1](https://images.example.test/real.png)",
        "![Img2](almetia-cid:figure%40x.test.long)",
      ].join("\n\n"),
    );
    expect(builtAcrossImgs.batch.documents[0]?.embeddedMedia).toHaveLength(1);
    expect(
      builtAcrossImgs.batch.documents[0]?.embeddedMedia?.[0]?.placeholderUri,
    ).toBe("almetia-cid:figure%40x.test.long");
  });

  test("does not download unused cid fallbacks when a higher-priority candidate wins while still retrying needed cid downloads", async () => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(4, 0);
    ihdrData.writeUInt32BE(4, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const idatData = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", idatData),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);

    let downloadCalls = 0;
    const failTransient = async (url: string): Promise<Uint8Array> => {
      downloadCalls += 1;
      throw new FetchFailed({
        url,
        code: "http_error",
        reason: "HTTP 503",
        retryable: true,
      });
    };

    const parsedHttpWins = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Unused Lazy CID After HTTP Srcset",
      html: '<p>Before <img srcset="https://cdn.example.test/chart.png 2x" data-srcset="cid:unused@example.test 2x" alt="Chart"> after.</p>',
      messageId: "<cid-unused-http-wins@trusted.example>",
    });
    const builtHttpWins = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedHttpWins,
      emailKey: "email_cid_unused_http_wins",
      attachments: [
        {
          id: "att_unused",
          filename: "unused.png",
          content_id: "<unused@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/unused.png",
        },
      ],
      downloadBytes: failTransient,
    });
    expect(builtHttpWins.batch.documents[0]?.htmlContent).toBe(
      "Before ![Chart](https://cdn.example.test/chart.png) after.",
    );
    expect(builtHttpWins.batch.documents[0]?.embeddedMedia).toBeUndefined();
    expect(downloadCalls).toBe(0);

    const parsedHigherCidWins = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Unused Lower CID In Srcset",
      html: '<p><img srcset="cid:good@example.test 2x, cid:unused503@example.test 1x" alt="Chart"></p>',
      messageId: "<cid-higher-wins@trusted.example>",
    });
    const builtHigherCidWins = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedHigherCidWins,
      emailKey: "email_cid_higher_wins",
      attachments: [
        {
          id: "att_unused503",
          filename: "unused503.png",
          content_id: "<unused503@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/unused503.png",
        },
        {
          id: "att_good",
          filename: "good.png",
          content_id: "<good@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
      ],
      downloadBytes: failTransient,
    });
    expect(builtHigherCidWins.batch.documents[0]?.htmlContent).toBe(
      "![Chart](almetia-cid:good%40example.test)",
    );
    expect(builtHigherCidWins.batch.documents[0]?.embeddedMedia).toHaveLength(
      1,
    );
    expect(downloadCalls).toBe(0);

    const parsedImplicitInvariant = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Implicit 1x Wins Regardless Of Half-Density CID",
      html: '<p><img src="https://cdn.example.test/real.png" srcset="cid:unused503@example.test .5x" alt="Chart"></p>',
      messageId: "<cid-implicit-invariant@trusted.example>",
    });
    const builtImplicitInvariant = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedImplicitInvariant,
      emailKey: "email_cid_implicit_invariant",
      attachments: [
        {
          id: "att_unused503",
          filename: "unused503.png",
          content_id: "<unused503@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/unused503.png",
        },
      ],
      downloadBytes: failTransient,
    });
    expect(builtImplicitInvariant.batch.documents[0]?.htmlContent).toBe(
      "![Chart](https://cdn.example.test/real.png)",
    );
    expect(
      builtImplicitInvariant.batch.documents[0]?.embeddedMedia,
    ).toBeUndefined();
    expect(downloadCalls).toBe(0);

    const parsedValidNativeProven = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Valid Native Half-Density CID Prevents Lazy CID Download",
      html: '<p><img src="https://cdn.example.test/real.png" srcset="cid:valid@example.test .5x" data-srcset="cid:unused503@example.test 2x" alt="Chart"></p>',
      messageId: "<cid-valid-native-proven@trusted.example>",
    });
    const builtValidNativeProven = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedValidNativeProven,
      emailKey: "email_cid_valid_native_proven",
      attachments: [
        {
          id: "att_valid",
          filename: "valid.png",
          content_id: "<valid@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
        {
          id: "att_unused503",
          filename: "unused503.png",
          content_id: "<unused503@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/unused503.png",
        },
      ],
      downloadBytes: failTransient,
    });
    expect(builtValidNativeProven.batch.documents[0]?.htmlContent).toBe(
      "![Chart](https://cdn.example.test/real.png)",
    );
    expect(
      builtValidNativeProven.batch.documents[0]?.embeddedMedia,
    ).toBeUndefined();
    expect(downloadCalls).toBe(0);

    const parsedNeeded = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Needed CID Transient Failure",
      html: '<p><img srcset="cid:needed503@example.test 2x" alt="Chart"></p>',
      messageId: "<cid-needed-503@trusted.example>",
    });
    await expect(
      buildEmailImportBatchWithAttachments({
        parsedNewsletter: parsedNeeded,
        emailKey: "email_cid_needed_503",
        attachments: [
          {
            id: "att_needed503",
            filename: "needed503.png",
            content_id: "<needed503@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            download_url: "https://files.example.test/needed503.png",
          },
        ],
        downloadBytes: failTransient,
      }),
    ).rejects.toThrow(/503/);
    expect(downloadCalls).toBe(1);
  });

  test("proves native srcset eligibility via valid sibling CID regardless of markup order or density before failing on 503", async () => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(4, 0);
    ihdrData.writeUInt32BE(4, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const idatData = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", idatData),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);

    let downloadCalls = 0;
    const parsedLowFirst = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Lower Density CID Listed First",
      html: '<p>Before <img src="https://cdn.example.test/figure.png" srcset="cid:low@example.test .5x, cid:good@example.test .75x" data-src="https://cdn.example.test/lazy.png" alt="Figure"> after.</p>',
      messageId: "<cid-low-first@trusted.example>",
    });
    const builtLowFirst = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedLowFirst,
      emailKey: "email_cid_low_first",
      attachments: [
        {
          id: "att_low",
          filename: "low.png",
          content_id: "<low@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/low.png",
        },
        {
          id: "att_good",
          filename: "good.png",
          content_id: "<good@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
      ],
      downloadBytes: async (url) => {
        downloadCalls += 1;
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      },
    });
    expect(builtLowFirst.batch.documents[0]?.htmlContent).toBe(
      "Before ![Figure](https://cdn.example.test/figure.png) after.",
    );
    expect(builtLowFirst.batch.documents[0]?.embeddedMedia).toBeUndefined();
    expect(downloadCalls).toBe(0);

    const parsedRemotePair = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Remote 503 Sibling With Valid Remote Sibling",
      html: '<p>Before <img src="https://cdn.example.test/figure.png" srcset="cid:flaky@example.test .75x, cid:remote-good@example.test .5x" data-src="https://cdn.example.test/lazy.png" alt="Figure"> after.</p>',
      messageId: "<cid-remote-sibling@trusted.example>",
    });
    const builtRemotePair = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedRemotePair,
      emailKey: "email_cid_remote_sibling",
      attachments: [
        {
          id: "att_flaky",
          filename: "flaky.png",
          content_id: "<flaky@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/flaky.png",
        },
        {
          id: "att_remote_good",
          filename: "remote-good.png",
          content_id: "<remote-good@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/remote-good.png",
        },
      ],
      downloadBytes: async (url) => {
        if (url.endsWith("remote-good.png")) {
          return validPng;
        }
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      },
    });
    expect(builtRemotePair.batch.documents[0]?.htmlContent).toBe(
      "Before ![Figure](https://cdn.example.test/figure.png) after.",
    );
    expect(builtRemotePair.batch.documents[0]?.embeddedMedia).toBeUndefined();

    const parsedOnlyTransientAndCorrupt = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "No Valid Native Sibling Rethrows 503",
      html: '<p>Before <img src="https://cdn.example.test/figure.png" srcset="cid:flaky@example.test .5x, cid:corrupt@example.test .75x" data-src="https://cdn.example.test/lazy.png" alt="Figure"> after.</p>',
      messageId: "<cid-only-transient-corrupt@trusted.example>",
    });
    await expect(
      buildEmailImportBatchWithAttachments({
        parsedNewsletter: parsedOnlyTransientAndCorrupt,
        emailKey: "email_cid_only_transient_corrupt",
        attachments: [
          {
            id: "att_flaky",
            filename: "flaky.png",
            content_id: "<flaky@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            download_url: "https://files.example.test/flaky.png",
          },
          {
            id: "att_corrupt",
            filename: "corrupt.png",
            content_id: "<corrupt@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            content: Buffer.from("corrupt").toString("base64"),
          },
        ],
        downloadBytes: async (url) => {
          throw new FetchFailed({
            url,
            code: "http_error",
            reason: "HTTP 503",
            retryable: true,
          });
        },
      }),
    ).rejects.toThrow(/503/);
  });

  test("does not let unused inline cid images consume document attachment slots", async () => {
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(4, 0);
    ihdrData.writeUInt32BE(4, 4);
    ihdrData[8] = 8;
    ihdrData[9] = 2;
    const idatData = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
    const makeChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makeChunk("IHDR", ihdrData),
      makeChunk("IDAT", idatData),
      makeChunk("IEND", Buffer.alloc(0)),
    ]);

    const html = Array.from(
      { length: 5 },
      (_, idx) =>
        `<p><img srcset="https://cdn.example.test/figure.png 2x" data-src="cid:image${String(idx)}@example.test" alt="Figure"></p>`,
    ).join("\n");
    const parsed = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Five Unused Inline Images Plus Markdown Attachment",
      html,
      messageId: "<cid-five-unused-plus-md@trusted.example>",
    });

    const attachments = [
      ...Array.from({ length: 5 }, (_, idx) => ({
        id: `att_img_${String(idx)}`,
        filename: `image${String(idx)}.png`,
        content_id: `<image${String(idx)}@example.test>`,
        content_disposition: "inline",
        content_type: "image/png",
        content: validPng.toString("base64"),
      })),
      {
        id: "att_notes",
        filename: "notes.md",
        content_type: "text/markdown",
        content: Buffer.from(
          "# Important notes\n\nAn attached document.",
          "utf8",
        ).toString("base64"),
      },
    ];

    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "email_five_unused_plus_md",
      attachments,
    });
    expect(built.attachmentsExtracted).toBe(1);
    expect(built.batch.documents).toHaveLength(2);
    expect(built.batch.documents[1]?.htmlContent).toContain(
      "An attached document.",
    );
  });

  test("rejects primary CID PNG with bad IDAT CRC or unknown critical chunk and selects valid fallback CID", async () => {
    const makePngChunk = (
      type: string,
      data: Buffer,
      corruptCrc = false,
    ): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(
        (crc32(typeAndData) ^ (corruptCrc ? 0xff : 0)) >>> 0,
        0,
      );
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const idat = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const validFallbackPng = Buffer.concat([
      sig,
      makePngChunk("IHDR", ihdr),
      makePngChunk("IDAT", idat),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    const badIdatCrcPng = Buffer.concat([
      sig,
      makePngChunk("IHDR", ihdr),
      makePngChunk("IDAT", idat, true),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    const unknownCriticalPng = Buffer.concat([
      sig,
      makePngChunk("IHDR", ihdr),
      makePngChunk("ABCD", Buffer.from([1, 2, 3, 4])),
      makePngChunk("IDAT", idat),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);

    for (const [label, primaryPng] of [
      ["bad-crc", badIdatCrcPng],
      ["unknown-critical", unknownCriticalPng],
    ] as const) {
      const parsed = parseInboundNewsletter({
        from: '"Research Desk" <editor@trusted.example>',
        to: ["abc2345678@inbox.almetia.com"],
        subject: `Primary Invalid PNG ${label}`,
        html: '<p><img srcset="cid:primary@example.test 2x" data-src="cid:fallback@example.test" alt="Figure"></p>',
        messageId: `<cid-invalid-png-${label}@trusted.example>`,
      });
      const built = await buildEmailImportBatchWithAttachments({
        parsedNewsletter: parsed,
        emailKey: `email_invalid_png_${label}`,
        attachments: [
          {
            id: "att_primary",
            filename: "primary.png",
            content_id: "<primary@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            content: primaryPng.toString("base64"),
          },
          {
            id: "att_fallback",
            filename: "fallback.png",
            content_id: "<fallback@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            content: validFallbackPng.toString("base64"),
          },
        ],
      });
      expect(built.batch.documents[0]?.htmlContent).toBe(
        "![Figure](almetia-cid:fallback%40example.test)",
      );
      expect(built.batch.documents[0]?.embeddedMedia).toHaveLength(1);
      expect(built.batch.documents[0]?.embeddedMedia?.[0]?.placeholderUri).toBe(
        "almetia-cid:fallback%40example.test",
      );
    }
  });

  test("prefers inline bytes and tries sibling records for the same Content-ID before failing on 503", async () => {
    const makePngChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
      return Buffer.concat([len, typeAndData, crcBuf]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const idat = deflateSync(Buffer.alloc(4 * (1 + 4 * 3), 0));
    const validPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makePngChunk("IHDR", ihdr),
      makePngChunk("IDAT", idat),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);

    let downloadCalls = 0;
    const parsedNative = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Duplicate CID Remote 503 Then Inline Valid",
      html: '<p>Before <img src="https://cdn.example.test/figure.png" srcset="cid:low@example.test .5x, cid:good@example.test .75x" data-src="https://cdn.example.test/lazy.png" alt="Figure"> after.</p>',
      messageId: "<cid-dup-inline-wins@trusted.example>",
    });
    const builtNative = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedNative,
      emailKey: "email_cid_dup_inline_wins",
      attachments: [
        {
          id: "att_good_remote",
          filename: "good.png",
          content_id: "<good@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/good.png",
        },
        {
          id: "att_good_inline",
          filename: "good.png",
          content_id: "<good@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          content: validPng.toString("base64"),
        },
      ],
      downloadBytes: async (url) => {
        downloadCalls += 1;
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      },
    });
    expect(builtNative.batch.documents[0]?.htmlContent).toBe(
      "Before ![Figure](https://cdn.example.test/figure.png) after.",
    );
    expect(builtNative.batch.documents[0]?.embeddedMedia).toBeUndefined();
    expect(downloadCalls).toBe(0);

    const parsedDirect = parseInboundNewsletter({
      from: '"Research Desk" <editor@trusted.example>',
      to: ["abc2345678@inbox.almetia.com"],
      subject: "Duplicate CID Two Remotes First 503 Second Valid",
      html: '<p><img src="cid:good@example.test" alt="Figure"></p>',
      messageId: "<cid-dup-remote-fallback@trusted.example>",
    });
    const builtDirect = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedDirect,
      emailKey: "email_cid_dup_remote_fallback",
      attachments: [
        {
          id: "att_good_503",
          filename: "good-503.png",
          content_id: "<good@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/good-503.png",
        },
        {
          id: "att_good_200",
          filename: "good-200.png",
          content_id: "<good@example.test>",
          content_disposition: "inline",
          content_type: "image/png",
          download_url: "https://files.example.test/good-200.png",
        },
      ],
      downloadBytes: async (url) => {
        if (url.endsWith("good-200.png")) {
          return validPng;
        }
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      },
    });
    expect(builtDirect.batch.documents[0]?.htmlContent).toBe(
      "![Figure](almetia-cid:good%40example.test)",
    );
    expect(builtDirect.batch.documents[0]?.embeddedMedia).toHaveLength(1);

    await expect(
      buildEmailImportBatchWithAttachments({
        parsedNewsletter: parsedDirect,
        emailKey: "email_cid_dup_corrupt_and_503",
        attachments: [
          {
            id: "att_good_503",
            filename: "good-503.png",
            content_id: "<good@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            download_url: "https://files.example.test/good-503.png",
          },
          {
            id: "att_good_corrupt",
            filename: "good-corrupt.png",
            content_id: "<good@example.test>",
            content_disposition: "inline",
            content_type: "image/png",
            content: Buffer.from("corrupt").toString("base64"),
          },
        ],
        downloadBytes: async (url) => {
          throw new FetchFailed({
            url,
            code: "http_error",
            reason: "HTTP 503",
            retryable: true,
          });
        },
      }),
    ).rejects.toThrow(/503/);
  });

  test("mergeResendEmailAttachments never binds inline bytes across conflicting attachment IDs, Content-IDs, or ambiguous filenames", () => {
    const mergedReordered = mergeResendEmailAttachments(
      [
        {
          id: "att_chart",
          filename: "image.png",
          content_id: "<chart@example.test>",
          content_type: "image/png",
          content: "CHART_INLINE",
        },
        {
          id: "att_note",
          filename: "note.md",
          content_type: "text/markdown",
        },
      ],
      [
        {
          id: "att_side",
          filename: "image.png",
          content_id: "<side@example.test>",
          content_type: "image/png",
          download_url: "https://files.example.test/side.png",
        },
        {
          id: "att_chart",
          filename: "image.png",
          content_id: "<chart@example.test>",
          content_type: "image/png",
          download_url: "https://files.example.test/chart.png",
        },
        {
          id: "att_note",
          filename: "note.md",
          content_type: "text/markdown",
          download_url: "https://files.example.test/note.md",
        },
      ],
    );
    expect(mergedReordered).toHaveLength(3);
    expect(mergedReordered[0]).toMatchObject({
      id: "att_side",
      content_id: "<side@example.test>",
      download_url: "https://files.example.test/side.png",
    });
    expect(mergedReordered[0]?.content).toBeUndefined();
    expect(mergedReordered[1]).toMatchObject({
      id: "att_chart",
      content_id: "<chart@example.test>",
      content: "CHART_INLINE",
      download_url: "https://files.example.test/chart.png",
    });

    const mergedAmbiguous = mergeResendEmailAttachments(
      [
        {
          filename: "image.png",
          content_type: "image/png",
          content: "UNKNOWN_INLINE",
        },
      ],
      [
        {
          id: "att_side",
          filename: "image.png",
          content_id: "<side@example.test>",
          content_type: "image/png",
          download_url: "https://files.example.test/side.png",
        },
        {
          id: "att_chart",
          filename: "image.png",
          content_id: "<chart@example.test>",
          content_type: "image/png",
          download_url: "https://files.example.test/chart.png",
        },
      ],
    );
    expect(mergedAmbiguous[0]?.content).toBeUndefined();
    expect(mergedAmbiguous[1]?.content).toBeUndefined();

    const mergedConflictingUniqueFilename = mergeResendEmailAttachments(
      [
        {
          id: "att_chart",
          filename: "image.png",
          content_id: "<chart@example.test>",
          content_type: "image/png",
          content: "CHART_INLINE",
        },
      ],
      [
        {
          id: "att_side",
          filename: "image.png",
          content_id: "<side@example.test>",
          content_type: "image/png",
          download_url: "https://files.example.test/side.png",
        },
      ],
    );
    expect(mergedConflictingUniqueFilename).toHaveLength(2);
    expect(mergedConflictingUniqueFilename[0]).toMatchObject({
      id: "att_side",
      content_id: "<side@example.test>",
      download_url: "https://files.example.test/side.png",
    });
    expect(mergedConflictingUniqueFilename[0]?.content).toBeUndefined();
    expect(mergedConflictingUniqueFilename[1]).toMatchObject({
      id: "att_chart",
      content_id: "<chart@example.test>",
      content: "CHART_INLINE",
    });

    const mergedNonCidVsCid = mergeResendEmailAttachments(
      [
        {
          filename: "image.png",
          content_type: "image/png",
          content: "REGULAR_PNG",
        },
      ],
      [
        {
          id: "att_side",
          filename: "image.png",
          content_id: "<side@example.test>",
          content_type: "image/png",
          download_url: "https://files.example.test/side.png",
        },
      ],
    );
    expect(mergedNonCidVsCid[0]?.content).toBeUndefined();

    const mergedUniqueDocument = mergeResendEmailAttachments(
      [
        {
          filename: "report.pdf",
          content_type: "application/pdf",
          content: "PDF_INLINE",
        },
      ],
      [
        {
          id: "att_pdf",
          filename: "report.pdf",
          content_type: "application/pdf",
          download_url: "https://files.example.test/report.pdf",
        },
      ],
    );
    expect(mergedUniqueDocument).toHaveLength(1);
    expect(mergedUniqueDocument[0]).toMatchObject({
      id: "att_pdf",
      filename: "report.pdf",
      content: "PDF_INLINE",
      download_url: "https://files.example.test/report.pdf",
    });
  });

  test("resolves decoded percent-encoded cid candidates before an already-resolved literal fallback while still falling back when decoded is corrupt", async () => {
    const buildPng = (fill: number): Buffer => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(4, 0);
      ihdr.writeUInt32BE(4, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), fill);
      for (let y = 0; y < 4; y += 1) {
        rawScanlines[y * (1 + 4 * 3)] = 0;
      }
      const idat = deflateSync(rawScanlines);
      const chunk = (type: string, data: Buffer): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
        return Buffer.concat([len, typeAndData, crcBuf]);
      };
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", idat),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    };
    const encodedCidPng = buildPng(0x11);
    const plusCidPng = buildPng(0x88);
    const encodedHash = createHash("sha256")
      .update(encodedCidPng)
      .digest("hex");
    const plusHash = createHash("sha256").update(plusCidPng).digest("hex");

    const parsed = parseInboundNewsletter({
      from: "author@example.com",
      to: ["inbox@inbox.almetia.com"],
      subject: "Percent-encoded CID order",
      html: '<p>First <img src="cid:chart%252Bv1@example.test" alt="Encoded"> then <img src="cid:chart%2Bv1@example.test" alt="Plus"> end.</p>',
      messageId: "<pct-cid-order@example.test>",
    });
    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "pct-cid-order",
      attachments: [
        {
          id: "att_enc",
          filename: "encoded.png",
          content_type: "image/png",
          content_id: "<chart%2Bv1@example.test>",
          content_disposition: "inline",
          content: encodedCidPng.toString("base64"),
        },
        {
          id: "att_plus",
          filename: "plus.png",
          content_type: "image/png",
          content_id: "<chart+v1@example.test>",
          content_disposition: "inline",
          content: plusCidPng.toString("base64"),
        },
      ],
    });
    const doc = built.batch.documents[0];
    expect(doc?.htmlContent).toBe(
      "First ![Encoded](almetia-cid:chart%252bv1%40example.test) then ![Plus](almetia-cid:chart%2Bv1%40example.test) end.",
    );
    const hashByPlaceholder = new Map(
      (doc?.embeddedMedia ?? []).map((item) => [
        item.placeholderUri,
        createHash("sha256").update(item.bytes).digest("hex"),
      ]),
    );
    expect(
      hashByPlaceholder.get("almetia-cid:chart%252bv1%40example.test"),
    ).toBe(encodedHash);
    expect(hashByPlaceholder.get("almetia-cid:chart%2Bv1%40example.test")).toBe(
      plusHash,
    );

    const parsedCorruptDecoded = parseInboundNewsletter({
      from: "author@example.com",
      to: ["inbox@inbox.almetia.com"],
      subject: "Percent-encoded CID fallback",
      html: '<p>First <img src="cid:chart%252Bv1@example.test" alt="Encoded"> then <img src="cid:chart%2Bv1@example.test" alt="Plus"> end.</p>',
      messageId: "<pct-cid-corrupt@example.test>",
    });
    const builtFallback = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedCorruptDecoded,
      emailKey: "pct-cid-corrupt",
      attachments: [
        {
          id: "att_enc",
          filename: "encoded.png",
          content_type: "image/png",
          content_id: "<chart%2Bv1@example.test>",
          content_disposition: "inline",
          content: encodedCidPng.toString("base64"),
        },
        {
          id: "att_plus_bad",
          filename: "plus.png",
          content_type: "image/png",
          content_id: "<chart+v1@example.test>",
          content_disposition: "inline",
          content: Buffer.from("not-a-png", "utf8").toString("base64"),
        },
      ],
    });
    expect(builtFallback.batch.documents[0]?.htmlContent).toBe(
      "First ![Encoded](almetia-cid:chart%252bv1%40example.test) then ![Plus](almetia-cid:chart%252bv1%40example.test) end.",
    );

    const parsedNativeSrcset = parseInboundNewsletter({
      from: "author@example.com",
      to: ["inbox@inbox.almetia.com"],
      subject: "Native srcset proven literal fallback",
      html: '<p><img src="cid:chart%252Bv1@example.test" alt="A"><img src="https://cdn.example.com/hero.png" srcset="cid:chart%2Bv1@example.test 0.5x" data-src="https://cdn.example.com/lazy.png" alt="B"></p>',
      messageId: "<pct-cid-srcset@example.test>",
    });
    const downloads: string[] = [];
    const builtNative = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsedNativeSrcset,
      emailKey: "pct-cid-srcset",
      attachments: [
        {
          id: "att_enc",
          filename: "encoded.png",
          content_type: "image/png",
          content_id: "<chart%2Bv1@example.test>",
          content_disposition: "inline",
          content: encodedCidPng.toString("base64"),
        },
        {
          id: "att_plus_remote",
          filename: "plus.png",
          content_type: "image/png",
          content_id: "<chart+v1@example.test>",
          content_disposition: "inline",
          download_url: "https://files.example.test/plus-503.png",
        },
      ],
      downloadBytes: async (url) => {
        downloads.push(url);
        throw new FetchFailed({
          url,
          code: "http_error",
          reason: "HTTP 503",
          retryable: true,
        });
      },
    });
    expect(downloads).toEqual([]);
    expect(builtNative.batch.documents[0]?.htmlContent).toContain(
      "![B](https://cdn.example.com/hero.png)",
    );
  });

  test("mergeResendEmailAttachments preserves non-empty MIME, filename, Content-ID, and disposition when fetched fields are blank or parameter-only", async () => {
    const merged = mergeResendEmailAttachments(
      [
        {
          id: "att_report",
          filename: "report",
          content_type: "text/plain",
          content_disposition: "attachment",
          content: Buffer.from("Quarterly summary body.", "utf8").toString(
            "base64",
          ),
        },
        {
          id: "att_cid",
          filename: "chart.png",
          content_type: "image/png",
          content_id: "<chart@example.test>",
          content_disposition: "inline",
          content: "INLINE_PNG",
        },
        {
          id: "att_note",
          filename: "note.md",
          content_type: "text/markdown",
        },
      ],
      [
        {
          id: "att_report",
          filename: "   ",
          content_type: "   ",
          content_disposition: "; filename=report",
          content: "   ",
          download_url: "https://files.example.test/report",
        },
        {
          id: "att_cid",
          filename: "chart.png",
          content_type: "; charset=utf-8",
          content_id: "<>",
          content_disposition: "   ",
          download_url: "https://files.example.test/chart.png",
        },
        {
          id: "att_note",
          filename: "note.md",
          content_type: "text/markdown",
          content: "   ",
          download_url: "https://files.example.test/note.md",
        },
      ],
    );

    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({
      id: "att_report",
      filename: "report",
      content_type: "text/plain",
      content_disposition: "attachment",
      content: Buffer.from("Quarterly summary body.", "utf8").toString(
        "base64",
      ),
      download_url: "https://files.example.test/report",
    });
    expect(merged[1]).toMatchObject({
      id: "att_cid",
      filename: "chart.png",
      content_type: "image/png",
      content_id: "<chart@example.test>",
      content_disposition: "inline",
      content: "INLINE_PNG",
      download_url: "https://files.example.test/chart.png",
    });
    expect(merged[2]?.content).toBeUndefined();

    const parsed = parseInboundNewsletter({
      from: "author@example.com",
      to: ["inbox@inbox.almetia.com"],
      subject: "Blank MIME merge",
      html: "<p>Please review both attachments.</p>",
      messageId: "<blank-mime-merge@example.test>",
    });
    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "blank-mime-merge",
      attachments: [merged[0], merged[2]].filter((item) => item !== undefined),
      downloadBytes: async (url) => {
        if (url.endsWith("note.md")) {
          return Buffer.from("# Note\n\nSecond document.", "utf8");
        }
        throw new Error(`Unexpected download: ${url}`);
      },
    });
    expect(built.attachmentsExtracted).toBe(2);
    expect(built.attachmentsSkipped).toBe(0);
    expect(built.batch.documents.map((d) => d.title)).toContain("report");
  });

  test("parseResendEmailAttachmentList retains blank-filename payload records so merge recovers initial filename and MIME", async () => {
    const initialParsed = parseResendEmailAttachmentList({
      data: [
        {
          id: "att_report",
          filename: "report",
          content_type: "text/plain",
        },
        {
          id: "att_essay",
          filename: "essay.md",
          content_id: "<essay@example.test>",
          content_type: "text/markdown",
        },
      ],
    });
    const fetchedParsed = parseResendEmailAttachmentList({
      data: [
        {
          id: "att_report",
          filename: "   ",
          content_type: "   ",
          download_url: "https://files.example.test/report",
        },
        {
          id: "att_essay",
          filename: "",
          content_id: "<essay@example.test>",
          content_type: "; charset=utf-8",
          download_url: "https://files.example.test/essay.md",
        },
        { id: "att_empty_stub", filename: "   " },
      ],
    });

    expect(fetchedParsed).toHaveLength(2);
    const merged = mergeResendEmailAttachments(initialParsed, fetchedParsed);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      id: "att_report",
      filename: "report",
      content_type: "text/plain",
      download_url: "https://files.example.test/report",
    });
    expect(merged[1]).toMatchObject({
      id: "att_essay",
      filename: "essay.md",
      content_id: "<essay@example.test>",
      content_type: "text/markdown",
      download_url: "https://files.example.test/essay.md",
    });

    const parsed = parseInboundNewsletter({
      from: "author@example.com",
      to: ["inbox@inbox.almetia.com"],
      subject: "Parser blank filename merge",
      html: "<p>Both attachments should extract.</p>",
      messageId: "<parser-blank-filename@example.test>",
    });
    const built = await buildEmailImportBatchWithAttachments({
      parsedNewsletter: parsed,
      emailKey: "parser-blank-filename",
      attachments: merged,
      downloadBytes: async (url) => {
        if (url.endsWith("report")) {
          return Buffer.from("Extensionless plain text report.", "utf8");
        }
        if (url.endsWith("essay.md")) {
          return Buffer.from("# Essay\n\nBody text.", "utf8");
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });
    expect(built.attachmentsExtracted).toBe(2);
    expect(built.attachmentsSkipped).toBe(0);
    expect(built.batch.documents.map((d) => d.title)).toContain("report");
    expect(built.batch.documents.map((d) => d.title)).toContain("essay");
  });
});
