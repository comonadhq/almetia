import { describe, expect, test } from "bun:test";
import {
  CAPTURE_UPLOAD_PROVIDERS,
  EXTENSION_TOKEN_SCOPES,
  ExtensionAuthorizeInputSchema,
  ExtensionTokenExchangeInputSchema,
  isAllowedExtensionCorsOrigin,
  isAllowedExtensionRedirect,
  MAX_WEB_CLIP_UPLOAD_BYTES,
  PageCaptureInputSchema,
  parseExtensionRedirectAllowlist,
} from "./index";

describe("B09 extension auth and page capture schemas [control:b09-extension-schemas] [criterion:B09-SCHEMA-1] [criterion:B09-AUTH-5] [criterion:B09-CAPTURE-2]", () => {
  const chromeId = "abcdefghijklmnopabcdefghijklmnop";
  const chromeRedirect = `https://${chromeId}.chromiumapp.org/`;
  const firefoxRedirect = "https://abc123.extensions.allizom.org/";

  test("enforces exact canonical HTTPS redirect allowlisting and fails closed when unset", () => {
    expect(parseExtensionRedirectAllowlist(undefined)).toEqual([]);
    expect(parseExtensionRedirectAllowlist("")).toEqual([]);
    expect(isAllowedExtensionRedirect(chromeRedirect, [])).toBe(false);

    const allowlist = parseExtensionRedirectAllowlist(
      `${chromeRedirect}, ${firefoxRedirect}, https://UPPER.chromiumapp.org/, https://${chromeId}.chromiumapp.org/?q=1, https://${chromeId}.chromiumapp.org/#frag, http://${chromeId}.chromiumapp.org/`,
    );
    expect(allowlist).toEqual([chromeRedirect, firefoxRedirect]);

    expect(isAllowedExtensionRedirect(chromeRedirect, allowlist)).toBe(true);
    expect(isAllowedExtensionRedirect(firefoxRedirect, allowlist)).toBe(true);
    expect(
      isAllowedExtensionRedirect(
        `https://${chromeId.toUpperCase()}.chromiumapp.org/`,
        allowlist,
      ),
    ).toBe(false);
    expect(
      isAllowedExtensionRedirect(
        `https://${chromeId}.chromiumapp.org:443/`,
        allowlist,
      ),
    ).toBe(false);
    expect(
      isAllowedExtensionRedirect(
        `https://${chromeId}.chromiumapp.org`,
        allowlist,
      ),
    ).toBe(false);
    expect(
      isAllowedExtensionRedirect(`${chromeRedirect}?extra=1`, allowlist),
    ).toBe(false);
    expect(
      isAllowedExtensionRedirect(`${chromeRedirect}#hash`, allowlist),
    ).toBe(false);
    expect(
      isAllowedExtensionRedirect(
        `https://user:pass@${chromeId}.chromiumapp.org/`,
        allowlist,
      ),
    ).toBe(false);
  });

  test("derives strict extension CORS origins without reflecting arbitrary web origins", () => {
    const chromeOnly = [chromeRedirect];
    expect(
      isAllowedExtensionCorsOrigin(
        `chrome-extension://${chromeId}`,
        chromeOnly,
      ),
    ).toBe(true);
    expect(
      isAllowedExtensionCorsOrigin(
        "chrome-extension://pppppppppppppppppppppppppppppppp",
        chromeOnly,
      ),
    ).toBe(false);
    expect(
      isAllowedExtensionCorsOrigin(
        "moz-extension://11111111-2222-4333-8444-555555555555",
        chromeOnly,
      ),
    ).toBe(false);
    expect(
      isAllowedExtensionCorsOrigin(
        "moz-extension://11111111-2222-4333-8444-555555555555",
        [chromeRedirect, firefoxRedirect],
      ),
    ).toBe(true);
    expect(
      isAllowedExtensionCorsOrigin("https://evil.example", [
        chromeRedirect,
        firefoxRedirect,
      ]),
    ).toBe(false);
    expect(
      isAllowedExtensionCorsOrigin(`chrome-extension://${chromeId}`, []),
    ).toBe(false);
  });

  test("validates S256 PKCE inputs, bounded device labels, and EXTENSION_TOKEN_SCOPES", () => {
    expect(EXTENSION_TOKEN_SCOPES).toContain("projects:write");
    expect(EXTENSION_TOKEN_SCOPES).toContain("capture:read");
    expect(EXTENSION_TOKEN_SCOPES).toContain("capture:write");
    expect(EXTENSION_TOKEN_SCOPES).not.toContain("space:write");
    expect(CAPTURE_UPLOAD_PROVIDERS).toContain("web_clip");

    const validAuth = ExtensionAuthorizeInputSchema.safeParse({
      browser: "chrome",
      redirectUri: chromeRedirect,
      codeChallenge: "a".repeat(43),
      codeChallengeMethod: "S256",
      state: "s".repeat(24),
      deviceLabel: "Chrome on MacBook",
    });
    expect(validAuth.success).toBe(true);

    expect(
      ExtensionAuthorizeInputSchema.safeParse({
        browser: "chrome",
        redirectUri: chromeRedirect,
        codeChallenge: "a".repeat(43),
        codeChallengeMethod: "plain",
        state: "s".repeat(24),
      }).success,
    ).toBe(false);

    expect(
      ExtensionAuthorizeInputSchema.safeParse({
        browser: "chrome",
        redirectUri: chromeRedirect,
        codeChallenge: "a".repeat(43),
        codeChallengeMethod: "S256",
        state: "s".repeat(24),
        deviceLabel: "bad\nlabel",
      }).success,
    ).toBe(false);

    expect(
      ExtensionAuthorizeInputSchema.safeParse({
        browser: "chrome",
        redirectUri: chromeRedirect,
        codeChallenge: "a".repeat(43),
        codeChallengeMethod: "S256",
        state: "s".repeat(24),
        deviceLabel: "x".repeat(81),
      }).success,
    ).toBe(false);

    expect(
      ExtensionTokenExchangeInputSchema.safeParse({
        code: `alm_ext_${"a".repeat(48)}`,
        codeVerifier: "v".repeat(43),
        redirectUri: chromeRedirect,
      }).success,
    ).toBe(true);
  });

  test("enforces discriminated PageCaptureInputSchema modes, http(s) URLs, and 5 MB UTF-8 byte cap", () => {
    const mediaId = "11111111-2222-4333-8444-555555555555";
    const validAsSeen = PageCaptureInputSchema.safeParse({
      mode: "page_as_seen",
      url: "https://example.com/post",
      title: "Post",
      html: "<article><p>Hello</p></article>",
      uploadedMedia: [{ sourceUrl: "https://example.com/a.png", mediaId }],
      remoteMediaUrls: ["https://example.com/b.png"],
    });
    expect(validAsSeen.success).toBe(true);

    const validUrlOnly = PageCaptureInputSchema.safeParse({
      mode: "url_only",
      url: "https://example.com/post",
    });
    expect(validUrlOnly.success).toBe(true);

    expect(
      PageCaptureInputSchema.safeParse({
        mode: "page_as_seen",
        url: "https://example.com/post",
        html: "   \n\t  ",
      }).success,
    ).toBe(false);

    expect(
      PageCaptureInputSchema.safeParse({
        mode: "url_only",
        url: "https://example.com/post",
        html: "<p>unexpected</p>",
      }).success,
    ).toBe(false);

    for (const badUrl of [
      "javascript:alert(1)",
      "chrome://settings",
      "file:///etc/passwd",
    ]) {
      expect(
        PageCaptureInputSchema.safeParse({
          mode: "url_only",
          url: badUrl,
        }).success,
      ).toBe(false);
    }

    const sixMbThreeByteUtf8Html = "\u20ac".repeat(2_000_000);
    expect(sixMbThreeByteUtf8Html.length).toBeLessThan(
      MAX_WEB_CLIP_UPLOAD_BYTES,
    );
    expect(
      PageCaptureInputSchema.safeParse({
        mode: "page_as_seen",
        url: "https://example.com/post",
        html: sixMbThreeByteUtf8Html,
      }).success,
    ).toBe(false);
  });
});
