import { z } from "zod";

export const SECURE_STORE_CHUNK_SIZE = 1800;
const TRACKED_KEYS_STORAGE_KEY = "almetia.auth.tracked_keys";
const TrackedKeysSchema = z.array(z.string());

export interface SecureStoreBackend {
  readonly getItemAsync: (key: string) => Promise<string | null>;
  readonly setItemAsync: (key: string, value: string) => Promise<void>;
  readonly deleteItemAsync: (key: string) => Promise<void>;
}

export interface MobileAuthStorage {
  readonly getItem: (key: string) => Promise<string | null>;
  readonly setItem: (key: string, value: string) => Promise<void>;
  readonly removeItem: (key: string) => Promise<void>;
  readonly clearAll: () => Promise<void>;
}

function countKey(baseKey: string): string {
  return `${baseKey}.__n`;
}

function chunkKey(baseKey: string, index: number): string {
  return `${baseKey}.__${String(index)}`;
}

export function deriveSupabaseStorageKey(supabaseUrl: string): string | null {
  try {
    const parsed = new URL(supabaseUrl);
    const [firstLabel] = parsed.hostname.split(".");
    if (firstLabel === undefined || firstLabel.length === 0) {
      return null;
    }
    return `sb-${firstLabel}-auth-token`;
  } catch {
    return null;
  }
}

export function deriveSupabaseAuthKeys(supabaseUrl: string): readonly string[] {
  const baseKey = deriveSupabaseStorageKey(supabaseUrl);
  if (baseKey === null) {
    return [];
  }
  return [
    baseKey,
    `${baseKey}-user`,
    `${baseKey}-code-verifier`,
    `${baseKey}-flows-code-verifier`,
  ];
}

export function createChunkedSecureStorage(
  backend: SecureStoreBackend,
  chunkSize = SECURE_STORE_CHUNK_SIZE,
  knownKeys: readonly string[] = [],
): MobileAuthStorage {
  async function readTrackedKeys(): Promise<Set<string>> {
    const raw = await backend.getItemAsync(TRACKED_KEYS_STORAGE_KEY);
    if (raw === null) return new Set();
    try {
      const parsed = TrackedKeysSchema.safeParse(JSON.parse(raw));
      return parsed.success ? new Set(parsed.data) : new Set();
    } catch {
      return new Set();
    }
  }

  async function writeTrackedKeys(keys: Set<string>): Promise<void> {
    if (keys.size === 0) {
      await backend.deleteItemAsync(TRACKED_KEYS_STORAGE_KEY);
      return;
    }
    await backend.setItemAsync(
      TRACKED_KEYS_STORAGE_KEY,
      JSON.stringify(Array.from(keys)),
    );
  }

  async function removeSingleKey(key: string): Promise<void> {
    const rawCount = await backend.getItemAsync(countKey(key));
    const total = rawCount !== null ? Number.parseInt(rawCount, 10) : 0;
    if (Number.isFinite(total) && total > 0) {
      for (let i = 0; i < total; i += 1) {
        await backend.deleteItemAsync(chunkKey(key, i));
      }
    }
    await backend.deleteItemAsync(countKey(key));
    await backend.deleteItemAsync(key);
  }

  return {
    async getItem(key: string): Promise<string | null> {
      const rawCount = await backend.getItemAsync(countKey(key));
      if (rawCount === null) {
        return backend.getItemAsync(key);
      }
      const total = Number.parseInt(rawCount, 10);
      if (!Number.isFinite(total) || total <= 0) {
        return null;
      }
      const parts: string[] = [];
      for (let i = 0; i < total; i += 1) {
        const piece = await backend.getItemAsync(chunkKey(key, i));
        if (piece === null) {
          return null;
        }
        parts.push(piece);
      }
      return parts.join("");
    },

    async setItem(key: string, value: string): Promise<void> {
      const previousRawCount = await backend.getItemAsync(countKey(key));
      const previousCount =
        previousRawCount !== null ? Number.parseInt(previousRawCount, 10) : 0;

      const chunks: string[] = [];
      for (let offset = 0; offset < value.length; offset += chunkSize) {
        chunks.push(value.slice(offset, offset + chunkSize));
      }
      if (chunks.length === 0) {
        chunks.push("");
      }

      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        if (chunk !== undefined) {
          await backend.setItemAsync(chunkKey(key, i), chunk);
        }
      }
      await backend.setItemAsync(countKey(key), String(chunks.length));
      await backend.deleteItemAsync(key);

      if (Number.isFinite(previousCount) && previousCount > chunks.length) {
        for (let i = chunks.length; i < previousCount; i += 1) {
          await backend.deleteItemAsync(chunkKey(key, i));
        }
      }

      const tracked = await readTrackedKeys();
      tracked.add(key);
      await writeTrackedKeys(tracked);
    },

    async removeItem(key: string): Promise<void> {
      await removeSingleKey(key);
      const tracked = await readTrackedKeys();
      tracked.delete(key);
      await writeTrackedKeys(tracked);
    },

    async clearAll(): Promise<void> {
      const keysToRemove = await readTrackedKeys();
      for (const key of knownKeys) {
        keysToRemove.add(key);
      }
      for (const key of keysToRemove) {
        await removeSingleKey(key);
      }
      await backend.deleteItemAsync(TRACKED_KEYS_STORAGE_KEY);
    },
  };
}

export type ParsedMobileAuthCallback =
  | { readonly kind: "code"; readonly code: string }
  | {
      readonly kind: "token_hash";
      readonly tokenHash: string;
      readonly type: "email" | "signup" | "magiclink";
    }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "none" };

const ALLOWED_OTP_TYPES = new Set(["email", "signup", "magiclink"]);

export function parseMobileAuthCallback(
  rawUrl: string,
): ParsedMobileAuthCallback {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { kind: "none" };
  }

  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  const readParam = (name: string): string | null =>
    parsed.searchParams.get(name) ?? hashParams.get(name);

  const errorDesc = readParam("error_description") ?? readParam("error");
  if (errorDesc && errorDesc.trim().length > 0) {
    return { kind: "error", message: errorDesc.trim() };
  }

  const code = readParam("code")?.trim();
  if (code && code.length > 0) {
    return { kind: "code", code };
  }

  const tokenHash = readParam("token_hash")?.trim();
  const type = readParam("type")?.trim();
  if (
    tokenHash &&
    tokenHash.length > 0 &&
    type &&
    ALLOWED_OTP_TYPES.has(type)
  ) {
    const validType =
      type === "signup"
        ? "signup"
        : type === "magiclink"
          ? "magiclink"
          : "email";
    return { kind: "token_hash", tokenHash, type: validType };
  }

  return { kind: "none" };
}

export function normalizeMobileEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function sanitizeMobileOtpCode(raw: string): string {
  return raw.replace(/\D/g, "").slice(0, 6);
}
