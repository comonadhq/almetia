import {
  extensionForMediaMime,
  type ImageCaptureProvider,
  type ImageCaptureResult,
  ImageCaptureResultSchema,
  inspectImageBytes,
  MAX_MEDIA_BYTES,
  MediaCreateUploadResultSchema,
  MediaFinalizeResultSchema,
  MediaMimeSchema,
  type SyncPushOp,
  SyncPushOpSchema,
} from "@almetia/schemas";
import type { LocalSpaceStore, SyncFetch } from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  ALMETIA_APP_GROUP_ID,
  type AppGroupFileBackend,
  createNativeAppGroupBackend,
} from "../../modules/almetia-app-group/src";

import {
  getMobileSyncEpoch,
  isMobileSyncInvalidated,
  MobileSyncAbortedError,
  raceMobileSyncWithAbort,
  runWithMobileSyncAbort,
  serializeMobileSync,
} from "./sync-lifecycle";
import type { ShareIntentImageFile } from "./share-intent-guard";

export {
  ALMETIA_APP_GROUP_ID,
  type AppGroupFileBackend,
  createNativeAppGroupBackend,
};

export const PROJECTS_SNAPSHOT_FILE = "projects-snapshot.json";
export const RECENT_PROJECTS_FILE = "recent-projects.json";
export const MAX_RECENT_PROJECTS = 4;
export const PENDING_CAPTURES_DIR = "pending-captures";
export const PENDING_MEDIA_DIR = "pending-media";
export const QUARANTINE_DIR = "quarantine";

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.byteLength;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < len ? (bytes[i + 1] ?? 0) : 0;
    const b2 = i + 2 < len ? (bytes[i + 2] ?? 0) : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >>> 18) & 0x3f] ?? "";
    out += BASE64_ALPHABET[(triplet >>> 12) & 0x3f] ?? "";
    out += i + 1 < len ? (BASE64_ALPHABET[(triplet >>> 6) & 0x3f] ?? "") : "=";
    out += i + 2 < len ? (BASE64_ALPHABET[triplet & 0x3f] ?? "") : "=";
  }
  return out;
}

export function decodeBase64ToBytes(raw: string): Uint8Array | null {
  const cleaned = raw.replace(/\s+/g, "");
  if (cleaned.length === 0) {
    return new Uint8Array(0);
  }
  if (cleaned.length % 4 !== 0) {
    return null;
  }
  let padding = 0;
  if (cleaned.endsWith("==")) {
    padding = 2;
  } else if (cleaned.endsWith("=")) {
    padding = 1;
  }
  const outputLength = (cleaned.length / 4) * 3 - padding;
  const output = new Uint8Array(outputLength);
  let outOffset = 0;
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const c3 = cleaned.charCodeAt(i + 3);
    const v0 = c0 < 128 ? (BASE64_LOOKUP[c0] ?? -1) : -1;
    const v1 = c1 < 128 ? (BASE64_LOOKUP[c1] ?? -1) : -1;
    const isPad2 = c2 === 61 && i + 4 === cleaned.length && c3 === 61;
    const isPad3 = c3 === 61 && i + 4 === cleaned.length;
    const v2 = isPad2 ? 0 : c2 < 128 ? (BASE64_LOOKUP[c2] ?? -1) : -1;
    const v3 = isPad3 ? 0 : c3 < 128 ? (BASE64_LOOKUP[c3] ?? -1) : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      return null;
    }
    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outOffset < outputLength) {
      output[outOffset] = (triplet >>> 16) & 0xff;
      outOffset += 1;
    }
    if (outOffset < outputLength) {
      output[outOffset] = (triplet >>> 8) & 0xff;
      outOffset += 1;
    }
    if (outOffset < outputLength) {
      output[outOffset] = triplet & 0xff;
      outOffset += 1;
    }
  }
  return output;
}

async function computeOptionalSha256Hex(
  bytes: Uint8Array,
): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined || typeof subtle.digest !== "function") {
    return undefined;
  }
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await subtle.digest("SHA-256", copy.buffer);
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    return undefined;
  }
}

const SafeHttpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "URL must use http or https");

export const ActiveProjectSummarySchema = z.strictObject({
  id: z.uuid(),
  name: z.string().trim().min(1).max(200),
});
export type ActiveProjectSummary = z.infer<typeof ActiveProjectSummarySchema>;

export const ProjectsSnapshotSchema = z.strictObject({
  version: z.literal(1),
  spaceId: z.uuid(),
  updatedAt: z.string().min(1),
  projects: z.array(ActiveProjectSummarySchema),
});
export type ProjectsSnapshot = z.infer<typeof ProjectsSnapshotSchema>;

export const RecentProjectsSchema = z.strictObject({
  version: z.literal(1),
  spaceId: z.uuid(),
  updatedAt: z.string().min(1),
  projectIds: z.array(z.uuid()).max(MAX_RECENT_PROJECTS),
});
export type RecentProjectsRecord = z.infer<typeof RecentProjectsSchema>;

export function mergeRecentProjectIds(
  current: readonly string[],
  projectId: string,
  maxCount: number = MAX_RECENT_PROJECTS,
): readonly string[] {
  const next: string[] = [projectId];
  const seen = new Set<string>([projectId]);
  for (const id of current) {
    if (seen.has(id)) continue;
    seen.add(id);
    next.push(id);
    if (next.length >= maxCount) break;
  }
  return next.slice(0, maxCount);
}

export function pruneRecentProjectIds(
  record: RecentProjectsRecord | null,
  spaceId: string,
  activeProjectIds: ReadonlySet<string>,
): readonly string[] {
  if (record === null || record.spaceId !== spaceId) {
    return [];
  }
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const id of record.projectIds) {
    if (!activeProjectIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    kept.push(id);
    if (kept.length >= MAX_RECENT_PROJECTS) break;
  }
  return kept;
}

export function parseRecentProjects(
  rawJson: string,
  expectedSpaceId: string,
): RecentProjectsRecord | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const parsed = RecentProjectsSchema.safeParse(decoded);
  if (!parsed.success || parsed.data.spaceId !== expectedSpaceId) {
    return null;
  }
  return parsed.data;
}

export async function readRecentProjects(
  spaceId: string,
  backend?: AppGroupFileBackend | null,
): Promise<readonly string[]> {
  const resolved = resolveAppGroupBackend(backend);
  if (resolved === null) {
    return [];
  }
  const raw = await resolved.readFile(RECENT_PROJECTS_FILE);
  if (raw === null) {
    return [];
  }
  const parsed = parseRecentProjects(raw, spaceId);
  return parsed?.projectIds ?? [];
}

function parseIsoMs(value: string): number | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export interface DrainedProjectSelection {
  readonly captureId: string;
  readonly projectId: string;
  readonly createdAt: string;
}

export async function reconcileRecentProjectsFromDrained(options: {
  readonly spaceId: string;
  readonly selections: readonly DrainedProjectSelection[];
  readonly backend?: AppGroupFileBackend | null;
}): Promise<RecentProjectsRecord | null> {
  if (options.selections.length === 0) {
    return null;
  }
  const resolved = resolveAppGroupBackend(options.backend);
  if (resolved === null) {
    return null;
  }
  try {
    const raw = await resolved.readFile(RECENT_PROJECTS_FILE);
    const existing =
      raw !== null ? parseRecentProjects(raw, options.spaceId) : null;
    const existingMs =
      existing !== null ? parseIsoMs(existing.updatedAt) : null;

    const eligible = options.selections.filter((entry) => {
      if (existing === null || existingMs === null) {
        return true;
      }
      const entryMs = parseIsoMs(entry.createdAt);
      return entryMs !== null && entryMs > existingMs;
    });
    if (eligible.length === 0) {
      return existing;
    }

    const chronological = [...eligible].sort((left, right) => {
      const leftMs = parseIsoMs(left.createdAt);
      const rightMs = parseIsoMs(right.createdAt);
      if (leftMs !== null && rightMs !== null && leftMs !== rightMs) {
        return leftMs - rightMs;
      }
      const byIso = left.createdAt.localeCompare(right.createdAt);
      return byIso !== 0
        ? byIso
        : left.captureId.localeCompare(right.captureId);
    });

    let nextIds: readonly string[] = existing?.projectIds ?? [];
    let latestUpdatedAt =
      existing?.updatedAt ??
      chronological[0]?.createdAt ??
      new Date().toISOString();
    for (const entry of chronological) {
      nextIds = mergeRecentProjectIds(nextIds, entry.projectId);
      latestUpdatedAt = entry.createdAt;
    }

    const record = RecentProjectsSchema.parse({
      version: 1,
      spaceId: options.spaceId,
      updatedAt: latestUpdatedAt,
      projectIds: [...nextIds],
    });
    const written = await resolved.writeFileAtomic(
      RECENT_PROJECTS_FILE,
      JSON.stringify(record),
    );
    return written ? record : null;
  } catch {
    return null;
  }
}

