import { createHash } from "node:crypto";
import { parseHTML } from "linkedom";
import { z } from "zod";
import type { CanonicalImportBatch } from "./canonical";

export const InboundNewsletterPayloadSchema = z.strictObject({
  from: z.string().min(1),
  to: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  subject: z.string().min(1).max(500),
  html: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  messageId: z.string().max(300).nullable().optional(),
  canonicalUrl: z.url().nullable().optional(),
  receivedAt: z.string().nullable().optional(),
});
export type InboundNewsletterPayload = z.infer<
  typeof InboundNewsletterPayloadSchema
>;

export interface ParsedNewsletterResult {
  readonly inboxSlug: string | null;
  readonly markdownBody: string;
  readonly batch: CanonicalImportBatch;
}

const SLUG_ADDRESS_RE =
  /([0-9a-hjkmnp-tv-z]{10})@(?:mail|inbox)\.almetia\.com/i;

export function extractInboxSlugFromRecipients(
  to: string | readonly string[],
): string | null {
  const recipients = typeof to === "string" ? [to] : to;
  for (const recipient of recipients) {
    const match = SLUG_ADDRESS_RE.exec(recipient);
    const slug = match?.[1];
    if (slug !== undefined) {
      return slug.toLowerCase();
    }
  }
  return null;
}

function parseSenderName(from: string): string {
  const trimmed = from.trim();
  const angleIdx = trimmed.indexOf("<");
  if (angleIdx > 0) {
    const display = trimmed
      .slice(0, angleIdx)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (display.length > 0) return display;
  }
  return trimmed.replace(/[<>]/g, "");
}

function htmlToCleanMarkdown(html: string): string {
  const { document } = parseHTML(
    `<!doctype html><html><body>${html}</body></html>`,
  );

  for (const selector of [
    "script",
    "style",
    "noscript",
    "iframe",
    "img[width='1']",
    "img[height='1']",
  ]) {
    for (const el of document.querySelectorAll(selector)) {
      el.remove();
    }
  }

  const blocks: string[] = [];
  const blockNodes = document.querySelectorAll(
    "h1, h2, h3, h4, p, li, blockquote",
  );
  if (blockNodes.length > 0) {
    for (const node of blockNodes) {
      const raw = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (raw.length === 0) continue;
      const tag = node.tagName.toLowerCase();
      if (tag === "h1") blocks.push(`# ${raw}`);
      else if (tag === "h2") blocks.push(`## ${raw}`);
      else if (tag === "h3" || tag === "h4") blocks.push(`### ${raw}`);
      else if (tag === "blockquote") blocks.push(`> ${raw}`);
      else if (tag === "li") blocks.push(`- ${raw}`);
      else blocks.push(raw);
    }
  }

  if (blocks.length > 0) {
    return blocks.join("\n\n");
  }

  return (document.body?.textContent ?? "").replace(/\s+/g, " ").trim();
}

export function parseInboundNewsletter(
  payload: unknown,
): ParsedNewsletterResult {
  const parsed = InboundNewsletterPayloadSchema.parse(payload);
  const inboxSlug = extractInboxSlugFromRecipients(parsed.to);
  const author = parseSenderName(parsed.from);

  const markdownBody =
    parsed.html && parsed.html.trim().length > 0
      ? htmlToCleanMarkdown(parsed.html)
      : (parsed.text ?? "").trim();

  const stableKey =
    parsed.messageId?.trim() ||
    createHash("sha256")
      .update(
        `${parsed.from}\0${parsed.subject}\0${markdownBody.slice(0, 500)}`,
        "utf8",
      )
      .digest("hex")
      .slice(0, 24);

  const batch: CanonicalImportBatch = {
    sourceKind: "newsletter",
    sourceName: `Newsletter: ${author}`,
    documents: [
      {
        externalId: `newsletter:${stableKey}`,
        kind: "newsletter",
        title: parsed.subject.trim(),
        author,
        canonicalUrl: parsed.canonicalUrl ?? null,
        asin: null,
        readingStatus: "inbox",
        brainStatus: "none",
        htmlContent: markdownBody.length > 0 ? markdownBody : null,
        tags: ["newsletter"],
        highlights: [],
      },
    ],
  };

  return {
    inboxSlug,
    markdownBody,
    batch,
  };
}
