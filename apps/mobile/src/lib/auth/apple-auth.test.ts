import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  APPLE_AUTH_CANCELLED_CODE,
  formatSignedInAccountLabel,
  generateRawNonceHex,
  isAppleAuthCancelledError,
  signInWithAppleToken,
} from "./apple-auth";

const AppleAppConfigSchema = z.object({
  expo: z.object({
    ios: z.object({
      usesAppleSignIn: z.boolean().optional(),
    }),
    plugins: z.array(z.union([z.string(), z.tuple([z.string(), z.unknown()])])),
  }),
});

describe("Sign in with Apple mobile flow [control:b12-apple-auth] [criterion:B12-APPLE-1] [criterion:B12-APPLE-2]", () => {
  test("enables iOS usesAppleSignIn and expo-apple-authentication plugin in app.json", () => {
    const appJsonPath = resolve(import.meta.dir, "../../../app.json");
    const parsed = AppleAppConfigSchema.parse(
      JSON.parse(readFileSync(appJsonPath, "utf8")),
    );
    expect(parsed.expo.ios.usesAppleSignIn).toBe(true);
    const pluginNames = parsed.expo.plugins.map((entry) =>
      typeof entry === "string" ? entry : entry[0],
    );
    expect(pluginNames).toContain("expo-apple-authentication");
  });

  test("generates 64-char hex raw nonce from 32 random bytes and rejects shorter inputs", () => {
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) {
      bytes[i] = i;
    }
    const raw = generateRawNonceHex(bytes);
    expect(raw).toBe(
      "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
    );
    expect(() => generateRawNonceHex(new Uint8Array(16))).toThrow();
  });

  test("hashes raw nonce for Apple and passes raw nonce plus identityToken to Supabase signInWithIdToken", async () => {
    const bytes = new Uint8Array(32).fill(0xab);
    const expectedRawNonce = "ab".repeat(32);
    const receivedAppleOptions: { readonly nonce: string }[] = [];
    const receivedSupabaseCalls: {
      readonly provider: "apple";
      readonly token: string;
      readonly nonce: string;
    }[] = [];

    const session = await signInWithAppleToken({
      isAvailable: async () => true,
      getRandomBytes: async (byteLength) => {
        expect(byteLength).toBe(32);
        return bytes;
      },
      sha256Hex: async (input) => `sha256:${input}`,
      requestCredential: async (options) => {
        receivedAppleOptions.push(options);
        return { identityToken: "apple-jwt-token-123" };
      },
      signInWithIdToken: async (input) => {
        receivedSupabaseCalls.push(input);
        return {
          session: {
            access_token: "supa-access-1",
            user: { id: "user-apple-1", email: "privaterelay@example.com" },
          },
          errorMessage: null,
        };
      },
    });

    expect(receivedAppleOptions).toEqual([
      { nonce: `sha256:${expectedRawNonce}` },
    ]);
    expect(receivedSupabaseCalls).toEqual([
      {
        provider: "apple",
        token: "apple-jwt-token-123",
        nonce: expectedRawNonce,
      },
    ]);
    expect(session).toEqual({
      access_token: "supa-access-1",
      user: { id: "user-apple-1", email: "privaterelay@example.com" },
    });
  });

  test("returns null cleanly on ERR_REQUEST_CANCELED without calling Supabase", async () => {
    let supabaseCalled = false;
    const cancelError = Object.assign(new Error("User cancelled"), {
      code: APPLE_AUTH_CANCELLED_CODE,
    });
    expect(isAppleAuthCancelledError(cancelError)).toBe(true);
    expect(isAppleAuthCancelledError(new Error("Network error"))).toBe(false);

    const session = await signInWithAppleToken({
      isAvailable: async () => true,
      getRandomBytes: async () => new Uint8Array(32).fill(1),
      sha256Hex: async (input) => `hash:${input}`,
      requestCredential: async () => {
        throw cancelError;
      },
      signInWithIdToken: async () => {
        supabaseCalled = true;
        return { session: null, errorMessage: null };
      },
    });

    expect(session).toBeNull();
    expect(supabaseCalled).toBe(false);
  });

  test("rejects unavailable devices, missing identityToken, and Supabase errors", async () => {
    await expect(
      signInWithAppleToken({
        isAvailable: async () => false,
        getRandomBytes: async () => new Uint8Array(32),
        sha256Hex: async (v) => v,
        requestCredential: async () => ({ identityToken: "unused" }),
        signInWithIdToken: async () => ({ session: null, errorMessage: null }),
      }),
    ).rejects.toThrow("Sign in with Apple is not available on this device");

    await expect(
      signInWithAppleToken({
        isAvailable: async () => true,
        getRandomBytes: async () => new Uint8Array(32),
        sha256Hex: async (v) => v,
        requestCredential: async () => ({ identityToken: null }),
        signInWithIdToken: async () => ({ session: null, errorMessage: null }),
      }),
    ).rejects.toThrow("Apple did not return an identity token");

    await expect(
      signInWithAppleToken({
        isAvailable: async () => true,
        getRandomBytes: async () => new Uint8Array(32),
        sha256Hex: async (v) => v,
        requestCredential: async () => ({ identityToken: "apple-jwt" }),
        signInWithIdToken: async () => ({
          session: null,
          errorMessage: "Invalid Apple token",
        }),
      }),
    ).rejects.toThrow("Invalid Apple token");
  });

  test("formats signed-in account label safely when email is omitted", () => {
    expect(formatSignedInAccountLabel("reader@example.com", "apple")).toBe(
      "reader@example.com",
    );
    expect(formatSignedInAccountLabel("   ", "apple")).toBe(
      "Signed in with Apple",
    );
    expect(formatSignedInAccountLabel(null, "apple")).toBe(
      "Signed in with Apple",
    );
    expect(formatSignedInAccountLabel(undefined, "google")).toBe("Signed in");
    expect(formatSignedInAccountLabel(null)).toBe("Signed in");
  });
});
