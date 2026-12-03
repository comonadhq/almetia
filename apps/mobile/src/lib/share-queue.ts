import { type SyncPushOp, SyncPushOpSchema } from "@almetia/schemas";
import type { LocalSpaceStore } from "@almetia/sqlite-sync";
import { z } from "zod";
import {
  ALMETIA_APP_GROUP_ID,
  type AppGroupFileBackend,
  createNativeAppGroupBackend,
} from "../../modules/almetia-app-group/src";

export {
  ALMETIA_APP_GROUP_ID,
  type AppGroupFileBackend,
  createNativeAppGroupBackend,
};

export const PROJECTS_SNAPSHOT_FILE = "projects-snapshot.json";
export const RECENT_PROJECTS_FILE = "recent-projects.json";
export const MAX_RECENT_PROJECTS = 4;
export const PENDING_CAPTURES_DIR = "pending-captures";
export const QUARANTINE_DIR = "quarantine";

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

export const AppGroupPassageShareItemSchema = z.strictObject({
  ...BaseShareFields,
  kind: z.literal("passage"),
  text: z.string().trim().min(1).max(20_000),
  sourceUrl: SafeHttpUrlSchema.nullable().optional(),
  sourceTitle: z.string().max(512).nullable().optional(),
});

export const AppGroupShareItemSchema = z.discriminatedUnion("kind", [
  AppGroupUrlShareItemSchema,
  AppGroupPassageShareItemSchema,
]);
export type AppGroupShareItem = z.infer<typeof AppGroupShareItemSchema>;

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
      candidate = {
        clientOpId: item.captureId,
        kind: "highlight.standalone.create",
        text: item.text,
        provenance: "unverified",
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
        ...(trimmedSourceTitle.length > 0
          ? { attributedWork: trimmedSourceTitle.slice(0, 512) }
          : {}),
        ...(item.sourceUrl !== undefined && item.sourceUrl !== null
          ? { attributedUrl: item.sourceUrl }
          : {}),
        ...(item.projectId !== undefined && item.projectId !== null
          ? { projectId: item.projectId, fallbackToInbox: true }
          : {}),
      };
      break;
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
  return createNativeAppGroupBackend(ALMETIA_APP_GROUP_ID);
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
    await backend.deleteFile(PROJECTS_SNAPSHOT_FILE);
    await backend.deleteFile(RECENT_PROJECTS_FILE);
    return { status: "cleared" };
  }

  const snapshot = buildActiveProjectsSnapshot(
    options.store,
    options.spaceId,
    options.nowIso,
  );
  if (options.signal?.aborted) {
    return { status: "unavailable" };
  }
  await backend.writeFileAtomic(
    PROJECTS_SNAPSHOT_FILE,
    JSON.stringify(snapshot),
  );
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
    return {
      status: "rejected_foreign_space",
      fileName: options.fileName,
      captureId: item.captureId,
      itemSpaceId: item.spaceId,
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
    duplicateCount,
    quarantinedCount,
    rejectedForeignCount,
    alreadyAckedCount,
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
  const resolved = resolveAppGroupBackend(backend);
  if (resolved === null) {
    return [];
  }
  const files = await resolved.listFiles(PENDING_CAPTURES_DIR);
  return files
    .filter((fileName) => isEligibleCaptureFileName(fileName))
    .map((fileName) => fileName.slice(0, -".json".length));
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
  const resolved = resolveAppGroupBackend(backend);
  if (resolved === null) {
    return true;
  }
  return resolved.wipeQueue();
}

export interface InMemoryAppGroupBackend extends AppGroupFileBackend {
  readonly files: Map<string, string>;
}

export function createInMemoryAppGroupBackend(): InMemoryAppGroupBackend {
  const files = new Map<string, string>();
  const normalize = (relativePath: string): string =>
    relativePath.replace(/^\/+/, "").replace(/\/+$/, "");

  return {
    files,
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
    async listFiles(relativeDir) {
      const prefix = `${normalize(relativeDir)}/`;
      const results: string[] = [];
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const remainder = key.slice(prefix.length);
        if (!remainder.includes("/")) {
          results.push(remainder);
        }
      }
      return results.sort();
    },
    async deleteFile(relativePath) {
      files.delete(normalize(relativePath));
      return true;
    },
    async moveFileAtomic(fromRelativePath, toRelativePath) {
      const fromKey = normalize(fromRelativePath);
      const toKey = normalize(toRelativePath);
      const value = files.get(fromKey);
      if (value === undefined) {
        return false;
      }
      files.delete(fromKey);
      files.set(toKey, value);
      return true;
    },
    async wipeQueue() {
      files.delete(PROJECTS_SNAPSHOT_FILE);
      files.delete(RECENT_PROJECTS_FILE);
      for (const key of files.keys()) {
        if (
          key.startsWith(`${PENDING_CAPTURES_DIR}/`) ||
          key.startsWith(`${QUARANTINE_DIR}/`)
        ) {
          files.delete(key);
        }
      }
      return true;
    },
  };
}
