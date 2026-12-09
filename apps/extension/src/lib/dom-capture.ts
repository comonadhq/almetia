import {
  inspectImageBytes,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_PER_DOCUMENT,
  MAX_WEB_CLIP_UPLOAD_BYTES,
  type PageCaptureUploadedMedia,
} from "@almetia/schemas";
import {
  createMediaUpload,
  ExtensionApiError,
  type ExtensionConfig,
  type FetchLike,
  finalizeMediaUpload,
  isRetryableCaptureError,
  uploadMediaBytes,
} from "./clipper";

export const DEFAULT_IMAGE_UPLOAD_CONCURRENCY = 3;
export const MAX_MEDIA_HTTP_URL_LENGTH = 2048;

export interface CapturedDomSnapshot {
  readonly mode: "page_as_seen" | "url_only";
  readonly html: string | null;
  readonly htmlByteSize: number;
  readonly candidateImageUrls: readonly string[];
  readonly truncatedToUrlOnly: boolean;
}

export interface FetchedPageImage {
  readonly sourceUrl: string;
  readonly bytes: Uint8Array;
}

export interface UploadedImagesResult {
  readonly uploadedMedia: readonly PageCaptureUploadedMedia[];
  readonly remoteMediaUrls: readonly string[];
  readonly uploadedCount: number;
  readonly deduplicatedCount: number;
  readonly skippedCount: number;
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function resolveCandidateUrl(
  raw: string | null | undefined,
  baseUrl: string,
): string | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:") || lower.startsWith("blob:")) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    if (resolved.href.length > MAX_MEDIA_HTTP_URL_LENGTH) {
      return null;
    }
    return resolved.href;
  } catch {
    return null;
  }
}

function readEffectiveBaseHref(doc: Document, fallbackUrl: string): string {
  const baseEl = doc.querySelector("base[href]");
  const href = baseEl?.getAttribute("href")?.trim();
  if (href === undefined || href.length === 0) return fallbackUrl;
  try {
    const resolved = new URL(href, fallbackUrl);
    if (resolved.protocol === "http:" || resolved.protocol === "https:") {
      return resolved.href;
    }
  } catch {
    return fallbackUrl;
  }
  return fallbackUrl;
}

function removeDomComments(root: Node): void {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    const children = Array.from(current.childNodes);
    for (const child of children) {
      if (child.nodeType === 8) {
        current.removeChild(child);
      } else if (child.childNodes.length > 0) {
        stack.push(child);
      }
    }
  }
}

function serializeDocumentClone(clone: Element, stripStyles: boolean): string {
  for (const el of Array.from(
    clone.querySelectorAll(
      "script, template, iframe, object, embed, [data-almetia-highlight-host]",
    ),
  )) {
    el.remove();
  }
  for (const mark of Array.from(
    clone.querySelectorAll("mark[data-almetia-highlight-id]"),
  )) {
    const parent = mark.parentNode;
    if (parent !== null) {
      while (mark.firstChild !== null) {
        parent.insertBefore(mark.firstChild, mark);
      }
      parent.removeChild(mark);
    }
  }
  if (stripStyles) {
    for (const el of Array.from(
      clone.querySelectorAll("style, link[rel='stylesheet']"),
    )) {
      el.remove();
    }
    for (const el of Array.from(clone.querySelectorAll("[style]"))) {
      el.removeAttribute("style");
    }
  }
  removeDomComments(clone);
  return `<!doctype html>${clone.outerHTML}`;
}

function isDomElement(node: Node): node is Element {
  return (
    node.nodeType === 1 && "querySelectorAll" in node && "outerHTML" in node
  );
}