export interface RecordRecentProjectOptions {
  readonly spaceId: string;
  readonly projectId: string;
  readonly backend?: AppGroupFileBackend | null;
  readonly nowIso?: string;
}

export async function recordRecentProject(
  options: RecordRecentProjectOptions,
): Promise<RecentProjectsRecord | null> {
  const resolved = resolveAppGroupBackend(options.backend);
  if (resolved === null) {
    return null;
  }
  try {
    const existing = await readRecentProjects(options.spaceId, resolved);
    const nextIds = mergeRecentProjectIds(existing, options.projectId);
    const record = RecentProjectsSchema.parse({
      version: 1,
      spaceId: options.spaceId,
      updatedAt: options.nowIso ?? new Date().toISOString(),
      projectIds: [...nextIds],
    });
    const written = await resolved.writeFileAtomic(
      RECENT_PROJECTS_FILE,
      JSON.stringify(record),
    );
    return written ? record : null;
  } catch {
    return null;
  }
}

const BaseShareFields = {
  version: z.literal(1),
  captureId: z.uuid(),
  spaceId: z.uuid(),
  projectId: z.uuid().nullable().optional(),
  createdAt: z.string().min(1),
  note: z.string().max(20_000).nullable().optional(),
};

export const AppGroupUrlShareItemSchema = z.strictObject({
  ...BaseShareFields,
  kind: z.literal("url"),
  url: SafeHttpUrlSchema,
  title: z.string().max(500).nullable().optional(),
});

const PassageSourceUrlSchema = z
  .string()
  .trim()
  .refine((value) => /^https?:\/\//i.test(value), {
    message: "Source URL must use http or https",
  })
  .transform((value) => {
    const parsed = SafeHttpUrlSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  });

export const AppGroupPassageShareItemSchema = z.strictObject({
  ...BaseShareFields,
  kind: z.literal("passage"),
  text: z.string().trim().min(1).max(20_000),
  sourceUrl: PassageSourceUrlSchema.nullable().optional(),
  sourceTitle: z.string().max(512).nullable().optional(),
});

const SafePendingMediaFileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(
    /^[a-zA-Z0-9._-]+$/,
    "Media file name must not contain path separators",
  )
  .refine(
    (name) => !name.startsWith(".") && !name.includes(".."),
    "Media file name must not use relative segments",
  );

export const AppGroupImageShareItemSchema = z.strictObject({
  ...BaseShareFields,
  kind: z.literal("image"),
  mediaFileName: SafePendingMediaFileNameSchema,
  provider: z.literal("api").optional(),
  mediaId: z.uuid().optional(),
  mimeType: MediaMimeSchema,
  byteSize: z.number().int().min(1).max(MAX_MEDIA_BYTES),
  width: z.number().int().positive().max(65_535).nullable().optional(),
  height: z.number().int().positive().max(65_535).nullable().optional(),
  title: z.string().max(500).nullable().optional(),
  caption: z.string().max(20_000).nullable().optional(),
});
export type AppGroupImageShareItem = z.infer<
  typeof AppGroupImageShareItemSchema
>;

export const AppGroupShareItemSchema = z.discriminatedUnion("kind", [
  AppGroupUrlShareItemSchema,
  AppGroupPassageShareItemSchema,
  AppGroupImageShareItemSchema,
]);
export type AppGroupShareItem = z.infer<typeof AppGroupShareItemSchema>;

function extractSafeMediaFileNameFromRawJson(rawJson: string): string | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    !("mediaFileName" in decoded)
  ) {
    return null;
  }
  const parsed = SafePendingMediaFileNameSchema.safeParse(
    decoded.mediaFileName,
  );
  return parsed.success ? parsed.data : null;
}

export type ParseAppGroupCaptureResult =
  | { readonly ok: true; readonly item: AppGroupShareItem }
  | { readonly ok: false; readonly reason: string };

export function parseAppGroupCapture(
  rawJson: string,
): ParseAppGroupCaptureResult {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Error
          ? `invalid_json: ${error.message}`
          : "invalid_json",
    };
  }
  const parsed = AppGroupShareItemSchema.safeParse(decoded);
  if (!parsed.success) {
    return {
      ok: false,
      reason: `invalid_schema: ${parsed.error.issues[0]?.message ?? "invalid capture payload"}`,
    };
  }
  return { ok: true, item: parsed.data };
}

export function buildSyncOpFromShareItem(
  item: AppGroupShareItem,
):
  | { readonly ok: true; readonly op: SyncPushOp }
  | { readonly ok: false; readonly reason: string } {
  let candidate: unknown;
  switch (item.kind) {
    case "url": {
      const trimmedTitle = item.title?.trim() ?? "";
      candidate = {
        clientOpId: item.captureId,
        kind: "capture.create",
        provider: "ios_share",
        url: item.url,
        ...(trimmedTitle.length > 0
          ? { title: trimmedTitle.slice(0, 500) }
          : {}),
        readingStatus: "inbox",
        tags: [],
        ...(item.projectId !== undefined && item.projectId !== null
          ? { projectId: item.projectId }
          : {}),
        fallbackToInbox: true,
      };
      break;
    }
    case "passage": {
      const trimmedNote = item.note?.trim() ?? "";
      const trimmedSourceTitle = item.sourceTitle?.trim() ?? "";
      const safeSourceUrl =
        item.sourceUrl !== undefined &&
        item.sourceUrl !== null &&
        SafeHttpUrlSchema.safeParse(item.sourceUrl).success
          ? item.sourceUrl
          : null;
      candidate = {
        clientOpId: item.captureId,
        kind: "highlight.standalone.create",
        text: item.text,
        provenance: "unverified",
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
        ...(trimmedSourceTitle.length > 0
          ? { attributedWork: trimmedSourceTitle.slice(0, 512) }
          : {}),
        ...(safeSourceUrl !== null ? { attributedUrl: safeSourceUrl } : {}),
        ...(item.projectId !== undefined && item.projectId !== null
          ? { projectId: item.projectId, fallbackToInbox: true }
          : {}),
      };
      break;
    }
    case "image": {
      return {
        ok: false,
        reason: "image_requires_online_upload",
      };
    }
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }

  const parsed = SyncPushOpSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      reason: `invalid_sync_op: ${parsed.error.issues[0]?.message ?? "validation failed"}`,
    };
  }
  return { ok: true, op: parsed.data };
}

export function buildActiveProjectsSnapshot(
  store: LocalSpaceStore,
  spaceId: string,
  nowIso: string = new Date().toISOString(),
): ProjectsSnapshot {
  const activeProjects = store
    .listProjects()
    .filter((project) => project.status === "active")
    .map((project) => ({
      id: project.id,
      name: project.name.trim(),
    }))
    .filter((project) => project.name.length > 0)
    .sort((left, right) => {
      const byName = left.name.localeCompare(right.name, undefined, {
        sensitivity: "base",
      });
      return byName !== 0 ? byName : left.id.localeCompare(right.id);
    });

  return ProjectsSnapshotSchema.parse({
    version: 1,
    spaceId,
    updatedAt: nowIso,
    projects: activeProjects,
  });
}

export interface ImageShareBackend extends AppGroupFileBackend {
  readonly writeBinaryFile: (
    path: string,
    bytes: Uint8Array,
  ) => void | Promise<void>;
  readonly readBinaryFile?: (path: string) => Promise<Uint8Array | null>;
}

interface ShareDirectory {
  readonly exists: boolean;
  create(options: { intermediates: true; idempotent: true }): void;
  delete(): void;
  list(): readonly { readonly name: string }[];
}

