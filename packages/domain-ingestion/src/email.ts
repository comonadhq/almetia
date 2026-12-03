import { createHash } from "node:crypto";
import {
  type CanonicalDocument,
  type CanonicalImportBatch,
  detectAttachmentFormat,
  extractEmailAttachment,
  MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES,
  MAX_EMAIL_ATTACHMENT_WIRE_BYTES,
  MAX_EMAIL_ATTACHMENTS,
  type ParsedNewsletterResult,
} from "@almetia/connectors";
import { type AlmetiaDb, projectItems, projects } from "@almetia/db";
import { ProjectEmailAliasSchema } from "@almetia/schemas";
import { and, eq, isNull } from "drizzle-orm";
import {
  BlockedTarget,
  FetchFailed,
  fetchGuardedBinaryResource,
  type GuardedResourceRequestOptions,
} from "./extract";

export class RetryableAttachmentDownloadError extends Error {
  readonly filename: string;
  readonly causeError: unknown;

  constructor(filename: string, message: string, causeError?: unknown) {
    super(
      `Transient download failure for attachment "${filename}": ${message}`,
    );
    this.name = "RetryableAttachmentDownloadError";
    this.filename = filename;
    this.causeError = causeError;
  }
}

export function isRetryableAttachmentDownloadError(error: unknown): boolean {
  if (error instanceof RetryableAttachmentDownloadError) {
    return true;
  }
  if (error instanceof BlockedTarget) {
    return false;
  }
  if (error instanceof FetchFailed) {
    if (error.retryable) return true;
    if (
      error.code === "http_error" &&
      /\b(?:408|429|5\d\d)\b/.test(error.reason)
    ) {
      return true;
    }
    return false;
  }
  return true;
}

const RESEND_RECEIVING_BASE_URL = "https://api.resend.com/emails/receiving";

export interface ResendEmailAttachmentMeta {
  readonly id?: string | undefined;
  readonly filename: string;
  readonly content_type?: string | null | undefined;
  readonly download_url?: string | null | undefined;
  readonly content?: string | null | undefined;
}

export type FetchEmailAttachmentsFn = (
  emailId: string,
) => Promise<readonly ResendEmailAttachmentMeta[]>;

export type DownloadAttachmentBytesFn = (url: string) => Promise<Uint8Array>;

function parseSingleAttachmentMeta(
  raw: unknown,
): ResendEmailAttachmentMeta | null {
  if (typeof raw !== "object" || raw === null) return null;
  const filename = Reflect.get(raw, "filename");
  if (typeof filename !== "string" || filename.trim().length === 0) {
    return null;
  }
  const id = Reflect.get(raw, "id");
  const contentType = Reflect.get(raw, "content_type");
  const downloadUrl = Reflect.get(raw, "download_url");
  const content = Reflect.get(raw, "content");
  return {
    id: typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined,
    filename: filename.trim(),
    content_type:
      typeof contentType === "string" && contentType.trim().length > 0
        ? contentType.trim()
        : null,
    download_url:
      typeof downloadUrl === "string" && downloadUrl.trim().length > 0
        ? downloadUrl.trim()
        : null,
    content:
      typeof content === "string" && content.trim().length > 0
        ? content.trim()
        : null,
  };
}

export function parseResendEmailAttachmentList(
  raw: unknown,
): ResendEmailAttachmentMeta[] {
  const candidates: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === "object" &&
        raw !== null &&
        Array.isArray(Reflect.get(raw, "data"))
      ? (Reflect.get(raw, "data") as unknown[])
      : [];
  const parsed: ResendEmailAttachmentMeta[] = [];
  for (const item of candidates) {
    const meta = parseSingleAttachmentMeta(item);
    if (meta !== null) {
      parsed.push(meta);
    }
  }
  return parsed;
}

export async function fetchResendEmailAttachments(
  emailId: string,
  apiKey: string,
): Promise<readonly ResendEmailAttachmentMeta[]> {
  const response = await fetch(
    `${RESEND_RECEIVING_BASE_URL}/${encodeURIComponent(emailId)}/attachments`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    },
  );
  if (response.status === 404) {
    return [];
  }
  if (!response.ok) {
    throw new Error(
      `Resend Attachments API returned HTTP ${String(response.status)}`,
    );
  }
  const body: unknown = await response.json();
  return parseResendEmailAttachmentList(body);
}

export async function downloadAttachmentBytesGuarded(
  url: string,
  options?: GuardedResourceRequestOptions,
): Promise<Uint8Array> {
  const result = await fetchGuardedBinaryResource(url, {
    ...options,
    requireHttps: true,
    maxBytes: Math.min(
      options?.maxBytes ?? MAX_EMAIL_ATTACHMENT_WIRE_BYTES,
      MAX_EMAIL_ATTACHMENT_WIRE_BYTES,
    ),
  });
  return result.bytes;
}

export interface EmailAttachmentsBuildResult {
  readonly batch: CanonicalImportBatch;
  readonly attachmentsExtracted: number;
  readonly attachmentsSkipped: number;
}

