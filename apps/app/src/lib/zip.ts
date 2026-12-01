"use client";

import {
  encodeZipArchive,
  type ExportBundleV1,
  listZipEntries,
} from "@almetia/schemas";

export { encodeZipArchive, listZipEntries };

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

export function buildExportZipFilename(bundle: ExportBundleV1): string {
  const datePart = bundle.manifest.exportedAt.slice(0, 10);
  if (bundle.manifest.scope.kind === "project") {
    const slug = slugifyFilenameSegment(bundle.manifest.scope.projectName);
    return `almetia-project-${slug}-${datePart}.zip`;
  }
  return `almetia-space-${datePart}.zip`;
}

export function downloadExportZip(bundle: ExportBundleV1): {
  readonly filename: string;
  readonly bytes: Uint8Array;
} {
  const bytes = encodeZipArchive(bundle.files);
  const filename = buildExportZipFilename(bundle);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: "application/zip" });

  if (
    typeof document !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    if (typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(objectUrl);
    }
  }

  return { filename, bytes };
}
