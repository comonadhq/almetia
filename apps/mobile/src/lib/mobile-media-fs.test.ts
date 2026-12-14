import { beforeEach, describe, expect, mock, test } from "bun:test";

const files = new Map<string, Uint8Array>();
const dirs = new Set<string>(["file:///cache", "file:///document"]);
let failDeletePrefixes: string[] = [];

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
    return files.has(this.uri);
  }
  get size(): number {
    return files.get(this.uri)?.byteLength ?? 0;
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
    files.set(destination.uri, new Uint8Array(sourceBytes));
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
    files.delete(this.uri);
  }
  static async downloadFileAsync(
    _url: string,
    destination: MockFile,
  ): Promise<MockFile> {
    await Promise.resolve();
    files.set(destination.uri, new Uint8Array([1, 2, 3, 4]));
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
    files.clear();
    dirs.clear();
    dirs.add("file:///cache");
    dirs.add("file:///document");
    failDeletePrefixes = [];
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
});