interface ShareFile {
  readonly exists: boolean;
  readonly parentDirectory: ShareDirectory;
  write(data: string | Uint8Array): Promise<void>;
  move(target: ShareFile, options: { overwrite: true }): Promise<void>;
  text(): Promise<string>;
  base64(): Promise<string>;
  bytes(): Promise<Uint8Array>;
  delete(): void;
}

interface ShareFileSystem {
  readonly Directory: new (
    root: ShareDirectory,
    path: string,
  ) => ShareDirectory;
  readonly File: new (root: ShareDirectory, path: string) => ShareFile;
  readonly Paths: { readonly document: ShareDirectory };
}

function documentShareBackend(): ImageShareBackend {
  const {
    Directory,
    File,
    Paths,
  }: ShareFileSystem = require("expo-file-system");
  const root = new Directory(Paths.document, "share-staging");
  const file = (path: string) => new File(root, path);
  async function write(path: string, data: Uint8Array | string) {
    const destination = file(path);
    destination.parentDirectory.create({
      intermediates: true,
      idempotent: true,
    });
    const temp = file(path + ".tmp");
    try {
      await temp.write(data);
      await temp.move(destination, { overwrite: true });
    } catch (error) {
      if (temp.exists) temp.delete();
      throw error;
    }
  }
  return {
    writeBinaryFile: write,
    async writeFileAtomic(path, data) {
      await write(path, data);
      return true;
    },
    async readFile(path) {
      const source = file(path);
      return source.exists ? source.text() : null;
    },
    async readFileBase64(path) {
      const source = file(path);
      return source.exists ? source.base64() : null;
    },
    async readBinaryFile(path) {
      const source = file(path);
      return source.exists ? source.bytes() : null;
    },
    async listFiles(path) {
      const dir = new Directory(root, path);
      return dir.exists ? dir.list().map((entry) => entry.name) : [];
    },
    async deleteFile(path) {
      const entry = file(path);
      if (entry.exists) entry.delete();
      return true;
    },
    async moveFileAtomic(from, to) {
      const source = file(from);
      if (source.exists === false) return false;
      const target = file(to);
      target.parentDirectory.create({ intermediates: true, idempotent: true });
      await source.move(target, { overwrite: true });
      return true;
    },
    async wipeQueue() {
      if (root.exists) root.delete();
      return true;
    },
  };
}

let defaultImageShareBackendOverride: ImageShareBackend | null | undefined;

export function setDefaultImageShareBackendForTests(
  backend: ImageShareBackend | null | undefined,
): void {
  defaultImageShareBackendOverride = backend;
}

function resolveImageShareBackend(): ImageShareBackend | undefined {
  if (defaultImageShareBackendOverride !== undefined) {
    return defaultImageShareBackendOverride ?? undefined;
  }
  if (Reflect.has(globalThis, "expo") === false) return undefined;
  return documentShareBackend();
}

const ShareImageMetadataSchema = AppGroupImageShareItemSchema.pick({
  width: true,
  height: true,
  mimeType: true,
}).extend({
  size: AppGroupImageShareItemSchema.shape.byteSize.nullish(),
});

export async function readShareImage(
  file: ShareIntentImageFile,
  read: (uri: string) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const { width, height, size } = file;
  const metadata = ShareImageMetadataSchema.safeParse({
    width,
    height,
    size,
    mimeType: file.mimeType.trim().toLowerCase(),
  });
  if (metadata.success === false) {
    throw new Error(
      "Invalid image format, size or dimensions. Choose an image up to 10 MiB.",
    );
  }
  const path = file.path.trim();
  if (/^(?:\/|file:\/\/|content:\/\/)/i.test(path) === false)
    throw new Error("Select a local image and share the image again.");
  let bytes: Uint8Array;
  try {
    bytes = await read(path.startsWith("/") ? "file://" + path : path);
  } catch {
    throw new Error("Cannot read the selected file. Share the image again.");
  }
  const inspected = inspectImageBytes(bytes);
  if (inspected.ok === false)
    throw new Error("Invalid image: " + inspected.message);
  if (
    metadata.data.mimeType !== inspected.mimeType ||
    (size != null && size !== inspected.byteSize) ||
    (width != null && width !== inspected.width) ||
    (height != null && height !== inspected.height)
  ) {
    throw new Error(
      "Image metadata does not match the file. Share the image again.",
    );
  }
  return bytes;
}

async function readStagedBytes(
  backend: AppGroupFileBackend & Pick<ImageShareBackend, "readBinaryFile">,
  path: string,
) {
  if (backend.readBinaryFile) return backend.readBinaryFile(path);
  const encoded = await backend.readFileBase64(path);
  return encoded === null ? null : decodeBase64ToBytes(encoded);
}

export async function stageImageShare(options: {
  readonly backend: ImageShareBackend;
  readonly captureId: string;
  readonly spaceId: string;
  readonly createdAt: string;
  readonly bytes: Uint8Array;
  readonly projectId?: string | null;
  readonly title?: string | null;
  readonly caption?: string | null;
  readonly isAuthorized?: () => boolean;
}): Promise<
  | { readonly status: "staged" }
  | { readonly status: "invalid_media"; readonly reason: string }
> {
  const { backend, bytes, captureId, spaceId } = options;
  const inspected = inspectImageBytes(bytes);
  if (inspected.ok === false)
    return { status: "invalid_media", reason: inspected.message };
  const item = AppGroupImageShareItemSchema.parse({
    version: 1,
    kind: "image",
    provider: "api",
    captureId,
    spaceId,
    createdAt: options.createdAt,
    mediaFileName: captureId + "." + extensionForMediaMime(inspected.mimeType),
    mimeType: inspected.mimeType,
    width: inspected.width,
    height: inspected.height,
    byteSize: inspected.byteSize,
    projectId: options.projectId,
    title: options.title?.trim().slice(0, 500),
    caption: options.caption?.trim().slice(0, 20000),
  });
  const existing = await backend.readFile(
    PENDING_CAPTURES_DIR + "/" + captureId + ".json",
  );
  if (existing !== null) {
    const parsed = parseAppGroupCapture(existing);
    if (
      parsed.ok &&
      parsed.item.kind === "image" &&
      parsed.item.spaceId === spaceId &&
      parsed.item.captureId === captureId
    ) {
      const existingMediaPath =
        PENDING_MEDIA_DIR + "/" + parsed.item.mediaFileName;
      const existingBytes = await readStagedBytes(backend, existingMediaPath);
      const matchesSubmittedBytes =
        existingBytes !== null &&
        existingBytes.length === bytes.length &&
        !existingBytes.some((byte, index) => byte !== bytes[index]);
      if (matchesSubmittedBytes) {
        return { status: "staged" };
      }
      const matchesManifestMedia =
        parsed.item.mediaFileName === item.mediaFileName &&
        parsed.item.mimeType === item.mimeType &&
        parsed.item.byteSize === item.byteSize &&
        parsed.item.width === item.width &&
        parsed.item.height === item.height;
      if (matchesManifestMedia) {
        if (options.isAuthorized?.() === false) {
          throw new MobileSyncAbortedError();
        }
        try {
          await backend.writeBinaryFile(existingMediaPath, bytes);
          const repaired = await readStagedBytes(backend, existingMediaPath);
          if (
            repaired === null ||
            repaired.length !== bytes.length ||
            repaired.some((byte, index) => byte !== bytes[index])
          ) {
            throw new Error("Could not verify the staged image.");
          }
          if (options.isAuthorized?.() === false) {
            throw new MobileSyncAbortedError();
          }
          return { status: "staged" };
        } catch (error) {
          await backend.deleteFile(existingMediaPath);
          throw error;
        }
      }
      if (
        existingBytes !== null &&
        existingBytes.length === parsed.item.byteSize &&
        inspectImageBytes(existingBytes).ok
      ) {
        return { status: "staged" };
      }
    }
    throw new Error("The pending image belongs to another capture.");
  }
  if (options.isAuthorized?.() === false) {
    throw new MobileSyncAbortedError();
  }
  const path = PENDING_MEDIA_DIR + "/" + item.mediaFileName;
  try {
    await backend.writeBinaryFile(path, bytes);
    const saved = await readStagedBytes(backend, path);
    if (
      saved === null ||
      saved.length !== bytes.length ||
      saved.some((byte, index) => byte !== bytes[index])
    )
      throw new Error("Could not verify the staged image.");
    if (options.isAuthorized?.() === false) throw new MobileSyncAbortedError();
    await writePendingCaptureAtomic(backend, item);
    return { status: "staged" };
  } catch (error) {
    await backend.deleteFile(path);
    throw error;
  }
}