/** Captures a sanitized DOM snapshot and candidate image URLs without mutating the live page. */
export function captureDocumentHtmlSnapshot(
  doc: Document,
  pageUrl: string,
  maxBytes: number = MAX_WEB_CLIP_UPLOAD_BYTES,
): CapturedDomSnapshot {
  const rootEl = doc.documentElement;
  if (rootEl === null) {
    return {
      mode: "url_only",
      html: null,
      htmlByteSize: 0,
      candidateImageUrls: [],
      truncatedToUrlOnly: true,
    };
  }

  const effectiveBase = readEffectiveBaseHref(doc, pageUrl);
  const liveImages = Array.from(doc.querySelectorAll("img"));
  const candidateSet = new Set<string>();
  const resolvedByIndex = new Map<number, string>();

  for (let idx = 0; idx < liveImages.length; idx += 1) {
    const img = liveImages[idx];
    if (img === undefined) continue;
    const currentSrc =
      "currentSrc" in img && typeof img.currentSrc === "string"
        ? img.currentSrc
        : "";
    const rawCandidate =
      currentSrc.trim().length > 0
        ? currentSrc
        : (img.getAttribute("src") ??
          img.getAttribute("data-src") ??
          img.getAttribute("data-original") ??
          img.getAttribute("data-lazy-src"));
    const resolved = resolveCandidateUrl(rawCandidate, effectiveBase);
    if (resolved !== null) {
      resolvedByIndex.set(idx, resolved);
      if (candidateSet.size < MAX_MEDIA_PER_DOCUMENT) {
        candidateSet.add(resolved);
      }
    }
  }

  const cloneNode = rootEl.cloneNode(true);
  if (!isDomElement(cloneNode)) {
    return {
      mode: "url_only",
      html: null,
      htmlByteSize: 0,
      candidateImageUrls: [],
      truncatedToUrlOnly: true,
    };
  }

  const clonedImages = Array.from(cloneNode.querySelectorAll("img"));
  for (let idx = 0; idx < clonedImages.length; idx += 1) {
    const img = clonedImages[idx];
    const resolved = resolvedByIndex.get(idx);
    if (img !== undefined && resolved !== undefined) {
      img.setAttribute("src", resolved);
    }
  }

  let html = serializeDocumentClone(cloneNode, false);
  let htmlByteSize = utf8ByteLength(html);

  if (htmlByteSize > maxBytes) {
    html = serializeDocumentClone(cloneNode, true);
    htmlByteSize = utf8ByteLength(html);
  }

  if (htmlByteSize > maxBytes) {
    return {
      mode: "url_only",
      html: null,
      htmlByteSize,
      candidateImageUrls: [],
      truncatedToUrlOnly: true,
    };
  }

  return {
    mode: "page_as_seen",
    html,
    htmlByteSize,
    candidateImageUrls: Array.from(candidateSet),
    truncatedToUrlOnly: false,
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i += 1) {
    hex += (view[i] ?? 0).toString(16).padStart(2, "0");
  }
  return hex;
}

