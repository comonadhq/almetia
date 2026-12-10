import { describe, expect, test } from "bun:test";
import {
  completesCode,
  cooldownRemaining,
  formatCooldown,
  normalizeEmail,
  sanitiseCode,
} from "./code-helpers";
import {
  confirmLanding,
  continueHref,
  isSameOriginPost,
  linkErrorHref,
} from "./confirm-landing";
import { internalPath, safePostAuthPath } from "./internal-path";

describe("internalPath and safePostAuthPath", () => {
  test("rejects protocol-relative, external URLs, and auth redirect loops", () => {
    expect(internalPath("//evil.com/phish")).toBe("/");
    expect(internalPath("https://evil.com")).toBe("/");
    expect(internalPath("/documents/123?tab=notes")).toBe(
      "/documents/123?tab=notes",
    );
    expect(safePostAuthPath("/login?error=auth")).toBe("/");
    expect(safePostAuthPath("/auth/confirm")).toBe("/");
    expect(safePostAuthPath("/reader/../login")).toBe("/");
    expect(safePostAuthPath("/reader/../auth/confirm")).toBe("/");
    expect(safePostAuthPath("/a/..//evil.com")).toBe("/");
    expect(safePostAuthPath("/recall")).toBe("/recall");
  });
});

describe("confirmLanding and login-CSRF guard", () => {
  test("extracts token_hash, type, and nested next from redirect_to safely", () => {
    const params = new URLSearchParams({
      token_hash: "pkce_hash_123",
      type: "email",
      redirect_to: "https://app.almetia.com/auth/confirm?next=%2Fbrain",
    });
    expect(confirmLanding(params)).toEqual({
      code: null,
      tokenHash: "pkce_hash_123",
      type: "email",
      next: "/brain",
    });
    expect(
      continueHref({
        tokenHash: "pkce_hash_123",
        type: "email",
        next: "/brain",
      }),
    ).toBe("/auth/continue?token_hash=pkce_hash_123&type=email&next=%2Fbrain");
    expect(linkErrorHref("/brain")).toBe("/login?error=auth&next=%2Fbrain");
  });

  test("rejects cross-site POSTs and allows same-origin POSTs", () => {
    expect(
      isSameOriginPost({
        secFetchSite: "cross-site",
        origin: "https://evil.example",
        host: "app.almetia.com",
        forwardedHost: null,
      }),
    ).toBe(false);
    expect(
      isSameOriginPost({
        secFetchSite: "same-origin",
        origin: "https://app.almetia.com",
        host: "app.almetia.com",
        forwardedHost: null,
      }),
    ).toBe(true);
    expect(
      isSameOriginPost({
        secFetchSite: null,
        origin: "https://app.almetia.com",
        host: "localhost:3601",
        forwardedHost: "app.almetia.com",
      }),
    ).toBe(true);
  });
});

describe("OTP code and cooldown helpers", () => {
  test("sanitises pasted text with spaces or labels into 6 digits", () => {
    expect(sanitiseCode("Code: 123-456")).toBe("123456");
    expect(sanitiseCode("98 76 54 32")).toBe("987654");
    expect(completesCode("12345", "123456")).toBe(true);
    expect(completesCode("123456", "123456")).toBe(false);
  });

  test("formats resend countdown and normalizes email", () => {
    expect(cooldownRemaining(1_000, 19_000, 60)).toBe(42);
    expect(formatCooldown(42)).toBe("0:42");
    expect(formatCooldown(0)).toBe("0:00");
    expect(normalizeEmail("  Alex@Almetia.COM ")).toBe("alex@almetia.com");
    expect(normalizeEmail("not-an-email")).toBeNull();
  });
});