let defaultAppGroupBackendOverride: AppGroupFileBackend | null | undefined;

export function setDefaultAppGroupBackendForTests(
  backend: AppGroupFileBackend | null | undefined,
): void {
  defaultAppGroupBackendOverride = backend;
}

export function resolveAppGroupBackend(
  backend?: AppGroupFileBackend | null,
): AppGroupFileBackend | null {
  if (backend !== undefined) {
    return backend;
  }
  if (defaultAppGroupBackendOverride !== undefined) {
    return defaultAppGroupBackendOverride;
  }
  return (
    createNativeAppGroupBackend(ALMETIA_APP_GROUP_ID) ??
    resolveImageShareBackend() ??
    null
  );
}

function resolvePendingCaptureBackends(
  backend?: AppGroupFileBackend | null,
): readonly AppGroupFileBackend[] {
  if (backend !== undefined) {
    return backend === null ? [] : [backend];
  }
  const primary =
    defaultAppGroupBackendOverride !== undefined
      ? defaultAppGroupBackendOverride
      : createNativeAppGroupBackend(ALMETIA_APP_GROUP_ID);
  const imageShare = resolveImageShareBackend() ?? null;
  const backends: AppGroupFileBackend[] = [];
  if (primary !== null) {
    backends.push(primary);
  }
  if (imageShare !== null && imageShare !== primary) {
    backends.push(imageShare);
  }
  return backends;
}

export interface SyncProjectsSnapshotOptions {
  readonly store: LocalSpaceStore;
  readonly spaceId: string | null;
  readonly backend?: AppGroupFileBackend | null;
  readonly nowIso?: string;
  readonly signal?: AbortSignal;
}

export type SyncProjectsSnapshotResult =
  | {
      readonly status: "written";
      readonly spaceId: string;
      readonly projectCount: number;
    }
  | { readonly status: "cleared" }
  | { readonly status: "unavailable" };

export async function clearProjectsSnapshot(
  backend?: AppGroupFileBackend | null,
): Promise<boolean> {
  const resolved = resolveAppGroupBackend(backend);
  if (resolved === null) {
    return true;
  }
  const snapshotCleared = await resolved.deleteFile(PROJECTS_SNAPSHOT_FILE);
  const recentsCleared = await resolved.deleteFile(RECENT_PROJECTS_FILE);
  return snapshotCleared && recentsCleared;
}

export async function syncProjectsSnapshot(
  options: SyncProjectsSnapshotOptions,
): Promise<SyncProjectsSnapshotResult> {
  if (options.signal?.aborted) {
    return { status: "unavailable" };
  }
  const backend = resolveAppGroupBackend(options.backend);
  if (backend === null) {
    return { status: "unavailable" };
  }
  if (options.spaceId === null || options.spaceId.trim().length === 0) {
    const snapshotCleared = await backend.deleteFile(PROJECTS_SNAPSHOT_FILE);
    const recentsCleared = await backend.deleteFile(RECENT_PROJECTS_FILE);
    return snapshotCleared && recentsCleared
      ? { status: "cleared" }
      : { status: "unavailable" };
  }

  const snapshot = buildActiveProjectsSnapshot(
    options.store,
    options.spaceId,
    options.nowIso,
  );
  if (options.signal?.aborted) {
    return { status: "unavailable" };
  }
  const wroteSnapshot = await backend.writeFileAtomic(
    PROJECTS_SNAPSHOT_FILE,
    JSON.stringify(snapshot),
  );
  if (!wroteSnapshot) {
    return { status: "unavailable" };
  }
  const rawRecents = await backend.readFile(RECENT_PROJECTS_FILE);
  if (rawRecents !== null) {
    const parsedRecents = parseRecentProjects(rawRecents, snapshot.spaceId);
    const activeIds = new Set(snapshot.projects.map((p) => p.id));
    const prunedIds = pruneRecentProjectIds(
      parsedRecents,
      snapshot.spaceId,
      activeIds,
    );
    if (prunedIds.length === 0) {
      await backend.deleteFile(RECENT_PROJECTS_FILE);
    } else if (
      parsedRecents === null ||
      prunedIds.length !== parsedRecents.projectIds.length ||
      prunedIds.some((id, idx) => id !== parsedRecents.projectIds[idx])
    ) {
      await backend.writeFileAtomic(
        RECENT_PROJECTS_FILE,
        JSON.stringify(
          RecentProjectsSchema.parse({
            version: 1,
            spaceId: snapshot.spaceId,
            updatedAt: snapshot.updatedAt,
            projectIds: [...prunedIds],
          }),
        ),
      );
    }
  }
  return {
    status: "written",
    spaceId: snapshot.spaceId,
    projectCount: snapshot.projects.length,
  };
}

export function isEligibleCaptureFileName(fileName: string): boolean {
  if (
    fileName.length === 0 ||
    fileName.startsWith(".") ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("..")
  ) {
    return false;
  }
  return fileName.endsWith(".json");
}

export interface DrainShareItemOptions {
  readonly fileName: string;
  readonly store: LocalSpaceStore;
  readonly authorizedSpaceId: string;
  readonly backend: AppGroupFileBackend;
  readonly verifyAuthorizedSpace?: () => string | null;
  readonly signal?: AbortSignal;
  readonly skipRecentProjectRecord?: boolean;
}

export type DrainShareItemResult =
  | {
      readonly status: "enqueued";
      readonly fileName: string;
      readonly captureId: string;
      readonly opKind: "capture.create" | "highlight.standalone.create";
      readonly projectId?: string;
      readonly createdAt: string;
    }
  | {
      readonly status: "deferred_image";
      readonly fileName: string;
      readonly captureId: string;
    }
  | {
      readonly status: "duplicate";
      readonly fileName: string;
      readonly captureId: string;
    }
  | {
      readonly status: "already_acked";
      readonly fileName: string;
    }
  | {
      readonly status: "quarantined";
      readonly fileName: string;
      readonly reason: string;
    }
  | {
      readonly status: "rejected_foreign_space";
      readonly fileName: string;
      readonly captureId: string;
      readonly itemSpaceId: string;
    }
  | {
      readonly status: "aborted";
      readonly fileName: string;
    };

