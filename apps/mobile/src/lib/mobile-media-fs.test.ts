import { beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { projectMarkdownToReaderText } from "@almetia/schemas";
import {
  createLocalSpaceStore,
  openAutoSqlite,
  type SyncFetch,
} from "@almetia/sqlite-sync";
import {
  performMobileSignOut,
  performMobileSpaceSwitch,
} from "./auth/sign-out";
import {
  ensureDocumentMediaCached,
  migratePinnedDocumentMedia,
  recoverMediaStorageOnStartup,
} from "./mobile-media";
import {
  applyReading,
  resetMobileSpaceVerificationState,
} from "./mobile-space-view";
import { syncMobileSpace } from "./mobile-sync";
import { sha256BytesHex } from "./share-intent-guard";

const files = new Map<string, Uint8Array>();
const dirs = new Set<string>(["file:///cache", "file:///document"]);
let failDeletePrefixes: string[] = [];
let corruptNextCopy = false;
let nextDownloadBytes: Uint8Array | null = null;
let onDownloadStart: ((destinationUri: string) => void) | null = null;
let customDownloadHandler:
  | ((
      url: string,
      destination: MockFile,
      options?: {
        readonly idempotent?: boolean;
        readonly signal?: AbortSignal;
      },
    ) => Promise<MockFile>)
  | null = null;
let failReadOncePaths = new Set<string>();
let falseExistsOncePaths = new Set<string>();
let falseExistsRemainingByPath = new Map<string, number>();
let falseExistsSkipCountByPath = new Map<string, number>();

function normalizeUri(parts: readonly (string | { readonly uri: string })[]) {
  const segments = parts.map((part) =>
    typeof part === "string" ? part : part.uri,
  );
  let joined = segments[0] ?? "";
  for (let i = 1; i < segments.length; i += 1) {
    const next = segments[i] ?? "";
    joined = `${joined.replace(/\/+$/, "")}/${next.replace(/^\/+/, "")}`;
  }
  return joined.replace(/\/+$/, "");
}

function parentUri(uri: string): string {
  const idx = uri.lastIndexOf("/");
  return idx > "file://".length ? uri.slice(0, idx) : uri;
}

function baseName(uri: string): string {
  const idx = uri.lastIndexOf("/");
  return idx >= 0 ? uri.slice(idx + 1) : uri;
}

class MockDirectory {
  readonly uri: string;
  constructor(...parts: (string | { readonly uri: string })[]) {
    this.uri = normalizeUri(parts);
  }
  get exists(): boolean {
    return dirs.has(this.uri);
  }
  create(): void {
    const parts = this.uri.replace(/^file:\/\//, "").split("/");
    let current = "file://";
    for (const part of parts) {
      if (part.length === 0) continue;
      current = `${current}/${part}`;
      dirs.add(current);
    }
  }
  delete(): void {
    for (const prefix of failDeletePrefixes) {
      if (this.uri === prefix || this.uri.startsWith(`${prefix}/`)) {
        throw new Error(`Simulated delete failure for ${this.uri}`);
      }
    }
    const prefix = `${this.uri}/`;
    for (const key of files.keys()) {
      if (key.startsWith(prefix)) files.delete(key);
    }
    for (const dir of dirs) {
      if (dir === this.uri || dir.startsWith(prefix)) dirs.delete(dir);
    }
  }
  list(): (MockDirectory | MockFile)[] {
    const prefix = `${this.uri}/`;
    const entries: (MockDirectory | MockFile)[] = [];
    for (const dir of dirs) {
      if (!dir.startsWith(prefix)) continue;
      const rest = dir.slice(prefix.length);
      if (rest.length > 0 && !rest.includes("/")) {
        entries.push(new MockDirectory(dir));
      }
    }
    for (const key of files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest.length > 0 && !rest.includes("/")) {
        entries.push(new MockFile(key));
      }
    }
    return entries;
  }
}

class MockFile {
  uri: string;
  constructor(...parts: (string | { readonly uri: string })[]) {
    this.uri = normalizeUri(parts);
  }
  get name(): string {
    return baseName(this.uri);
  }
  get parentDirectory(): MockDirectory {
    return new MockDirectory(parentUri(this.uri));
  }
  get exists(): boolean {
    if (falseExistsOncePaths.delete(this.uri)) {
      return false;
    }
    const remaining = falseExistsRemainingByPath.get(this.uri) ?? 0;
    if (remaining > 0) {
      const skip = falseExistsSkipCountByPath.get(this.uri) ?? 0;
      if (skip > 0) {
        falseExistsSkipCountByPath.set(this.uri, skip - 1);
      } else {
        falseExistsRemainingByPath.set(this.uri, remaining - 1);
        return false;
      }
    }
    return files.has(this.uri);
  }
  get size(): number {
    return files.get(this.uri)?.byteLength ?? 0;
  }
  async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    await Promise.resolve();
    if (failReadOncePaths.delete(this.uri)) {
      throw new Error(`EIO: transient read error for ${this.uri}`);
    }
    const existing = files.get(this.uri);
    if (existing === undefined) {
      throw new Error(`File missing: ${this.uri}`);
    }
    const copy = new Uint8Array(new ArrayBuffer(existing.byteLength));
    copy.set(existing);
    return copy;
  }
  async write(content: string | Uint8Array): Promise<void> {
    await Promise.resolve();
    const bytes =
      typeof content === "string"
        ? new TextEncoder().encode(content)
        : new Uint8Array(content);
    files.set(this.uri, bytes);
  }
  async copy(destination: MockFile): Promise<void> {
    const sourceBytes = files.get(this.uri);
    await Promise.resolve();
    if (sourceBytes === undefined) {
      throw new Error("Source missing");
    }
    const copied = new Uint8Array(sourceBytes);
    if (corruptNextCopy && copied.byteLength > 0) {
      corruptNextCopy = false;
      copied[0] = (copied[0] ?? 0) ^ 0xff;
    }
    files.set(destination.uri, copied);
  }
  async move(
    destination: MockFile,
    _options?: { readonly overwrite?: boolean },
  ): Promise<void> {
    const sourceBytes = files.get(this.uri);
    await Promise.resolve();
    if (sourceBytes === undefined) {
      throw new Error("Staging missing");
    }
    files.delete(this.uri);
    files.set(destination.uri, new Uint8Array(sourceBytes));
    this.uri = destination.uri;
  }
  delete(): void {
    for (const prefix of failDeletePrefixes) {
      if (this.uri === prefix || this.uri.startsWith(`${prefix}/`)) {
        throw new Error(`Simulated delete failure for ${this.uri}`);
      }
    }
    files.delete(this.uri);
  }
  static async downloadFileAsync(
    url: string,
    destination: MockFile,
    options?: {
      readonly idempotent?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<MockFile> {
    if (customDownloadHandler !== null) {
      return await customDownloadHandler(url, destination, options);
    }
    await Promise.resolve();
    onDownloadStart?.(destination.uri);
    const bytes = nextDownloadBytes ?? new Uint8Array([1, 2, 3, 4]);
    nextDownloadBytes = null;
    files.set(destination.uri, new Uint8Array(bytes));
    return destination;
  }
}

mock.module("expo-file-system", () => ({
  Directory: MockDirectory,
  File: MockFile,
  Paths: {
    cache: new MockDirectory("file:///cache"),
    document: new MockDirectory("file:///document"),
  },
}));

const { createExpoMediaFileBackend } = await import("./mobile-media-fs");

describe("@almetia/mobile Expo media file backend", () => {
  beforeEach(() => {
    resetMobileSpaceVerificationState();
    files.clear();
    dirs.clear();
    dirs.add("file:///cache");
    dirs.add("file:///document");
    failDeletePrefixes = [];
    corruptNextCopy = false;
    nextDownloadBytes = null;
    onDownloadStart = null;
    customDownloadHandler = null;
    failReadOncePaths = new Set<string>();
    falseExistsOncePaths = new Set<string>();
    falseExistsRemainingByPath = new Map<string, number>();
    falseExistsSkipCountByPath = new Map<string, number>();
  });

  test("[criterion:CACHE-4] awaits async Expo File.copy, File.move, and marker File.write cleanly", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const sourcePath = backend.mediaFilePath(spaceId, "abc123", "png", "cache");
    const targetPath = backend.mediaFilePath(
      spaceId,
      "abc123",
      "png",
      "document",
    );
    await backend.ensureSpaceMediaDir(spaceId, "cache");
    files.set(
      sourcePath,
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
    );

    const copied = await backend.copyFileVerified?.(sourcePath, targetPath);
    expect(copied).toEqual({ byteSize: 12 });
    expect(await backend.fileExists(targetPath)).toBe(true);
    expect(await backend.getFileSize?.(targetPath)).toBe(12);
    expect([...files.keys()].filter((key) => key.includes(".tmp-"))).toEqual(
      [],
    );

    await backend.markPendingMediaPurge?.();
    expect(await backend.hasPendingMediaPurge?.()).toBe(true);
    await backend.clearPendingMediaPurge?.();
    expect(await backend.hasPendingMediaPurge?.()).toBe(false);
  });

  test("[criterion:CACHE-5] keeps pending purge marker when document media deletion fails during sign-out or Space switch and recovers on restart", async () => {
    const supabaseSource = readFileSync(
      join(import.meta.dir, "auth", "supabase.ts"),
      "utf8",
    );
    expect(supabaseSource).not.toContain("purgeExpoMediaCacheSync");
    expect(supabaseSource).toContain("createExpoMediaPurgeOptions");

    const mediaFsModule = await import("./mobile-media-fs");
    expect(typeof mediaFsModule.createExpoMediaPurgeOptions).toBe("function");

    const backend = createExpoMediaFileBackend();
    const spaceA = "11111111-1111-4111-8111-111111111111";
    const spaceB = "22222222-2222-4222-8222-222222222222";
    const docMedia = backend.mediaFilePath(
      spaceA,
      "pinned1",
      "png",
      "document",
    );
    const cacheMedia = backend.mediaFilePath(spaceA, "cached1", "png", "cache");
    await backend.ensureSpaceMediaDir(spaceA, "document");
    await backend.ensureSpaceMediaDir(spaceA, "cache");
    files.set(docMedia, new Uint8Array([1, 2, 3]));
    files.set(cacheMedia, new Uint8Array([4, 5, 6]));

    failDeletePrefixes = ["file:///document/almetia-media"];
    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceId(spaceA);

    const signOutResult = await performMobileSignOut({
      store,
      force: true,
      getPendingCount: () => 0,
      getPendingAppGroupCount: () => 0,
      storage: {
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
        clearAll: async () => {},
      },
      wipeAppGroup: async () => true,
      ...mediaFsModule.createExpoMediaPurgeOptions(),
    });
    expect(signOutResult.status).toBe("signed_out");
    expect(await backend.fileExists(cacheMedia)).toBe(false);
    expect(await backend.fileExists(docMedia)).toBe(true);
    expect(await backend.hasPendingMediaPurge?.()).toBe(true);

    failDeletePrefixes = [];
    const recovered = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });
    expect(recovered.recoveredPendingPurge).toBe(true);
    expect(await backend.fileExists(docMedia)).toBe(false);
    expect(await backend.hasPendingMediaPurge?.()).toBe(false);

    await backend.ensureSpaceMediaDir(spaceA, "document");
    files.set(docMedia, new Uint8Array([7, 8, 9]));
    store.setActiveSpaceId(spaceA);
    failDeletePrefixes = ["file:///document/almetia-media"];

    const switchResult = await performMobileSpaceSwitch({
      store,
      nextSpaceId: spaceB,
      force: true,
      clearSessionKeys: false,
      getPendingAppGroupCount: () => 0,
      clearProjectsSnapshot: async () => true,
      wipeAppGroup: async () => true,
      ...mediaFsModule.createExpoMediaPurgeOptions(),
    });
    expect(switchResult.status).toBe("switched");
    expect(await backend.fileExists(docMedia)).toBe(true);
    expect(await backend.hasPendingMediaPurge?.()).toBe(true);

    failDeletePrefixes = [];
    const recoveredSwitch = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });
    expect(recoveredSwitch.recoveredPendingPurge).toBe(true);
    expect(await backend.fileExists(docMedia)).toBe(false);
    expect(await backend.hasPendingMediaPurge?.()).toBe(false);
    store.close();
  });

  test("[criterion:CACHE-5] startup purge recovery deletes stale Space A media without deleting new Space B pins", async () => {
    const mediaFsModule = await import("./mobile-media-fs");
    const backend = createExpoMediaFileBackend();
    const spaceA = "11111111-1111-4111-8111-111111111111";
    const spaceB = "22222222-2222-4222-8222-222222222222";
    const docB = "33333333-3333-4333-8333-333333333333";
    const mediaB = "44444444-4444-4444-8444-444444444444";
    const staleSpaceAPath = backend.mediaFilePath(
      spaceA,
      "stale-a",
      "png",
      "document",
    );
    await backend.ensureSpaceMediaDir(spaceA, "document");
    files.set(staleSpaceAPath, new Uint8Array([1, 2, 3]));

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceId(spaceA);
    failDeletePrefixes = ["file:///document/almetia-media"];

    const switchResult = await performMobileSpaceSwitch({
      store,
      nextSpaceId: spaceB,
      force: true,
      clearSessionKeys: false,
      getPendingAppGroupCount: () => 0,
      clearProjectsSnapshot: async () => true,
      wipeAppGroup: async () => true,
      ...mediaFsModule.createExpoMediaPurgeOptions(),
    });
    expect(switchResult.status).toBe("switched");
    expect(await backend.hasPendingMediaPurge?.()).toBe(true);

    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: docB,
          spaceId: spaceB,
          kind: "web",
          title: "Space B pinned doc",
          author: null,
          canonicalUrl: "https://example.com/b",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: "2026-12-10T00:00:00.000Z",
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          documentId: docB,
          spaceId: spaceB,
          markdownContent: "Space B body with image",
          extractedWith: "readability",
          contentHash: "a".repeat(64),
          capturedAt: "2026-12-10T00:00:00.000Z",
          syncSeq: 1,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });
    const pinnedSpaceBPath = backend.mediaFilePath(
      spaceB,
      "pinned-b",
      "png",
      "document",
    );
    await backend.ensureSpaceMediaDir(spaceB, "document");
    files.set(pinnedSpaceBPath, new Uint8Array([9, 8, 7, 6]));
    store.upsertDocumentMediaCache({
      documentId: docB,
      mediaId: mediaB,
      spaceId: spaceB,
      localPath: pinnedSpaceBPath,
      storageRoot: "document",
      mimeType: "image/png",
      byteSize: 4,
    });
    store.pinDocumentOffline(docB, spaceB, "2026-12-10T00:01:00.000Z");

    failDeletePrefixes = [staleSpaceAPath];
    await expect(
      recoverMediaStorageOnStartup({
        getStore: () => store,
        fileBackend: backend,
      }),
    ).rejects.toThrow("Simulated delete failure");
    expect(await backend.hasPendingMediaPurge?.()).toBe(true);
    expect(await backend.fileExists(pinnedSpaceBPath)).toBe(true);

    failDeletePrefixes = [];
    const recovered = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });
    expect(recovered.recoveredPendingPurge).toBe(true);
    expect(await backend.fileExists(staleSpaceAPath)).toBe(false);
    expect(await backend.fileExists(pinnedSpaceBPath)).toBe(true);
    expect(store.listAllLiveMediaPaths()).toEqual([pinnedSpaceBPath]);
    expect(await backend.hasPendingMediaPurge?.()).toBe(false);
    store.close();
  });

  test("[criterion:CACHE-4] rejects same-length byte corruption during copyFileVerified without publishing target or leaving staging files", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const sourcePath = backend.mediaFilePath(
      spaceId,
      "corrupt1",
      "png",
      "cache",
    );
    const targetPath = backend.mediaFilePath(
      spaceId,
      "corrupt1",
      "png",
      "document",
    );
    await backend.ensureSpaceMediaDir(spaceId, "cache");
    files.set(sourcePath, new Uint8Array([1, 2, 3, 4]));

    corruptNextCopy = true;
    await expect(
      backend.copyFileVerified?.(sourcePath, targetPath),
    ).rejects.toThrow("Copied media contents did not match source.");
    expect(await backend.fileExists(targetPath)).toBe(false);
    expect([...files.keys()].filter((key) => key.includes(".tmp-"))).toEqual(
      [],
    );
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] replaces a pre-existing corrupt durable file through Expo readFileBytes hash verification", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-expo-hash";
    const docId = "22222222-2222-4222-8222-222222222222";
    const mediaId = "33333333-3333-4333-8333-333333333333";
    const nowIso = "2026-12-10T00:00:00.000Z";
    const validBytes = new Uint8Array([1, 2, 3, 4]);
    const validHash = sha256BytesHex(validBytes);

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Expo corrupt target doc",
          author: null,
          canonicalUrl: "https://example.com/expo-corrupt",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444444",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-expo-corrupt",
          capturedAt: nowIso,
          syncSeq: 1,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    const cachePath = backend.mediaFilePath(spaceId, validHash, "png", "cache");
    const docPath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );
    await backend.ensureSpaceMediaDir(spaceId, "cache");
    await backend.ensureSpaceMediaDir(spaceId, "document");
    files.set(cachePath, new Uint8Array(validBytes));
    files.set(docPath, new Uint8Array([1, 2, 3, 9]));

    expect([...((await backend.readFileBytes?.(docPath)) ?? [])]).toEqual([
      1, 2, 3, 9,
    ]);
    expect(await backend.readFileBytes?.("file:///document/missing.png")).toBe(
      null,
    );

    const pinResult = await applyReading({
      kind: "pin_offline",
      documentId: docId,
      sessionUserId: userId,
      apiBaseUrl: "https://api.example.com",
      authToken: "token-expo",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                mediaId,
                url: "https://media.example.com/valid.png",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                width: 100,
                height: 100,
                contentHash: validHash,
                expiresAt: nowIso,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(pinResult.ok).toBe(true);
    if (pinResult.ok) {
      expect(pinResult.value.offlineReady).toBe(true);
    }
    expect([...((await backend.readFileBytes?.(docPath)) ?? [])]).toEqual([
      1, 2, 3, 4,
    ]);
    store.close();
  });

  test("[criterion:CACHE-3] [criterion:CACHE-4] validates staged download bytes before moving so a corrupt download never overwrites valid durable media", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-expo-staged-hash";
    const docId = "22222222-2222-4222-8222-222222222229";
    const mediaId = "33333333-3333-4333-8333-333333333339";
    const nowIso = "2026-12-10T00:00:00.000Z";
    const validBytes = new Uint8Array([1, 2, 3, 4]);
    const corruptBytes = new Uint8Array([1, 2, 3, 9]);
    const validHash = sha256BytesHex(validBytes);

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Staged download guard doc",
          author: null,
          canonicalUrl: "https://example.com/staged-guard",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444449",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-staged-guard",
          capturedAt: nowIso,
          syncSeq: 1,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    const docPath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );
    await backend.ensureSpaceMediaDir(spaceId, "document");
    nextDownloadBytes = corruptBytes;
    onDownloadStart = () => {
      files.set(docPath, new Uint8Array(validBytes));
      store.upsertDocumentMediaCache(
        {
          documentId: docId,
          mediaId,
          spaceId,
          localPath: docPath,
          storageRoot: "document",
          mimeType: "image/png",
          byteSize: validBytes.byteLength,
        },
        { nowIso },
      );
      store.pinDocumentOffline(docId, spaceId, nowIso);
    };

    await applyReading({
      kind: "pin_offline",
      documentId: docId,
      sessionUserId: userId,
      apiBaseUrl: "https://api.example.com",
      authToken: "token-expo",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                mediaId,
                url: "https://media.example.com/corrupt.png",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                width: 100,
                height: 100,
                contentHash: validHash,
                expiresAt: nowIso,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });

    expect([...((await backend.readFileBytes?.(docPath)) ?? [])]).toEqual([
      1, 2, 3, 4,
    ]);
    expect([...files.keys()].filter((key) => key.includes(".tmp-"))).toEqual(
      [],
    );
    store.close();
  });

  test("[criterion:CACHE-4] verifies staged copy bytes by content hash before move so TOCTOU source tampering never overwrites a valid shared durable file", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-copy-toctou";
    const docA = "22222222-2222-4222-8222-222222222221";
    const docB = "22222222-2222-4222-8222-222222222222";
    const mediaId = "33333333-3333-4333-8333-333333333331";
    const nowIso = "2026-12-14T12:00:00.000Z";
    const validBytes = new Uint8Array([1, 2, 3, 4]);
    const corruptBytes = new Uint8Array([1, 2, 3, 9]);
    const validHash = sha256BytesHex(validBytes);

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: docA,
          spaceId,
          kind: "web",
          title: "Doc A TOCTOU",
          author: null,
          canonicalUrl: "https://example.com/toctou-a",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: docB,
          spaceId,
          kind: "web",
          title: "Doc B Shared Durable",
          author: null,
          canonicalUrl: "https://example.com/toctou-b",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444451",
          documentId: docA,
          spaceId,
          markdownContent: `Body A\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-toctou-a",
          capturedAt: nowIso,
          syncSeq: 3,
          deletedAt: null,
        },
        {
          id: "44444444-4444-4444-8444-444444444452",
          documentId: docB,
          spaceId,
          markdownContent: `Body B\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-toctou-b",
          capturedAt: nowIso,
          syncSeq: 4,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    const cachePath = backend.mediaFilePath(spaceId, validHash, "png", "cache");
    const docPath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );
    await backend.ensureSpaceMediaDir(spaceId, "cache");
    await backend.ensureSpaceMediaDir(spaceId, "document");
    files.set(cachePath, new Uint8Array(validBytes));
    files.set(docPath, new Uint8Array(validBytes));

    store.upsertDocumentMediaCache(
      {
        documentId: docB,
        mediaId,
        spaceId,
        localPath: docPath,
        storageRoot: "document",
        mimeType: "image/png",
        byteSize: validBytes.byteLength,
      },
      { nowIso },
    );
    store.pinDocumentOffline(docB, spaceId, nowIso);
    store.upsertDocumentMediaCache(
      {
        documentId: docA,
        mediaId,
        spaceId,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: validBytes.byteLength,
      },
      { nowIso },
    );

    let tampered = false;
    const wrappedBackend = {
      ...backend,
      readFileBytes: async (path: string) => {
        const result = (await backend.readFileBytes?.(path)) ?? null;
        if (!tampered && path === cachePath) {
          tampered = true;
          files.set(cachePath, new Uint8Array(corruptBytes));
        }
        return result;
      },
    };

    const migrated = await migratePinnedDocumentMedia({
      documentId: docA,
      sessionUserId: userId,
      spaceId,
      getStore: () => store,
      fileBackend: wrappedBackend,
      nowIso,
    });

    expect(tampered).toBe(true);
    expect(migrated.kind).toBe("storage_error");
    expect([...((await backend.readFileBytes?.(docPath)) ?? [])]).toEqual([
      1, 2, 3, 4,
    ]);
    expect([...files.keys()].filter((key) => key.includes(".tmp-"))).toEqual(
      [],
    );
    store.close();
  });

  test("[criterion:CACHE-4] protects in-flight downloaded media from startup recovery before SQLite commit and detects external deletion", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111111";
    const userId = "user-startup-sweep-race";
    const docId = "22222222-2222-4222-8222-222222222231";
    const docIdExternal = "22222222-2222-4222-8222-222222222232";
    const mediaId = "33333333-3333-4333-8333-333333333341";
    const mediaIdExternal = "33333333-3333-4333-8333-333333333342";
    const nowIso = "2026-12-14T12:00:00.000Z";
    const validBytes = new Uint8Array([5, 6, 7, 8]);
    const validHash = sha256BytesHex(validBytes);
    const externalBytes = new Uint8Array([9, 10, 11, 12]);
    const externalHash = sha256BytesHex(externalBytes);

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 1,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Startup Sweep Race Doc",
          author: null,
          canonicalUrl: "https://example.com/startup-sweep-1",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: docIdExternal,
          spaceId,
          kind: "web",
          title: "External Sweep Race Doc",
          author: null,
          canonicalUrl: "https://example.com/startup-sweep-2",
          readingStatus: "inbox",
          brainStatus: "evergreen",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444461",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-startup-1",
          capturedAt: nowIso,
          syncSeq: 3,
          deletedAt: null,
        },
        {
          id: "44444444-4444-4444-8444-444444444462",
          documentId: docIdExternal,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaIdExternal})`,
          extractedWith: "defuddle",
          contentHash: "snap-startup-2",
          capturedAt: nowIso,
          syncSeq: 4,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    const targetPath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "cache",
    );
    let sweptPathsDuringDownload: readonly string[] = [];
    const raceBackend = {
      ...backend,
      downloadToPath: async (
        url: string,
        path: string,
        options?: { readonly verifyBytes?: (bytes: Uint8Array) => boolean },
      ) => {
        nextDownloadBytes = validBytes;
        await backend.downloadToPath(url, path, options);
        const recovered = await recoverMediaStorageOnStartup({
          getStore: () => store,
          fileBackend: backend,
        });
        sweptPathsDuringDownload = recovered.sweptPaths;
      },
    };

    const result = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.example.com",
      authToken: "token-1",
      sessionUserId: userId,
      spaceId,
      documentId: docId,
      mediaSlots: [
        {
          id: "slot-1",
          mediaId,
          alt: "Pic",
          anchorOffset: 0,
          blockId: null,
          afterBlockIndex: 0,
          placement: "block",
        },
      ],
      getStore: () => store,
      fileBackend: raceBackend,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                mediaId,
                url: "https://media.example.com/startup.png",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                width: 100,
                height: 100,
                contentHash: validHash,
                expiresAt: nowIso,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      nowIso,
    });

    expect(sweptPathsDuringDownload).not.toContain(targetPath);
    expect(await backend.fileExists(targetPath)).toBe(true);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.cachedCount).toBe(1);
      expect(result.failedCount).toBe(0);
    }

    const externalPath = backend.mediaFilePath(
      spaceId,
      externalHash,
      "png",
      "cache",
    );
    const storeWithExternalDelete: typeof store = {
      ...store,
      upsertDocumentMediaCache(rawMedia, opts) {
        files.delete(externalPath);
        return store.upsertDocumentMediaCache(rawMedia, opts);
      },
    };
    nextDownloadBytes = externalBytes;
    const externalResult = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.example.com",
      authToken: "token-1",
      sessionUserId: userId,
      spaceId,
      documentId: docIdExternal,
      mediaSlots: [
        {
          id: "slot-2",
          mediaId: mediaIdExternal,
          alt: "Pic",
          anchorOffset: 0,
          blockId: null,
          afterBlockIndex: 0,
          placement: "block",
        },
      ],
      getStore: () => storeWithExternalDelete,
      fileBackend: backend,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                mediaId: mediaIdExternal,
                url: "https://media.example.com/external.png",
                mimeType: "image/png",
                byteSize: externalBytes.byteLength,
                width: 100,
                height: 100,
                contentHash: externalHash,
                expiresAt: nowIso,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      nowIso,
    });
    expect(externalResult.kind).toBe("ok");
    if (externalResult.kind === "ok") {
      expect(externalResult.cachedCount).toBe(0);
      expect(externalResult.failedCount).toBe(1);
    }
    expect(store.listDocumentMedia(docIdExternal)[0]?.local_path).toBeNull();
    store.close();
  });

  test("[criterion:CACHE-4] preserves a valid pending recovery copy when Expo File.bytes throws a transient EIO error during startup recovery", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111181";
    const docId = "22222222-2222-4222-8222-222222222281";
    const mediaId = "33333333-3333-4333-8333-333333333381";
    const nowIso = "2026-12-15T01:00:00.000Z";
    const validBytes = new Uint8Array([137, 80, 78, 71, 41, 42, 43, 44]);
    const validHash = sha256BytesHex(validBytes);
    const cachePath = backend.mediaFilePath(spaceId, validHash, "png", "cache");
    const durablePath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, "user-eio-recovery");
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Transient EIO recovery doc",
          author: null,
          canonicalUrl: "https://example.com/eio-recovery",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444481",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-eio-1",
          capturedAt: nowIso,
          syncSeq: 2,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    await backend.ensureSpaceMediaDir(spaceId, "cache");
    await backend.ensureSpaceMediaDir(spaceId, "document");
    files.set(cachePath, new Uint8Array(validBytes));
    store.upsertDocumentMediaCache(
      {
        documentId: docId,
        mediaId,
        spaceId,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: validBytes.byteLength,
        width: 100,
        height: 100,
      },
      { nowIso },
    );
    store.updateDocumentMediaPath({
      documentId: docId,
      mediaId,
      localPath: durablePath,
      storageRoot: "document",
      byteSize: validBytes.byteLength,
      nowIso,
    });
    files.delete(durablePath);

    failReadOncePaths.add(cachePath);
    const recovered = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });

    expect(recovered.deletedPaths).not.toContain(cachePath);
    expect(recovered.sweptPaths).not.toContain(cachePath);
    expect(await backend.fileExists(cachePath)).toBe(true);
    expect([...((await backend.readFileBytes?.(cachePath)) ?? [])]).toEqual([
      ...validBytes,
    ]);
    expect(store.listPendingMediaDeletes()).toContain(cachePath);
    store.close();
  });

  test("[criterion:CACHE-4] preserves a valid pending recovery copy when Expo File.exists transiently returns false during startup recovery", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111182";
    const docId = "22222222-2222-4222-8222-222222222282";
    const mediaId = "33333333-3333-4333-8333-333333333382";
    const nowIso = "2026-12-15T02:00:00.000Z";
    const validBytes = new Uint8Array([137, 80, 78, 71, 51, 52, 53, 54]);
    const validHash = sha256BytesHex(validBytes);
    const cachePath = backend.mediaFilePath(spaceId, validHash, "png", "cache");
    const durablePath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, "user-false-exists");
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "False exists recovery doc",
          author: null,
          canonicalUrl: "https://example.com/false-exists",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444482",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-false-exists-1",
          capturedAt: nowIso,
          syncSeq: 2,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    await backend.ensureSpaceMediaDir(spaceId, "cache");
    await backend.ensureSpaceMediaDir(spaceId, "document");
    files.set(cachePath, new Uint8Array(validBytes));
    store.upsertDocumentMediaCache(
      {
        documentId: docId,
        mediaId,
        spaceId,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: validBytes.byteLength,
        width: 100,
        height: 100,
      },
      { nowIso },
    );
    store.updateDocumentMediaPath({
      documentId: docId,
      mediaId,
      localPath: durablePath,
      storageRoot: "document",
      byteSize: validBytes.byteLength,
      nowIso,
    });
    files.delete(durablePath);

    falseExistsOncePaths.add(cachePath);
    const recovered = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });

    expect(recovered.deletedPaths).not.toContain(cachePath);
    expect(recovered.sweptPaths).not.toContain(cachePath);
    expect(await backend.fileExists(cachePath)).toBe(true);
    expect([...((await backend.readFileBytes?.(cachePath)) ?? [])]).toEqual([
      ...validBytes,
    ]);
    expect(store.listPendingMediaDeletes()).toContain(cachePath);
    store.close();
  });

  test("[criterion:CACHE-4] preserves the live cache source row when pin migration hits two null reads after size check so retry succeeds", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111183";
    const userId = "user-null-source-reads";
    const docId = "22222222-2222-4222-8222-222222222283";
    const mediaId = "33333333-3333-4333-8333-333333333383";
    const nowIso = "2026-12-15T02:05:00.000Z";
    const validBytes = new Uint8Array([137, 80, 78, 71, 61, 62, 63, 64]);
    const validHash = sha256BytesHex(validBytes);
    const cachePath = backend.mediaFilePath(spaceId, validHash, "png", "cache");
    const durablePath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Null source read retry doc",
          author: null,
          canonicalUrl: "https://example.com/null-source-read",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444483",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-null-source-1",
          capturedAt: nowIso,
          syncSeq: 2,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    await backend.ensureSpaceMediaDir(spaceId, "cache");
    files.set(cachePath, new Uint8Array(validBytes));
    store.upsertDocumentMediaCache(
      {
        documentId: docId,
        mediaId,
        spaceId,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: validBytes.byteLength,
        width: 100,
        height: 100,
      },
      { nowIso },
    );

    falseExistsSkipCountByPath.set(cachePath, 1);
    falseExistsRemainingByPath.set(cachePath, 2);

    const firstPin = await migratePinnedDocumentMedia({
      documentId: docId,
      sessionUserId: userId,
      spaceId,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(firstPin.kind).toBe("storage_error");
    expect(store.listDocumentMedia(docId)[0]?.local_path).toBe(cachePath);
    expect(store.listDocumentMedia(docId)[0]?.evicted_at).toBeNull();

    const recoveredBeforeRetry = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });
    expect(recoveredBeforeRetry.sweptPaths).not.toContain(cachePath);
    expect(await backend.fileExists(cachePath)).toBe(true);

    const retryPin = await migratePinnedDocumentMedia({
      documentId: docId,
      sessionUserId: userId,
      spaceId,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(retryPin.kind).toBe("ok");
    if (retryPin.kind === "ok") {
      expect(retryPin.migratedCount).toBe(1);
    }
    expect(store.listDocumentMedia(docId)[0]?.local_path).toBe(durablePath);
    expect(store.listDocumentMedia(docId)[0]?.storage_root).toBe("document");
    expect([...((await backend.readFileBytes?.(durablePath)) ?? [])]).toEqual([
      ...validBytes,
    ]);
    store.close();
  });

  test("[criterion:CACHE-4] preserves and restores a pinned durable image when Expo File.exists returns false during offline Reader recount", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111184";
    const userId = "user-recount-false-exists";
    const docId = "22222222-2222-4222-8222-222222222284";
    const mediaId = "33333333-3333-4333-8333-333333333384";
    const nowIso = "2026-12-15T02:25:00.000Z";
    const validBytes = new Uint8Array([137, 80, 78, 71, 71, 72, 73, 74]);
    const validHash = sha256BytesHex(validBytes);
    const cachePath = backend.mediaFilePath(spaceId, validHash, "png", "cache");
    const durablePath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Recount false exists doc",
          author: null,
          canonicalUrl: "https://example.com/recount-false-exists",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444484",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-recount-false-exists",
          capturedAt: nowIso,
          syncSeq: 2,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    await backend.ensureSpaceMediaDir(spaceId, "cache");
    await backend.ensureSpaceMediaDir(spaceId, "document");
    files.set(cachePath, new Uint8Array(validBytes));
    store.upsertDocumentMediaCache(
      {
        documentId: docId,
        mediaId,
        spaceId,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: validBytes.byteLength,
        width: 100,
        height: 100,
      },
      { nowIso },
    );
    const migrated = await migratePinnedDocumentMedia({
      documentId: docId,
      sessionUserId: userId,
      spaceId,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(migrated.kind).toBe("ok");
    store.pinDocumentOffline(docId, spaceId, nowIso);
    expect(await backend.fileExists(cachePath)).toBe(false);
    expect(await backend.fileExists(durablePath)).toBe(true);

    const mediaSlots = [
      {
        id: "slot-1",
        mediaId,
        alt: "Pic",
        anchorOffset: 0,
        blockId: null,
        afterBlockIndex: 0,
        placement: "block" as const,
      },
    ];

    falseExistsSkipCountByPath.set(durablePath, 2);
    falseExistsRemainingByPath.set(durablePath, 1);

    const firstOpen = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.example.com",
      authToken: "",
      sessionUserId: userId,
      spaceId,
      documentId: docId,
      mediaSlots,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(firstOpen.kind).toBe("ok");
    if (firstOpen.kind === "ok") {
      expect(firstOpen.cachedCount).toBe(1);
      expect(firstOpen.failedCount).toBe(0);
    }

    falseExistsSkipCountByPath.set(durablePath, 0);
    falseExistsRemainingByPath.set(durablePath, 10);
    const deniedOpen = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.example.com",
      authToken: "",
      sessionUserId: userId,
      spaceId,
      documentId: docId,
      mediaSlots,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(deniedOpen.kind).toBe("auth_required");

    falseExistsRemainingByPath.clear();
    const startupAfterDenial = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });
    expect(startupAfterDenial.deletedPaths).not.toContain(durablePath);
    expect(startupAfterDenial.sweptPaths).not.toContain(durablePath);
    expect(await backend.fileExists(durablePath)).toBe(true);
    expect([...((await backend.readFileBytes?.(durablePath)) ?? [])]).toEqual([
      ...validBytes,
    ]);

    const recoveredOpen = await ensureDocumentMediaCached({
      apiBaseUrl: "https://api.example.com",
      authToken: "",
      sessionUserId: userId,
      spaceId,
      documentId: docId,
      mediaSlots,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(recoveredOpen.kind).toBe("ok");
    if (recoveredOpen.kind === "ok") {
      expect(recoveredOpen.cachedCount).toBe(1);
      expect(recoveredOpen.failedCount).toBe(0);
    }
    expect(store.listDocumentMedia(docId)[0]?.local_path).toBe(durablePath);
    expect(store.listDocumentMedia(docId)[0]?.storage_root).toBe("document");
    store.close();
  });

  test("[criterion:CACHE-4] preserves and restores an existing durable image when pin verification hits four false existence checks", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111185";
    const userId = "user-pin-durable-false-exists";
    const docId = "22222222-2222-4222-8222-222222222285";
    const mediaId = "33333333-3333-4333-8333-333333333385";
    const nowIso = "2026-12-15T02:30:00.000Z";
    const validBytes = new Uint8Array([137, 80, 78, 71, 81, 82, 83, 84]);
    const validHash = sha256BytesHex(validBytes);
    const cachePath = backend.mediaFilePath(spaceId, validHash, "png", "cache");
    const durablePath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Durable false exists pin doc",
          author: null,
          canonicalUrl: "https://example.com/durable-false-exists",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444485",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-durable-false-exists",
          capturedAt: nowIso,
          syncSeq: 2,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    await backend.ensureSpaceMediaDir(spaceId, "cache");
    await backend.ensureSpaceMediaDir(spaceId, "document");
    files.set(cachePath, new Uint8Array(validBytes));
    store.upsertDocumentMediaCache(
      {
        documentId: docId,
        mediaId,
        spaceId,
        localPath: cachePath,
        storageRoot: "cache",
        mimeType: "image/png",
        byteSize: validBytes.byteLength,
        width: 100,
        height: 100,
      },
      { nowIso },
    );
    const initialPin = await migratePinnedDocumentMedia({
      documentId: docId,
      sessionUserId: userId,
      spaceId,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(initialPin.kind).toBe("ok");
    store.pinDocumentOffline(docId, spaceId, nowIso);
    expect(await backend.fileExists(cachePath)).toBe(false);
    expect(await backend.fileExists(durablePath)).toBe(true);

    falseExistsSkipCountByPath.set(durablePath, 0);
    falseExistsRemainingByPath.set(durablePath, 4);
    const failedPin = await migratePinnedDocumentMedia({
      documentId: docId,
      sessionUserId: userId,
      spaceId,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(failedPin.kind).toBe("storage_error");

    falseExistsRemainingByPath.clear();
    expect(await backend.fileExists(durablePath)).toBe(true);
    expect([...((await backend.readFileBytes?.(durablePath)) ?? [])]).toEqual([
      ...validBytes,
    ]);

    const startup = await recoverMediaStorageOnStartup({
      getStore: () => store,
      fileBackend: backend,
    });
    expect(startup.deletedPaths).not.toContain(durablePath);
    expect(startup.sweptPaths).not.toContain(durablePath);
    expect(await backend.fileExists(durablePath)).toBe(true);
    expect([...((await backend.readFileBytes?.(durablePath)) ?? [])]).toEqual([
      ...validBytes,
    ]);

    const retryPin = await migratePinnedDocumentMedia({
      documentId: docId,
      sessionUserId: userId,
      spaceId,
      getStore: () => store,
      fileBackend: backend,
      nowIso,
    });
    expect(retryPin.kind).toBe("ok");
    expect(store.listDocumentMedia(docId)[0]?.local_path).toBe(durablePath);
    expect(store.listDocumentMedia(docId)[0]?.storage_root).toBe("document");
    expect(store.listDocumentMedia(docId)[0]?.evicted_at).toBeNull();
    store.close();
  });

  test("[criterion:CACHE-4] [criterion:CACHE-5] sign-out interrupts a stalled pinned-media backfill download, cleans late staging files, and preserves shared downloads while another owner remains active", async () => {
    const backend = createExpoMediaFileBackend();
    const spaceId = "11111111-1111-4111-8111-111111111191";
    const userId = "user-stalled-backfill-signout";
    const docId = "22222222-2222-4222-8222-222222222291";
    const mediaId = "33333333-3333-4333-8333-333333333391";
    const nowIso = "2026-12-15T11:00:00.000Z";
    const validBytes = new Uint8Array([137, 80, 78, 71, 91, 92, 93, 94]);
    const validHash = sha256BytesHex(validBytes);
    const durablePath = backend.mediaFilePath(
      spaceId,
      validHash,
      "png",
      "document",
    );

    const store = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store.initSchema();
    store.setActiveSpaceOwner(spaceId, userId);
    store.applyDelta({
      cursorXid: 1,
      cursorSeq: 2,
      hasMore: false,
      documents: [
        {
          id: docId,
          spaceId,
          kind: "web",
          title: "Pinned doc with stalled backfill",
          author: null,
          canonicalUrl: "https://example.com/stalled-backfill",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444491",
          documentId: docId,
          spaceId,
          markdownContent: `Body\n\n![Pic](almetia-media:${mediaId})`,
          extractedWith: "defuddle",
          contentHash: "snap-stalled-backfill",
          capturedAt: nowIso,
          syncSeq: 2,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });
    store.pinDocumentOffline(docId, spaceId, nowIso);

    let markDownloadEntered: (() => void) | null = null;
    const downloadEntered = new Promise<void>((resolve) => {
      markDownloadEntered = resolve;
    });
    const stalledDownloadGate: { resolve: (() => void) | null } = {
      resolve: null,
    };
    let capturedSignal: AbortSignal | undefined;
    let capturedStagingUri: string | null = null;
    let migrateCalledAfterCancel = false;

    customDownloadHandler = async (_url, destination, options) => {
      capturedSignal = options?.signal;
      capturedStagingUri = destination.uri;
      files.set(destination.uri, new Uint8Array([1, 2]));
      markDownloadEntered?.();
      await new Promise<void>((resolve) => {
        stalledDownloadGate.resolve = resolve;
      });
      files.set(destination.uri, new Uint8Array(validBytes));
      return destination;
    };

    const syncFetch: SyncFetch = async (url) => {
      if (url.endsWith("/v1/space/me")) {
        return new Response(JSON.stringify({ id: spaceId }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/v1/sync/pull")) {
        return new Response(
          JSON.stringify({
            cursorXid: 1,
            cursorSeq: 2,
            hasMore: false,
            documents: [],
            snapshots: [],
            highlights: [],
            recallCards: [],
            notes: [],
            projects: [],
            projectItems: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/media/resolve")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                mediaId,
                url: "https://media.example.com/stalled.png",
                expiresAt: "2026-12-15T16:00:00.000Z",
                mimeType: "image/png",
                byteSize: validBytes.byteLength,
                contentHash: validHash,
                width: 100,
                height: 100,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const syncPromise = syncMobileSpace({
      store,
      apiBaseUrl: "https://api.example.com",
      authToken: "token-1",
      userId,
      fetchFn: syncFetch,
      nowIso,
      hydratePinnedDocumentMedia: async ({
        documentId,
        spaceId: targetSpaceId,
        markdownContent,
        authToken,
        userId: activeUserId,
        signal,
      }) => {
        if (activeUserId === undefined || activeUserId.length === 0) return;
        const slots = projectMarkdownToReaderText(markdownContent).media;
        const cached = await ensureDocumentMediaCached({
          apiBaseUrl: "https://api.example.com",
          authToken,
          sessionUserId: activeUserId,
          spaceId: targetSpaceId,
          documentId,
          mediaSlots: slots,
          getStore: () => store,
          fileBackend: backend,
          fetchFn: syncFetch,
          signal,
        });
        if (signal?.aborted || cached.kind === "cancelled") {
          return;
        }
        migrateCalledAfterCancel = true;
        await migratePinnedDocumentMedia({
          documentId,
          sessionUserId: activeUserId,
          spaceId: targetSpaceId,
          getStore: () => store,
          fileBackend: backend,
          signal,
        });
      },
    });

    await downloadEntered;

    const signOutPromise = performMobileSignOut({
      store,
      storage: {
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
        clearAll: async () => {},
      },
      purgeLocalMedia: () => backend.purgeAllMedia(),
      markPendingMediaPurge: () => backend.markPendingMediaPurge?.(),
      clearPendingMediaPurge: () => backend.clearPendingMediaPurge?.(),
      wipeAppGroup: async () => true,
      force: true,
    });

    const signOutOutcome = await Promise.race([
      signOutPromise.then((value) => ({ completed: true, value })),
      new Promise<{ readonly completed: false }>((resolve) => {
        setTimeout(() => resolve({ completed: false }), 500);
      }),
    ]);

    expect(signOutOutcome.completed).toBe(true);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(true);
    expect(migrateCalledAfterCancel).toBe(false);

    const syncResult = await syncPromise;
    expect(syncResult.cancelled).toBe(true);

    stalledDownloadGate.resolve?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(await backend.fileExists(durablePath)).toBe(false);
    if (capturedStagingUri !== null) {
      expect(files.has(capturedStagingUri)).toBe(false);
    }

    const store2 = createLocalSpaceStore(await openAutoSqlite(":memory:"));
    store2.initSchema();
    store2.setActiveSpaceOwner(spaceId, userId);
    const docA = "22222222-2222-4222-8222-222222222292";
    const docB = "22222222-2222-4222-8222-222222222293";
    const mediaA = "33333333-3333-4333-8333-333333333392";
    const mediaB = "33333333-3333-4333-8333-333333333393";
    store2.applyDelta({
      cursorXid: 1,
      cursorSeq: 4,
      hasMore: false,
      documents: [
        {
          id: docA,
          spaceId,
          kind: "web",
          title: "Doc A shared media",
          author: null,
          canonicalUrl: "https://example.com/shared-a",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 1,
          updatedAt: nowIso,
          deletedAt: null,
        },
        {
          id: docB,
          spaceId,
          kind: "web",
          title: "Doc B shared media",
          author: null,
          canonicalUrl: "https://example.com/shared-b",
          readingStatus: "later",
          brainStatus: "none",
          fetchStatus: "ready",
          readingProgress: 0,
          syncSeq: 2,
          updatedAt: nowIso,
          deletedAt: null,
        },
      ],
      snapshots: [
        {
          id: "44444444-4444-4444-8444-444444444492",
          documentId: docA,
          spaceId,
          markdownContent: `![A](almetia-media:${mediaA})`,
          extractedWith: "defuddle",
          contentHash: "snap-shared-a",
          capturedAt: nowIso,
          syncSeq: 3,
          deletedAt: null,
        },
        {
          id: "44444444-4444-4444-8444-444444444493",
          documentId: docB,
          spaceId,
          markdownContent: `![B](almetia-media:${mediaB})`,
          extractedWith: "defuddle",
          contentHash: "snap-shared-b",
          capturedAt: nowIso,
          syncSeq: 4,
          deletedAt: null,
        },
      ],
      highlights: [],
      recallCards: [],
      notes: [],
      projects: [],
      projectItems: [],
    });

    let markSharedDownloadEntered: (() => void) | null = null;
    const sharedDownloadEntered = new Promise<void>((resolve) => {
      markSharedDownloadEntered = resolve;
    });
    const sharedDownloadGate: { release: (() => void) | null } = {
      release: null,
    };
    let sharedSignal: AbortSignal | undefined;
    let sharedDownloadCount = 0;

    customDownloadHandler = async (_url, destination, options) => {
      sharedDownloadCount += 1;
      sharedSignal = options?.signal;
      markSharedDownloadEntered?.();
      await new Promise<void>((resolve) => {
        sharedDownloadGate.release = resolve;
      });
      files.set(destination.uri, new Uint8Array(validBytes));
      return destination;
    };

    let markSharedBJoined: (() => void) | null = null;
    const sharedBJoined = new Promise<void>((resolve) => {
      markSharedBJoined = resolve;
    });
    let resolveCount = 0;
    const sharedFetch: SyncFetch = async (_url, init) => {
      resolveCount += 1;
      const body =
        typeof init?.body === "string"
          ? JSON.parse(init.body)
          : { mediaIds: [] };
      const requestedId: string = body.mediaIds[0];
      if (resolveCount === 2) {
        queueMicrotask(() => {
          setTimeout(() => markSharedBJoined?.(), 20);
        });
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              mediaId: requestedId,
              url: "https://media.example.com/shared.png",
              expiresAt: "2026-12-15T16:00:00.000Z",
              mimeType: "image/png",
              byteSize: validBytes.byteLength,
              contentHash: validHash,
              width: 100,
              height: 100,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const controllerA = new AbortController();
    const runA = ensureDocumentMediaCached({
      apiBaseUrl: "https://api.example.com",
      authToken: "token-1",
      sessionUserId: userId,
      spaceId,
      documentId: docA,
      mediaSlots: projectMarkdownToReaderText(`![A](almetia-media:${mediaA})`)
        .media,
      getStore: () => store2,
      fileBackend: backend,
      fetchFn: sharedFetch,
      signal: controllerA.signal,
    });
    await sharedDownloadEntered;

    const runB = ensureDocumentMediaCached({
      apiBaseUrl: "https://api.example.com",
      authToken: "token-1",
      sessionUserId: userId,
      spaceId,
      documentId: docB,
      mediaSlots: projectMarkdownToReaderText(`![B](almetia-media:${mediaB})`)
        .media,
      getStore: () => store2,
      fileBackend: backend,
      fetchFn: sharedFetch,
    });
    await sharedBJoined;

    controllerA.abort();
    const resA = await runA;
    expect(resA.kind).toBe("cancelled");
    expect(sharedSignal?.aborted).toBe(false);

    sharedDownloadGate.release?.();
    const resB = await runB;
    expect(resB.kind).toBe("ok");
    if (resB.kind === "ok") {
      expect(resB.cachedCount).toBe(1);
    }
    expect(sharedDownloadCount).toBe(1);
    const cachePath = backend.mediaFilePath(spaceId, validHash, "png", "cache");
    expect(await backend.fileExists(cachePath)).toBe(true);

    store2.close();
    store.close();
  });
});
