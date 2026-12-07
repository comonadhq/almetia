"use client";

import {
  encodeZipArchive,
  type ExportBundleV1,
  listZipBinaryEntries,
  listZipEntries,
  type ZipArchiveEntry,
} from "@almetia/schemas";

export { encodeZipArchive, listZipBinaryEntries, listZipEntries };

export interface ExportZipAssemblyOptions {
  readonly fetchFn?: typeof fetch;
  readonly refreshUrls?: (
    mediaIds: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>;
}

function slugifyFilenameSegment(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : "export";
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const MAX_EXPORT_MEDIA_CONCURRENCY = 4;

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  const view = new Uint8Array(digest);
  let hex = "";
  for (const byte of view) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

async function fetchMediaBlob(
  mediaId: string,
  initialUrl: string,
  fetchFn: typeof fetch,
  refreshUrls?: ExportZipAssemblyOptions["refreshUrls"],
): Promise<Uint8Array> {
  let response = await fetchFn(initialUrl, { method: "GET" });
  if (
    (response.status === 400 ||
      response.status === 401 ||
      response.status === 403) &&
    refreshUrls !== undefined
  ) {
    const refreshed = await refreshUrls([mediaId]);
    const nextUrl = refreshed.get(mediaId);
    if (nextUrl === undefined) {
      throw new Error(
        `Export aborted: could not refresh signed download URL for Document Media ${mediaId}.`,
      );
    }
    response = await fetchFn(nextUrl, { method: "GET" });
  }

  if (!response.ok) {
    throw new Error(
      `Export aborted: failed to download Document Media ${mediaId} (HTTP ${String(response.status)}).`,
    );
  }

  return new Uint8Array(await response.arrayBuffer());
}

export function buildExportZipFilename(bundle: ExportBundleV1): string {
  const datePart = bundle.manifest.exportedAt.slice(0, 10);
  if (bundle.manifest.scope.kind === "project") {
    const slug = slugifyFilenameSegment(bundle.manifest.scope.projectName);
    return `almetia-project-${slug}-${datePart}.zip`;
  }
  return `almetia-space-${datePart}.zip`;
}

export async function assembleExportZipBytes(
  bundle: ExportBundleV1,
  options: ExportZipAssemblyOptions = {},
): Promise<{
  readonly bytes: Uint8Array;
  readonly entryCount: number;
}> {
  const entries: ZipArchiveEntry[] = [...bundle.files];

  if (bundle.manifest.media.length > 0) {
    const fetchFn = options.fetchFn ?? fetch;
    const downloadByMediaId = new Map(
      bundle.mediaDownloads.map((item) => [item.mediaId, item] as const),
    );

    const items = bundle.manifest.media;
    const mediaEntries: ZipArchiveEntry[] = [];
    let nextIndex = 0;
    const workerCount = Math.min(MAX_EXPORT_MEDIA_CONCURRENCY, items.length);

    const runWorker = async (): Promise<void> => {
      const idx = nextIndex;
      if (idx >= items.length) {
        return;
      }
      nextIndex += 1;
      const item = items[idx];
      if (item === undefined) {
        return;
      }
      const download = downloadByMediaId.get(item.id);
      if (download === undefined) {
        throw new Error(
          `Export aborted: missing signed download URL for Document Media ${item.id}.`,
        );
      }

      const blobBytes = await fetchMediaBlob(
        item.id,
        download.url,
        fetchFn,
        options.refreshUrls,
      );
      if (blobBytes.byteLength !== item.byteSize) {
        throw new Error(
          `Export aborted: Document Media ${item.id} byte size mismatch (expected ${String(item.byteSize)}, received ${String(blobBytes.byteLength)}).`,
        );
      }
      const actualHash = await sha256HexBytes(blobBytes);
      if (actualHash !== item.contentHash) {
        throw new Error(
          `Export aborted: Document Media ${item.id} SHA-256 verification failed.`,
        );
      }
      mediaEntries.push({ path: item.path, bytes: blobBytes });
      return runWorker();
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    for (const entry of mediaEntries) {
      entries.push(entry);
    }
  }

  entries.sort((a, b) => compareAscii(a.path, b.path));
  const bytes = encodeZipArchive(entries);
  return { bytes, entryCount: entries.length };
}

export async function downloadExportZip(
  bundle: ExportBundleV1,
  options: ExportZipAssemblyOptions = {},
): Promise<{
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly entryCount: number;
}> {
  const { bytes, entryCount } = await assembleExportZipBytes(bundle, options);
  const filename = buildExportZipFilename(bundle);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: "application/zip" });

  if (
    typeof document !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  return { filename, bytes, entryCount };
}