export async function drainShareItem(
  options: DrainShareItemOptions,
): Promise<DrainShareItemResult> {
  if (options.signal?.aborted) {
    return { status: "aborted", fileName: options.fileName };
  }
  if (!isEligibleCaptureFileName(options.fileName)) {
    return { status: "already_acked", fileName: options.fileName };
  }

  const pendingPath = `${PENDING_CAPTURES_DIR}/${options.fileName}`;
  const raw = await options.backend.readFile(pendingPath);
  if (raw === null) {
    return { status: "already_acked", fileName: options.fileName };
  }

  if (options.signal?.aborted) {
    return { status: "aborted", fileName: options.fileName };
  }

  const parsed = parseAppGroupCapture(raw);
  if (!parsed.ok) {
    const moved = await options.backend.moveFileAtomic(
      pendingPath,
      `${QUARANTINE_DIR}/${options.fileName}`,
    );
    if (!moved) {
      return { status: "already_acked", fileName: options.fileName };
    }
    const orphanMediaFile = extractSafeMediaFileNameFromRawJson(raw);
    if (orphanMediaFile !== null) {
      await options.backend.deleteFile(
        `${PENDING_MEDIA_DIR}/${orphanMediaFile}`,
      );
    }
    return {
      status: "quarantined",
      fileName: options.fileName,
      reason: parsed.reason,
    };
  }

  const { item } = parsed;
  const currentSpaceId =
    options.verifyAuthorizedSpace !== undefined
      ? options.verifyAuthorizedSpace()
      : options.authorizedSpaceId;
  if (
    options.signal?.aborted ||
    currentSpaceId === null ||
    currentSpaceId !== options.authorizedSpaceId
  ) {
    return { status: "aborted", fileName: options.fileName };
  }

  if (item.spaceId !== options.authorizedSpaceId) {
    const moved = await options.backend.moveFileAtomic(
      pendingPath,
      `${QUARANTINE_DIR}/foreign-${options.fileName}`,
    );
    if (!moved) {
      return { status: "already_acked", fileName: options.fileName };
    }
    if (item.kind === "image") {
      await options.backend.deleteFile(
        `${PENDING_MEDIA_DIR}/${item.mediaFileName}`,
      );
    }
    return {
      status: "rejected_foreign_space",
      fileName: options.fileName,
      captureId: item.captureId,
      itemSpaceId: item.spaceId,
    };
  }

  if (item.kind === "image") {
    return {
      status: "deferred_image",
      fileName: options.fileName,
      captureId: item.captureId,
    };
  }

  const built = buildSyncOpFromShareItem(item);
  if (!built.ok) {
    const moved = await options.backend.moveFileAtomic(
      pendingPath,
      `${QUARANTINE_DIR}/${options.fileName}`,
    );
    if (!moved) {
      return { status: "already_acked", fileName: options.fileName };
    }
    return {
      status: "quarantined",
      fileName: options.fileName,
      reason: built.reason,
    };
  }

  const existing = options.store.getOutboxItem(item.captureId);
  if (existing === null) {
    options.store.enqueueSyncOp(built.op, {
      spaceId: options.authorizedSpaceId,
      createdAtIso: item.createdAt,
    });
  }

  await options.backend.deleteFile(pendingPath);

  if (existing !== null) {
    return {
      status: "duplicate",
      fileName: options.fileName,
      captureId: item.captureId,
    };
  }

  if (
    options.skipRecentProjectRecord !== true &&
    item.projectId !== undefined &&
    item.projectId !== null &&
    !options.signal?.aborted
  ) {
    await reconcileRecentProjectsFromDrained({
      spaceId: options.authorizedSpaceId,
      selections: [
        {
          captureId: item.captureId,
          projectId: item.projectId,
          createdAt: item.createdAt,
        },
      ],
      backend: options.backend,
    });
  }

  return {
    status: "enqueued",
    fileName: options.fileName,
    captureId: item.captureId,
    opKind:
      built.op.kind === "capture.create"
        ? "capture.create"
        : "highlight.standalone.create",
    ...(item.projectId !== undefined && item.projectId !== null
      ? { projectId: item.projectId }
      : {}),
    createdAt: item.createdAt,
  };
}

export interface DrainAppGroupShareQueueOptions {
  readonly store: LocalSpaceStore;
  readonly authorizedSpaceId: string;
  readonly backend?: AppGroupFileBackend | null;
  readonly verifyAuthorizedSpace?: () => string | null;
  readonly signal?: AbortSignal;
}

export interface ShareDrainResult {
  readonly enqueuedCount: number;
  readonly deferredImageCount: number;
  readonly duplicateCount: number;
  readonly quarantinedCount: number;
  readonly rejectedForeignCount: number;
  readonly alreadyAckedCount: number;
  readonly aborted: boolean;
  readonly items: readonly DrainShareItemResult[];
}

export async function drainAppGroupShareQueue(
  options: DrainAppGroupShareQueueOptions,
): Promise<ShareDrainResult> {
  const backend = resolveAppGroupBackend(options.backend);
  if (backend === null || options.signal?.aborted) {
    return {
      enqueuedCount: 0,
      deferredImageCount: 0,
      duplicateCount: 0,
      quarantinedCount: 0,
      rejectedForeignCount: 0,
      alreadyAckedCount: 0,
      aborted: Boolean(options.signal?.aborted),
      items: [],
    };
  }

  const allFiles = await backend.listFiles(PENDING_CAPTURES_DIR);
  const eligibleFiles = [...allFiles]
    .filter((fileName) => isEligibleCaptureFileName(fileName))
    .sort((left, right) => left.localeCompare(right));

  const items: DrainShareItemResult[] = [];
  let enqueuedCount = 0;
  let deferredImageCount = 0;
  let duplicateCount = 0;
  let quarantinedCount = 0;
  let rejectedForeignCount = 0;
  let alreadyAckedCount = 0;
  let aborted = false;

  const drainedSelections: DrainedProjectSelection[] = [];
  for (const fileName of eligibleFiles) {
    const result = await drainShareItem({
      fileName,
      store: options.store,
      authorizedSpaceId: options.authorizedSpaceId,
      backend,
      skipRecentProjectRecord: true,
      ...(options.verifyAuthorizedSpace !== undefined
        ? { verifyAuthorizedSpace: options.verifyAuthorizedSpace }
        : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    items.push(result);
    switch (result.status) {
      case "enqueued":
        enqueuedCount += 1;
        if (result.projectId !== undefined) {
          drainedSelections.push({
            captureId: result.captureId,
            projectId: result.projectId,
            createdAt: result.createdAt,
          });
        }
        break;
      case "deferred_image":
        deferredImageCount += 1;
        break;
      case "duplicate":
        duplicateCount += 1;
        break;
      case "quarantined":
        quarantinedCount += 1;
        break;
      case "rejected_foreign_space":
        rejectedForeignCount += 1;
        break;
      case "already_acked":
        alreadyAckedCount += 1;
        break;
      case "aborted":
        aborted = true;
        break;
      default: {
        const exhaustive: never = result;
        return exhaustive;
      }
    }
    if (aborted) {
      break;
    }
  }

  if (drainedSelections.length > 0 && !aborted && !options.signal?.aborted) {
    await reconcileRecentProjectsFromDrained({
      spaceId: options.authorizedSpaceId,
      selections: drainedSelections,
      backend,
    });
  }

  return {
    enqueuedCount,
    deferredImageCount,
    duplicateCount,
    quarantinedCount,
    rejectedForeignCount,
    alreadyAckedCount,
    aborted,
    items,
  };
}

export interface UploadImageCaptureOptions {
  readonly mediaId?: string;
  readonly onFinalized?: (mediaId: string) => Promise<void>;
  readonly expectedSpaceId?: string;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly provider: ImageCaptureProvider;
  readonly bytes: Uint8Array;
  readonly idempotencyKey: string;
  readonly title?: string | null;
  readonly caption?: string | null;
  readonly projectId?: string | null;
  readonly fetchFn?: SyncFetch;
  readonly signal?: AbortSignal;
}

export type UploadImageCaptureOutcome =
  | { readonly status: "uploaded"; readonly result: ImageCaptureResult }
  | { readonly status: "auth_required"; readonly reason: string }
  | { readonly status: "billing_required"; readonly reason: string }
  | { readonly status: "invalid_media"; readonly reason: string }
  | { readonly status: "permanent_failure"; readonly reason: string }
  | { readonly status: "transient_failure"; readonly reason: string }
  | { readonly status: "aborted" };

async function readErrorMessage(resp: Response): Promise<string> {
  try {
    const raw: unknown = await resp.json();
    if (typeof raw === "object" && raw !== null) {
      if ("message" in raw && typeof raw.message === "string") {
        return raw.message;
      }
      if ("error" in raw && typeof raw.error === "string") {
        return raw.error;
      }
    }
  } catch {
    return `HTTP ${resp.status}`;
  }
  return `HTTP ${resp.status}`;
}

function classifyApiHttpFailure(
  status: number,
  reason: string,
): Exclude<
  UploadImageCaptureOutcome,
  { readonly status: "uploaded" | "invalid_media" | "aborted" }
> {
  if (status === 401 || status === 403) {
    return { status: "auth_required", reason };
  }
  if (status === 402) {
    return { status: "billing_required", reason };
  }
  if (
    status === 400 ||
    status === 409 ||
    status === 413 ||
    status === 415 ||
    status === 422
  ) {
    return { status: "permanent_failure", reason };
  }
  return { status: "transient_failure", reason };
}

function mergeAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  if (secondary === undefined) {
    return { signal: primary, cleanup: () => undefined };
  }
  const controller = new AbortController();
  const onAbort = () => {
    controller.abort();
  };
  if (primary.aborted || secondary.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => undefined };
  }
  primary.addEventListener("abort", onAbort, { once: true });
  secondary.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener("abort", onAbort);
      secondary.removeEventListener("abort", onAbort);
    },
  };
}

function awaitWithOptionalAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return signal === undefined
    ? promise
    : raceMobileSyncWithAbort(promise, signal);
}

