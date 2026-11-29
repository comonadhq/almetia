import { describe, expect, test } from "bun:test";
import {
  createChunkedSecureStorage,
  normalizeMobileEmail,
  parseMobileAuthCallback,
  sanitizeMobileOtpCode,
  type SecureStoreBackend,
} from "./secure-storage";

function createLimitEnforcingBackend(maxBytes = 2048): {
  readonly backend: SecureStoreBackend;
  readonly map: Map<string, string>;
} {
  const map = new Map<string, string>();
  const backend: SecureStoreBackend = {
    async getItemAsync(key) {
      return map.get(key) ?? null;
    },
    async setItemAsync(key, value) {
      if (Buffer.byteLength(value, "utf8") > maxBytes) {
        throw new Error(
          `Value exceeds ${String(maxBytes)} byte Keychain limit`,
        );
      }
      map.set(key, value);
    },
    async deleteItemAsync(key) {
      map.delete(key);
    },
  };
  return { backend, map };
}

describe("@almetia/mobile auth storage and callback helpers", () => {
  test("chunks large Supabase sessions under the 2048-byte Keychain limit and cleans stale chunks on shrink or remove", async () => {
    const { backend, map } = createLimitEnforcingBackend(2048);
    const storage = createChunkedSecureStorage(backend);

    const largeSession = JSON.stringify({
      access_token: "a".repeat(1600),
      refresh_token: "r".repeat(1600),
      user: { id: "user-1", email: "reader@almetia.com" },
    });
    expect(Buffer.byteLength(largeSession, "utf8")).toBeGreaterThan(2048);

    await storage.setItem("sb-almetia-auth-token", largeSession);
    expect(await storage.getItem("sb-almetia-auth-token")).toBe(largeSession);
    expect(map.get("sb-almetia-auth-token.__n")).toBe("2");

    const shorter = '{"access_token":"short"}';
    await storage.setItem("sb-almetia-auth-token", shorter);
    expect(await storage.getItem("sb-almetia-auth-token")).toBe(shorter);
    expect(map.has("sb-almetia-auth-token.__1")).toBe(false);

    await storage.removeItem("sb-almetia-auth-token");
    expect(await storage.getItem("sb-almetia-auth-token")).toBeNull();
    expect(map.size).toBe(0);
  });

  test("reads legacy single-key values seamlessly", async () => {
    const { backend, map } = createLimitEnforcingBackend(2048);
    map.set("legacy-key", "legacy-value");
    const storage = createChunkedSecureStorage(backend);
    expect(await storage.getItem("legacy-key")).toBe("legacy-value");
  });

  test("parses PKCE code, token_hash, error, and non-auth callback URLs", () => {
    expect(
      parseMobileAuthCallback("almetia://auth/callback?code=pkce_12345"),
    ).toEqual({ kind: "code", code: "pkce_12345" });

    expect(
      parseMobileAuthCallback(
        "almetia://auth/callback?token_hash=th_999&type=signup",
      ),
    ).toEqual({ kind: "token_hash", tokenHash: "th_999", type: "signup" });

    expect(
      parseMobileAuthCallback(
        "almetia://auth/callback#error=access_denied&error_description=User+cancelled",
      ),
    ).toEqual({ kind: "error", message: "User cancelled" });

    expect(parseMobileAuthCallback("almetia://recall")).toEqual({
      kind: "none",
    });
  });

  test("normalizes email and sanitizes pasted 6-digit OTP codes", () => {
    expect(normalizeMobileEmail("  Alex@Almetia.COM ")).toBe(
      "alex@almetia.com",
    );
    expect(sanitizeMobileOtpCode("Code: 123 456 789")).toBe("123456");
  });
});