function isValidMediaHttpUrl(url: string): boolean {
  if (url.length === 0 || url.length > MAX_MEDIA_HTTP_URL_LENGTH) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Validates, SHA-256 deduplicates, and uploads captured images with bounded concurrency and `remoteMediaUrls` fallback. */
export async function uploadCapturedImages(
  config: ExtensionConfig,
  input: {
    readonly candidateUrls: readonly string[];
    readonly fetchedImages: readonly FetchedPageImage[];
    readonly concurrency?: number;
  },
  fetchImpl: FetchLike = fetch,
): Promise<UploadedImagesResult> {
  const concurrency = Math.max(
    1,
    Math.min(6, input.concurrency ?? DEFAULT_IMAGE_UPLOAD_CONCURRENCY),
  );
  const fetchedByUrl = new Map<string, Uint8Array>();
  for (const item of input.fetchedImages) {
    const trimmed = item.sourceUrl.trim();
    if (!isValidMediaHttpUrl(trimmed) || fetchedByUrl.has(trimmed)) continue;
    fetchedByUrl.set(trimmed, item.bytes);
  }

  const orderedCandidates = Array.from(
    new Set([
      ...input.candidateUrls
        .map((u) => u.trim())
        .filter((u) => isValidMediaHttpUrl(u)),
      ...Array.from(fetchedByUrl.keys()),
    ]),
  ).slice(0, MAX_MEDIA_PER_DOCUMENT);

  const uploadedBySourceUrl = new Map<string, string>();
  const remoteFallbackUrls: string[] = [];
  const inflightByHash = new Map<string, Promise<string | null>>();
  let uploadedCount = 0;
  let deduplicatedCount = 0;
  let skippedCount = 0;
  let fatalApiError: ExtensionApiError | null = null;
  let abortUploads = false;

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < orderedCandidates.length) {
      if (fatalApiError !== null) return;
      const idx = cursor;
      cursor += 1;
      const sourceUrl = orderedCandidates[idx];
      if (sourceUrl === undefined) continue;

      if (abortUploads) {
        remoteFallbackUrls.push(sourceUrl);
        continue;
      }

      const bytes = fetchedByUrl.get(sourceUrl);
      if (bytes === undefined) {
        remoteFallbackUrls.push(sourceUrl);
        continue;
      }

      if (bytes.byteLength === 0 || bytes.byteLength > MAX_MEDIA_BYTES) {
        skippedCount += 1;
        continue;
      }

      const inspected = inspectImageBytes(bytes);
      if (!inspected.ok) {
        skippedCount += 1;
        continue;
      }

      const contentHash = await sha256Hex(bytes);
      const existingPromise = inflightByHash.get(contentHash);
      if (existingPromise !== undefined) {
        const reusedId = await existingPromise;
        if (reusedId !== null) {
          uploadedBySourceUrl.set(sourceUrl, reusedId);
          deduplicatedCount += 1;
        } else {
          remoteFallbackUrls.push(sourceUrl);
        }
        continue;
      }

      const uploadTask = (async (): Promise<string | null> => {
        try {
          const uploadSlot = await createMediaUpload(
            config,
            {
              mimeType: inspected.mimeType,
              byteSize: bytes.byteLength,
              sourceUrl,
            },
            fetchImpl,
          );
          await uploadMediaBytes(
            uploadSlot.uploadUrl,
            bytes,
            inspected.mimeType,
            fetchImpl,
          );
          const finalized = await finalizeMediaUpload(
            config,
            {
              mediaId: uploadSlot.mediaId,
              expectedSha256: contentHash,
            },
            fetchImpl,
          );
          return finalized.media.id;
        } catch (error) {
          if (
            error instanceof ExtensionApiError &&
            (error.isAuthError || error.isLapsedError)
          ) {
            fatalApiError = error;
            abortUploads = true;
          } else if (isRetryableCaptureError(error)) {
            abortUploads = true;
          }
          return null;
        }
      })();

      inflightByHash.set(contentHash, uploadTask);
      const mediaId = await uploadTask;
      if (fatalApiError !== null) return;
      if (mediaId !== null) {
        uploadedBySourceUrl.set(sourceUrl, mediaId);
        uploadedCount += 1;
      } else {
        remoteFallbackUrls.push(sourceUrl);
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, orderedCandidates.length) },
      () => worker(),
    ),
  );

  if (fatalApiError !== null) {
    throw fatalApiError;
  }

  const uploadedMedia: PageCaptureUploadedMedia[] = [];
  for (const sourceUrl of orderedCandidates) {
    const mediaId = uploadedBySourceUrl.get(sourceUrl);
    if (mediaId !== undefined) {
      uploadedMedia.push({ sourceUrl, mediaId });
    }
  }

  return {
    uploadedMedia,
    remoteMediaUrls: remoteFallbackUrls.slice(0, MAX_MEDIA_PER_DOCUMENT),
    uploadedCount,
    deduplicatedCount,
    skippedCount,
  };
}