export async function uploadImageCapture(
  options: UploadImageCaptureOptions,
): Promise<UploadImageCaptureOutcome> {
  if (options.signal?.aborted) {
    return { status: "aborted" };
  }
  const inspected = inspectImageBytes(options.bytes);
  if (!inspected.ok) {
    return { status: "invalid_media", reason: inspected.message };
  }
  if (options.authToken.trim().length === 0) {
    return { status: "auth_required", reason: "Sign in required" };
  }

  const fetchFn: SyncFetch =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const base = options.apiBaseUrl.replace(/\/$/, "");
  const authHeaders = {
    "content-type": "application/json",
    authorization: `Bearer ${options.authToken}`,
  };

  try {
    let mediaId = options.mediaId;
    if (mediaId === undefined) {
      const reserveResp = await awaitWithOptionalAbort(
        fetchFn(`${base}/v1/media/uploads`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            mimeType: inspected.mimeType,
            byteSize: inspected.byteSize,
            origin: "share",
          }),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        }),
        options.signal,
      );
      if (options.signal?.aborted) {
        return { status: "aborted" };
      }
      if (!reserveResp.ok) {
        return classifyApiHttpFailure(
          reserveResp.status,
          await awaitWithOptionalAbort(
            readErrorMessage(reserveResp),
            options.signal,
          ),
        );
      }
      const reservedParsed = MediaCreateUploadResultSchema.safeParse(
        await awaitWithOptionalAbort(reserveResp.json(), options.signal),
      );
      if (!reservedParsed.success) {
        return {
          status: "transient_failure",
          reason: "Invalid media upload reservation response",
        };
      }

      const uploadCopy = new Uint8Array(options.bytes.byteLength);
      uploadCopy.set(options.bytes);
      const putResp = await awaitWithOptionalAbort(
        fetchFn(reservedParsed.data.uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": inspected.mimeType },
          body: uploadCopy.buffer,
          credentials: "omit",
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        }),
        options.signal,
      );
      if (options.signal?.aborted) {
        return { status: "aborted" };
      }
      if (!putResp.ok) {
        return {
          status: "transient_failure",
          reason: `Storage upload failed (${putResp.status})`,
        };
      }

      const expectedSha256 = await awaitWithOptionalAbort(
        computeOptionalSha256Hex(options.bytes),
        options.signal,
      );
      if (options.signal?.aborted) {
        return { status: "aborted" };
      }
      const finalizeResp = await awaitWithOptionalAbort(
        fetchFn(`${base}/v1/media/finalize`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            mediaId: reservedParsed.data.mediaId,
            ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
          }),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        }),
        options.signal,
      );
      if (options.signal?.aborted) {
        return { status: "aborted" };
      }
      if (!finalizeResp.ok) {
        return classifyApiHttpFailure(
          finalizeResp.status,
          await awaitWithOptionalAbort(
            readErrorMessage(finalizeResp),
            options.signal,
          ),
        );
      }
      const finalizedParsed = MediaFinalizeResultSchema.safeParse(
        await awaitWithOptionalAbort(finalizeResp.json(), options.signal),
      );
      if (!finalizedParsed.success) {
        return {
          status: "transient_failure",
          reason: "Invalid media finalize response",
        };
      }

      if (
        options.expectedSpaceId !== undefined &&
        finalizedParsed.data.media.spaceId !== options.expectedSpaceId
      ) {
        return { status: "aborted" };
      }
      mediaId = finalizedParsed.data.media.id;
      if (options.onFinalized !== undefined) {
        await awaitWithOptionalAbort(
          options.onFinalized(mediaId),
          options.signal,
        );
      }
    }
    if (options.signal?.aborted) return { status: "aborted" };
    const trimmedTitle = options.title?.trim() ?? "";
    const trimmedCaption = options.caption?.trim() ?? "";
    const captureResp = await awaitWithOptionalAbort(
      fetchFn(`${base}/v1/captures/image`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          provider: options.provider,
          mediaId,
          ...(trimmedTitle.length > 0
            ? { title: trimmedTitle.slice(0, 500) }
            : {}),
          ...(trimmedCaption.length > 0
            ? { caption: trimmedCaption.slice(0, 20_000) }
            : {}),
          ...(options.projectId !== undefined && options.projectId !== null
            ? { projectId: options.projectId }
            : {}),
          fallbackToInbox: true,
          idempotencyKey: options.idempotencyKey,
        }),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      }),
      options.signal,
    );
    if (options.signal?.aborted) {
      return { status: "aborted" };
    }
    if (!captureResp.ok) {
      return classifyApiHttpFailure(
        captureResp.status,
        await awaitWithOptionalAbort(
          readErrorMessage(captureResp),
          options.signal,
        ),
      );
    }
    const captureParsed = ImageCaptureResultSchema.safeParse(
      await awaitWithOptionalAbort(captureResp.json(), options.signal),
    );
    if (!captureParsed.success) {
      return {
        status: "transient_failure",
        reason: "Invalid image capture response",
      };
    }
    return { status: "uploaded", result: captureParsed.data };
  } catch (error) {
    if (error instanceof MobileSyncAbortedError || options.signal?.aborted) {
      return { status: "aborted" };
    }
    return {
      status: "transient_failure",
      reason:
        error instanceof Error ? error.message : "Image upload network error",
    };
  }
}

export interface DrainPendingImageSharesOptions {
  readonly captureId?: string;
  readonly authorizedSpaceId: string;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly backend?: AppGroupFileBackend | null;
  readonly fetchFn?: SyncFetch;
  readonly verifyAuthorizedSpace?: () => string | null;
  readonly signal?: AbortSignal;
}

export type DrainImageShareItemResult =
  | {
      readonly status: "uploaded";
      readonly fileName: string;
      readonly captureId: string;
      readonly documentId: string;
      readonly mediaId: string;
      readonly projectId?: string;
      readonly createdAt: string;
    }
  | {
      readonly status: "deferred";
      readonly fileName: string;
      readonly captureId: string;
      readonly reason: string;
    }
  | {
      readonly status: "quarantined";
      readonly fileName: string;
      readonly reason: string;
    }
  | {
      readonly status: "rejected_foreign_space";
      readonly fileName: string;
      readonly captureId: string;
      readonly itemSpaceId: string;
    }
  | { readonly status: "already_acked"; readonly fileName: string }
  | { readonly status: "aborted"; readonly fileName: string };

export interface ImageShareDrainResult {
  readonly uploadedCount: number;
  readonly deferredCount: number;
  readonly quarantinedCount: number;
  readonly rejectedForeignCount: number;
  readonly requiresSignIn: boolean;
  readonly billingRequired: boolean;
  readonly aborted: boolean;
  readonly items: readonly DrainImageShareItemResult[];
}

function receiptPath(spaceId: string, captureId: string) {
  return (
    "receipts/" +
    z.uuid().parse(spaceId) +
    "-" +
    z.uuid().parse(captureId) +
    ".json"
  );
}