function decodeBase64Bounded(encoded: string): Uint8Array | null {
  const compact = encoded.replace(/\s+/g, "");
  if (compact.length === 0) return null;
  const maxBase64Chars =
    Math.ceil((MAX_EMAIL_ATTACHMENT_WIRE_BYTES * 4) / 3) + 4;
  if (compact.length > maxBase64Chars) {
    return null;
  }
  const buf = Buffer.from(compact, "base64");
  if (buf.byteLength > MAX_EMAIL_ATTACHMENT_WIRE_BYTES) {
    return null;
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export async function buildEmailImportBatchWithAttachments(input: {
  readonly parsedNewsletter: ParsedNewsletterResult;
  readonly emailKey: string;
  readonly attachments: readonly ResendEmailAttachmentMeta[];
  readonly downloadBytes?: DownloadAttachmentBytesFn | undefined;
}): Promise<EmailAttachmentsBuildResult> {
  const parentDoc = input.parsedNewsletter.batch.documents[0];
  if (parentDoc === undefined) {
    return {
      batch: input.parsedNewsletter.batch,
      attachmentsExtracted: 0,
      attachmentsSkipped: input.attachments.length,
    };
  }

  const downloadFn = input.downloadBytes ?? downloadAttachmentBytesGuarded;
  const attachmentDocs: CanonicalDocument[] = [];
  let attachmentsSkipped = 0;
  let totalExtractedBytes = 0;

  const limited = input.attachments.slice(0, MAX_EMAIL_ATTACHMENTS);
  if (input.attachments.length > MAX_EMAIL_ATTACHMENTS) {
    attachmentsSkipped += input.attachments.length - MAX_EMAIL_ATTACHMENTS;
  }

  for (let idx = 0; idx < limited.length; idx += 1) {
    const meta = limited[idx];
    if (meta === undefined) continue;

    if (detectAttachmentFormat(meta.filename, meta.content_type) === null) {
      attachmentsSkipped += 1;
      continue;
    }

    let bytes: Uint8Array | null = null;
    try {
      if (meta.content != null) {
        bytes = decodeBase64Bounded(meta.content);
      } else if (meta.download_url != null) {
        bytes = await downloadFn(meta.download_url);
      }
    } catch (err) {
      if (isRetryableAttachmentDownloadError(err)) {
        const reason =
          err instanceof FetchFailed
            ? `${err.code}: ${err.reason}`
            : err instanceof Error
              ? err.message
              : String(err);
        throw new RetryableAttachmentDownloadError(meta.filename, reason, err);
      }
      attachmentsSkipped += 1;
      continue;
    }

    if (bytes === null || bytes.byteLength === 0) {
      attachmentsSkipped += 1;
      continue;
    }

    const extracted = extractEmailAttachment({
      filename: meta.filename,
      contentType: meta.content_type,
      bytes,
    });
    if (!extracted.ok) {
      attachmentsSkipped += 1;
      continue;
    }

    const extractedByteLength = Buffer.byteLength(
      extracted.markdownBody,
      "utf8",
    );
    if (
      totalExtractedBytes + extractedByteLength >
      MAX_EMAIL_ATTACHMENT_DECOMPRESSED_BYTES
    ) {
      attachmentsSkipped += 1;
      continue;
    }
    totalExtractedBytes += extractedByteLength;

    const digest = createHash("sha256")
      .update(
        `${input.emailKey}\0${meta.id ?? String(idx)}\0${meta.filename}`,
        "utf8",
      )
      .digest("hex")
      .slice(0, 24);

    attachmentDocs.push({
      externalId: `email-attachment:${digest}`,
      kind: extracted.documentKind,
      title: extracted.title,
      author: extracted.author ?? parentDoc.author,
      canonicalUrl: null,
      asin: null,
      readingStatus: "inbox",
      brainStatus: "none",
      htmlContent: extracted.markdownBody,
      contentFormat: "text",
      tags: ["email-attachment", extracted.format],
      highlights: [],
    });
  }

  const includeParent =
    input.parsedNewsletter.markdownBody.length > 0 ||
    attachmentDocs.length === 0;
  const documents: CanonicalDocument[] = includeParent
    ? [parentDoc, ...attachmentDocs]
    : attachmentDocs;

  return {
    batch: {
      ...input.parsedNewsletter.batch,
      documents,
    },
    attachmentsExtracted: attachmentDocs.length,
    attachmentsSkipped,
  };
}

export interface EmailProjectAliasResolution {
  readonly activeProjectId: string | null;
  readonly resolvedToInbox: boolean;
}

export async function resolveEmailProjectAliasInTx(
  tx: AlmetiaDb,
  spaceId: string,
  rawAlias: string | null,
): Promise<EmailProjectAliasResolution> {
  if (rawAlias === null) {
    return { activeProjectId: null, resolvedToInbox: false };
  }
  const checked = ProjectEmailAliasSchema.safeParse(rawAlias);
  if (!checked.success) {
    return { activeProjectId: null, resolvedToInbox: true };
  }
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.spaceId, spaceId),
        eq(projects.emailAlias, checked.data),
        isNull(projects.deletedAt),
      ),
    )
    .limit(1)
    .for("share");
  const found = rows[0];
  if (found === undefined) {
    return { activeProjectId: null, resolvedToInbox: true };
  }
  return { activeProjectId: found.id, resolvedToInbox: false };
}

export async function attachDocumentsToProjectInTx(
  tx: AlmetiaDb,
  spaceId: string,
  projectId: string | null,
  documentIds: readonly string[],
): Promise<void> {
  if (projectId === null || documentIds.length === 0) return;
  for (const documentId of new Set(documentIds)) {
    await tx
      .insert(projectItems)
      .values({
        spaceId,
        projectId,
        documentId,
        highlightId: null,
        noteId: null,
      })
      .onConflictDoNothing();
  }
}