export async function submitImageShare(
  options: UploadImageCaptureOptions & {
    readonly spaceId: string;
    readonly createdAt: string;
    readonly backend?: ImageShareBackend;
    readonly syncEpoch?: number;
    readonly verifyAuthorizedSpace: () => string | null;
  },
): Promise<UploadImageCaptureOutcome | { readonly status: "queued" }> {
  const startEpoch = options.syncEpoch ?? getMobileSyncEpoch();
  if (options.signal?.aborted || isMobileSyncInvalidated(startEpoch)) {
    return { status: "aborted" };
  }
  return serializeMobileSync(async () => {
    if (
      options.signal?.aborted ||
      isMobileSyncInvalidated(startEpoch) ||
      options.verifyAuthorizedSpace() !== options.spaceId
    ) {
      return { status: "aborted" };
    }
    try {
      return await runWithMobileSyncAbort(
        startEpoch,
        async (lifecycleSignal) => {
          const merged = mergeAbortSignals(lifecycleSignal, options.signal);
          const isStillAuthorized = () =>
            !merged.signal.aborted &&
            !isMobileSyncInvalidated(startEpoch) &&
            options.verifyAuthorizedSpace() === options.spaceId;
          try {
            if (!isStillAuthorized()) return { status: "aborted" };
            const backend = options.backend ?? resolveImageShareBackend();
            if (backend === undefined) {
              return await uploadImageCapture({
                ...options,
                signal: merged.signal,
              });
            }
            const captureId = options.idempotencyKey;
            const path = receiptPath(options.spaceId, captureId);
            const receipt = await raceMobileSyncWithAbort(
              backend.readFile(path),
              merged.signal,
            );
            if (!isStillAuthorized()) return { status: "aborted" };
            if (receipt !== null)
              return {
                status: "uploaded",
                result: ImageCaptureResultSchema.parse(JSON.parse(receipt)),
              };
            const staged = await stageImageShare({
              ...options,
              backend,
              captureId,
              isAuthorized: isStillAuthorized,
            });
            if (!isStillAuthorized()) return { status: "aborted" };
            if (staged.status === "invalid_media") return staged;
            const result = await drainPendingImageShares({
              ...options,
              backend,
              captureId,
              authorizedSpaceId: options.spaceId,
              signal: merged.signal,
            });
            if (result.aborted || !isStillAuthorized()) {
              return { status: "aborted" };
            }
            const saved = await raceMobileSyncWithAbort(
              backend.readFile(path),
              merged.signal,
            );
            if (!isStillAuthorized()) return { status: "aborted" };
            if (saved !== null)
              return {
                status: "uploaded",
                result: ImageCaptureResultSchema.parse(JSON.parse(saved)),
              };
            const first = result.items[0];
            if (first?.status === "deferred") {
              if (result.requiresSignIn)
                return { status: "auth_required", reason: first.reason };
              if (result.billingRequired)
                return { status: "billing_required", reason: first.reason };
              return { status: "queued" };
            }
            return {
              status: "permanent_failure",
              reason:
                first?.status === "quarantined"
                  ? first.reason
                  : "Could not save the image in this Space.",
            };
          } finally {
            merged.cleanup();
          }
        },
      );
    } catch (error) {
      if (
        error instanceof MobileSyncAbortedError ||
        options.signal?.aborted ||
        isMobileSyncInvalidated(startEpoch)
      ) {
        return { status: "aborted" };
      }
      throw error;
    }
  });
}

export async function drainPendingImageShares(
  options: DrainPendingImageSharesOptions,
): Promise<ImageShareDrainResult> {
  const backends = resolvePendingCaptureBackends(options.backend);
  if (backends.length === 0 || options.signal?.aborted) {
    return {
      uploadedCount: 0,
      deferredCount: 0,
      quarantinedCount: 0,
      rejectedForeignCount: 0,
      requiresSignIn: false,
      billingRequired: false,
      aborted: Boolean(options.signal?.aborted),
      items: [],
    };
  }

  const items: DrainImageShareItemResult[] = [];
  const drainedSelections: DrainedProjectSelection[] = [];
  let uploadedCount = 0;
  let deferredCount = 0;
  let quarantinedCount = 0;
  let rejectedForeignCount = 0;
  let requiresSignIn = false;
  let billingRequired = false;
  let aborted = false;

  const isAuthorized = (): boolean => {
    if (options.signal?.aborted) {
      return false;
    }
    const currentSpace =
      options.verifyAuthorizedSpace !== undefined
        ? options.verifyAuthorizedSpace()
        : options.authorizedSpaceId;
    return currentSpace !== null && currentSpace === options.authorizedSpaceId;
  };

  for (const backend of backends) {
    const allFiles = await backend.listFiles(PENDING_CAPTURES_DIR);
    const eligibleFiles = [...allFiles]
      .filter(
        (fileName) =>
          isEligibleCaptureFileName(fileName) &&
          (options.captureId === undefined ||
            fileName === options.captureId + ".json"),
      )
      .sort((left, right) => left.localeCompare(right));

    for (const fileName of eligibleFiles) {
      if (!isAuthorized()) {
        aborted = true;
        items.push({ status: "aborted", fileName });
        break;
      }

      const pendingPath = `${PENDING_CAPTURES_DIR}/${fileName}`;
      const raw = await backend.readFile(pendingPath);
      if (raw === null) {
        items.push({ status: "already_acked", fileName });
        continue;
      }
      if (!isAuthorized()) {
        aborted = true;
        items.push({ status: "aborted", fileName });
        break;
      }

      const parsed = parseAppGroupCapture(raw);
      if (!parsed.ok) {
        const moved = await backend.moveFileAtomic(
          pendingPath,
          `${QUARANTINE_DIR}/${fileName}`,
        );
        if (moved) {
          const orphanMedia = extractSafeMediaFileNameFromRawJson(raw);
          if (orphanMedia !== null) {
            await backend.deleteFile(`${PENDING_MEDIA_DIR}/${orphanMedia}`);
          }
          quarantinedCount += 1;
          items.push({
            status: "quarantined",
            fileName,
            reason: parsed.reason,
          });
        } else {
          items.push({ status: "already_acked", fileName });
        }
        continue;
      }

      const { item } = parsed;
      if (item.kind !== "image") {
        continue;
      }

      if (item.spaceId !== options.authorizedSpaceId) {
        const moved = await backend.moveFileAtomic(
          pendingPath,
          `${QUARANTINE_DIR}/foreign-${fileName}`,
        );
        if (moved) {
          await backend.deleteFile(
            `${PENDING_MEDIA_DIR}/${item.mediaFileName}`,
          );
          rejectedForeignCount += 1;
          items.push({
            status: "rejected_foreign_space",
            fileName,
            captureId: item.captureId,
            itemSpaceId: item.spaceId,
          });
        } else {
          items.push({ status: "already_acked", fileName });
        }
        continue;
      }

      if (options.authToken.trim().length === 0) {
        requiresSignIn = true;
        deferredCount += 1;
        items.push({
          status: "deferred",
          fileName,
          captureId: item.captureId,
          reason: "Sign in required",
        });
        break;
      }

      const mediaPath = `${PENDING_MEDIA_DIR}/${item.mediaFileName}`;
      const bytes = await readStagedBytes(backend, mediaPath);
      if (bytes === null) {
        const stillPending = await backend.readFile(pendingPath);
        if (stillPending === null) {
          items.push({ status: "already_acked", fileName });
        } else {
          const moved = await backend.moveFileAtomic(
            pendingPath,
            `${QUARANTINE_DIR}/${fileName}`,
          );
          if (moved) {
            await backend.deleteFile(mediaPath);
            quarantinedCount += 1;
            items.push({
              status: "quarantined",
              fileName,
              reason: "missing_media_file",
            });
          } else {
            items.push({ status: "already_acked", fileName });
          }
        }
        continue;
      }

      if (isAuthorized() === false) {
        aborted = true;
        items.push({ status: "aborted", fileName });
        break;
      }

      const uploaded = await uploadImageCapture({
        apiBaseUrl: options.apiBaseUrl,
        authToken: options.authToken,
        provider: item.provider ?? "ios_share",
        expectedSpaceId: item.spaceId,
        ...(item.mediaId === undefined ? {} : { mediaId: item.mediaId }),
        async onFinalized(mediaId) {
          if (isAuthorized() === false) throw new MobileSyncAbortedError();
          await writePendingCaptureAtomic(backend, { ...item, mediaId });
        },
        bytes,
        idempotencyKey: item.captureId,
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.caption !== undefined ? { caption: item.caption } : {}),
        ...(item.projectId !== undefined ? { projectId: item.projectId } : {}),
        async fetchFn(url, init) {
          if (isAuthorized() === false) throw new MobileSyncAbortedError();
          return (options.fetchFn ?? fetch)(url, init);
        },
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });

      switch (uploaded.status) {
        case "uploaded": {
          if (!isAuthorized()) {
            aborted = true;
            items.push({ status: "aborted", fileName });
            break;
          }
          if (item.provider === "api") {
            const saved = await backend.writeFileAtomic(
              receiptPath(item.spaceId, item.captureId),
              JSON.stringify(uploaded.result),
            );
            if (saved === false)
              throw new Error("Could not store the image capture receipt.");
          }
          const deletedPending = await backend.deleteFile(pendingPath);
          if (!deletedPending) {
            deferredCount += 1;
            items.push({
              status: "deferred",
              fileName,
              captureId: item.captureId,
              reason: "pending_record_delete_failed",
            });
            break;
          }
          await backend.deleteFile(mediaPath);
          uploadedCount += 1;
          if (item.projectId !== undefined && item.projectId !== null) {
            drainedSelections.push({
              captureId: item.captureId,
              projectId: item.projectId,
              createdAt: item.createdAt,
            });
          }
          items.push({
            status: "uploaded",
            fileName,
            captureId: item.captureId,
            documentId: uploaded.result.documentId,
            mediaId: uploaded.result.mediaId,
            ...(item.projectId !== undefined && item.projectId !== null
              ? { projectId: item.projectId }
              : {}),
            createdAt: item.createdAt,
          });
          break;
        }
        case "auth_required": {
          requiresSignIn = true;
          deferredCount += 1;
          items.push({
            status: "deferred",
            fileName,
            captureId: item.captureId,
            reason: uploaded.reason,
          });
          break;
        }
        case "billing_required": {
          billingRequired = true;
          deferredCount += 1;
          items.push({
            status: "deferred",
            fileName,
            captureId: item.captureId,
            reason: uploaded.reason,
          });
          break;
        }
        case "transient_failure": {
          deferredCount += 1;
          items.push({
            status: "deferred",
            fileName,
            captureId: item.captureId,
            reason: uploaded.reason,
          });
          break;
        }
        case "invalid_media":
        case "permanent_failure": {
          const moved = await backend.moveFileAtomic(
            pendingPath,
            `${QUARANTINE_DIR}/${fileName}`,
          );
          if (moved) {
            await backend.deleteFile(mediaPath);
            quarantinedCount += 1;
            items.push({
              status: "quarantined",
              fileName,
              reason: uploaded.reason,
            });
          } else {
            items.push({ status: "already_acked", fileName });
          }
          break;
        }
        case "aborted": {
          aborted = true;
          items.push({ status: "aborted", fileName });
          break;
        }
        default: {
          const exhaustive: never = uploaded;
          return exhaustive;
        }
      }

      if (aborted || requiresSignIn || billingRequired) {
        break;
      }
    }

    if (aborted || requiresSignIn || billingRequired) {
      break;
    }
  }

  const recentProjectsBackend =
    resolveAppGroupBackend(options.backend) ?? backends[0];
  if (
    drainedSelections.length > 0 &&
    !aborted &&
    isAuthorized() &&
    recentProjectsBackend !== undefined
  ) {
    await reconcileRecentProjectsFromDrained({
      spaceId: options.authorizedSpaceId,
      selections: drainedSelections,
      backend: recentProjectsBackend,
    });
  }

  return {
    uploadedCount,
    deferredCount,
    quarantinedCount,
    rejectedForeignCount,
    requiresSignIn,
    billingRequired,
    aborted,
    items,
  };
}

export async function writePendingCaptureAtomic(
  backend: AppGroupFileBackend,
  item: AppGroupShareItem,
): Promise<string> {
  const validated = AppGroupShareItemSchema.parse(item);
  const fileName = `${validated.captureId}.json`;
  const ok = await backend.writeFileAtomic(
    `${PENDING_CAPTURES_DIR}/${fileName}`,
    JSON.stringify(validated),
  );
  if (!ok) {
    throw new Error(`Failed to write pending capture ${fileName}`);
  }
  return fileName;
}

export async function listPendingAppGroupCaptureIds(
  backend?: AppGroupFileBackend | null,
): Promise<readonly string[]> {
  const backends = resolvePendingCaptureBackends(backend);
  if (backends.length === 0) {
    return [];
  }
  const uniqueIds = new Set<string>();
  for (const entry of backends) {
    const files = await entry.listFiles(PENDING_CAPTURES_DIR);
    for (const fileName of files) {
      if (isEligibleCaptureFileName(fileName)) {
        uniqueIds.add(fileName.slice(0, -".json".length));
      }
    }
  }
  return [...uniqueIds].sort((left, right) => left.localeCompare(right));
}

export async function countPendingAppGroupCaptures(
  backend?: AppGroupFileBackend | null,
): Promise<number> {
  return (await listPendingAppGroupCaptureIds(backend)).length;
}

export async function countPendingOutboxAndAppGroup(
  store: LocalSpaceStore | null,
  backend?: AppGroupFileBackend | null,
): Promise<number> {
  const appGroupIds = await listPendingAppGroupCaptureIds(backend);
  if (store === null) {
    return appGroupIds.length;
  }
  const uniqueIds = new Set<string>(appGroupIds);
  for (const row of store.listOutbox()) {
    uniqueIds.add(row.id);
  }
  return uniqueIds.size;
}

export async function wipeAppGroupQueue(
  backend?: AppGroupFileBackend | null,
): Promise<boolean> {
  const backends = resolvePendingCaptureBackends(backend);
  if (backends.length === 0) {
    return true;
  }
  let allWiped = true;
  let firstError: unknown = null;
  for (const entry of backends) {
    try {
      const ok = await entry.wipeQueue();
      if (!ok) {
        allWiped = false;
      }
    } catch (error) {
      allWiped = false;
      firstError ??= error;
    }
  }
  if (firstError !== null) {
    throw firstError;
  }
  return allWiped;
}

export interface InMemoryAppGroupBackend extends AppGroupFileBackend {
  readonly files: Map<string, string>;
  readonly binaryFiles: Map<string, Uint8Array>;
  readonly writeBinaryFile: (relativePath: string, bytes: Uint8Array) => void;
}

export function createInMemoryAppGroupBackend(): InMemoryAppGroupBackend {
  const files = new Map<string, string>();
  const binaryFiles = new Map<string, Uint8Array>();
  const normalize = (relativePath: string): string =>
    relativePath.replace(/^\/+/, "").replace(/\/+$/, "");

  return {
    files,
    binaryFiles,
    writeBinaryFile(relativePath, bytes) {
      const key = normalize(relativePath);
      if (key.includes("..")) {
        throw new Error(`Invalid App Group path: ${relativePath}`);
      }
      binaryFiles.set(key, new Uint8Array(bytes));
    },
    async writeFileAtomic(relativePath, contents) {
      const key = normalize(relativePath);
      if (key.includes("..")) {
        return false;
      }
      files.set(key, contents);
      return true;
    },
    async readFile(relativePath) {
      const key = normalize(relativePath);
      return files.get(key) ?? null;
    },
    async readFileBase64(relativePath) {
      const key = normalize(relativePath);
      if (key.includes("..")) {
        return null;
      }
      const binary = binaryFiles.get(key);
      if (binary !== undefined) {
        return encodeBytesToBase64(binary);
      }
      const text = files.get(key);
      if (text !== undefined) {
        return encodeBytesToBase64(new TextEncoder().encode(text));
      }
      return null;
    },
    async listFiles(relativeDir) {
      const prefix = `${normalize(relativeDir)}/`;
      const results = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const remainder = key.slice(prefix.length);
        if (!remainder.includes("/")) {
          results.add(remainder);
        }
      }
      for (const key of binaryFiles.keys()) {
        if (!key.startsWith(prefix)) continue;
        const remainder = key.slice(prefix.length);
        if (!remainder.includes("/")) {
          results.add(remainder);
        }
      }
      return [...results].sort();
    },
    async deleteFile(relativePath) {
      const key = normalize(relativePath);
      files.delete(key);
      binaryFiles.delete(key);
      return true;
    },
    async moveFileAtomic(fromRelativePath, toRelativePath) {
      const fromKey = normalize(fromRelativePath);
      const toKey = normalize(toRelativePath);
      const value = files.get(fromKey);
      if (value !== undefined) {
        files.delete(fromKey);
        files.set(toKey, value);
        return true;
      }
      const binaryValue = binaryFiles.get(fromKey);
      if (binaryValue !== undefined) {
        binaryFiles.delete(fromKey);
        binaryFiles.set(toKey, binaryValue);
        return true;
      }
      return false;
    },
    async wipeQueue() {
      files.delete(PROJECTS_SNAPSHOT_FILE);
      files.delete(RECENT_PROJECTS_FILE);
      for (const key of files.keys()) {
        if (
          key.startsWith(`${PENDING_CAPTURES_DIR}/`) ||
          key.startsWith(`${PENDING_MEDIA_DIR}/`) ||
          key.startsWith("receipts/") ||
          key.startsWith(`${QUARANTINE_DIR}/`)
        ) {
          files.delete(key);
        }
      }
      for (const key of binaryFiles.keys()) {
        if (
          key.startsWith(`${PENDING_CAPTURES_DIR}/`) ||
          key.startsWith(`${PENDING_MEDIA_DIR}/`) ||
          key.startsWith("receipts/") ||
          key.startsWith(`${QUARANTINE_DIR}/`)
        ) {
          binaryFiles.delete(key);
        }
      }
      return true;
    },
  };
}
