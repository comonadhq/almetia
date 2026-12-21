import {
  DEFAULT_EXTENSION_DEVICE_LABEL,
  type ExtensionBrowser,
  ExtensionCodeChallengeSchema,
  ExtensionCodeVerifierSchema,
  ExtensionStateSchema,
} from "@almetia/schemas";
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_PORTAL_BASE_URL,
  derivePortalBaseUrl,
  exchangeExtensionToken,
  ExtensionApiError,
  type ExtensionConfig,
  ExtensionConfigSchema,
  type FetchLike,
  normalizeBaseUrl,
  STORAGE_KEY_CONFIG,
  testApiConnection,
} from "./clipper";
import {
  detectExtensionBrowser,
  ensureOptionalOriginPermission,
  getExactExtensionRedirectUri,
  getWebExtApi,
  launchExtensionAuthFlow,
} from "./webext";

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
}

export type AuthCallbackOutcome =
  | { readonly kind: "code"; readonly code: string; readonly state: string }
  | { readonly kind: "denied"; readonly reason: string }
  | { readonly kind: "invalid"; readonly reason: string };

export type ExtensionAuthState =
  | { readonly kind: "disconnected" }
  | { readonly kind: "connected"; readonly config: ExtensionConfig }
  | { readonly kind: "expired"; readonly config: ExtensionConfig }
  | { readonly kind: "lapsed"; readonly config: ExtensionConfig };

export type ExtensionAuthOutcome =
  | { readonly kind: "connected"; readonly config: ExtensionConfig }
  | { readonly kind: "denied"; readonly message: string }
  | { readonly kind: "lapsed"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

/** Generates a 64-char PKCE code verifier and its 43-char base64url S256 challenge. */
export async function generatePkcePair(): Promise<PkcePair> {
  const codeVerifier = encodeBase64Url(randomBytes(48));
  ExtensionCodeVerifierSchema.parse(codeVerifier);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = encodeBase64Url(new Uint8Array(digest));
  ExtensionCodeChallengeSchema.parse(codeChallenge);
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

/** Generates a cryptographically random CSRF state parameter (32 chars). */
export function generateAuthState(): string {
  const state = encodeBase64Url(randomBytes(24));
  return ExtensionStateSchema.parse(state);
}

export function buildDeviceLabel(browser: ExtensionBrowser): string {
  const labelByBrowser: Record<ExtensionBrowser, string> = {
    chrome: "Almetia for Chrome",
    edge: "Almetia for Edge",
    firefox: "Almetia for Firefox",
  };
  return labelByBrowser[browser] ?? DEFAULT_EXTENSION_DEVICE_LABEL;
}

/** Builds the `/extension/connect` portal URL carrying PKCE S256 parameters. */
export function buildExtensionConnectUrl(input: {
  readonly portalBaseUrl: string;
  readonly browser: ExtensionBrowser;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string;
  readonly deviceLabel?: string | undefined;
}): string {
  const base = normalizeBaseUrl(input.portalBaseUrl);
  const target = new URL(`${base}/extension/connect`);
  target.searchParams.set("browser", input.browser);
  target.searchParams.set("redirect_uri", input.redirectUri);
  target.searchParams.set("code_challenge", input.codeChallenge);
  target.searchParams.set("code_challenge_method", "S256");
  target.searchParams.set("state", input.state);
  const label = input.deviceLabel?.trim() || buildDeviceLabel(input.browser);
  target.searchParams.set("device_label", label.slice(0, 80));
  return target.toString();
}

/** Validates the callback URL returned by `identity.launchWebAuthFlow`. */
export function parseExtensionAuthCallback(
  callbackUrl: string,
  expectedRedirectUri: string,
  expectedState: string,
): AuthCallbackOutcome {
  let callbackParsed: URL;
  let expectedParsed: URL;
  try {
    callbackParsed = new URL(callbackUrl);
    expectedParsed = new URL(expectedRedirectUri);
  } catch {
    return { kind: "invalid", reason: "Malformed redirect callback URL." };
  }

  if (
    callbackParsed.origin !== expectedParsed.origin ||
    callbackParsed.pathname !== expectedParsed.pathname
  ) {
    return {
      kind: "invalid",
      reason: "Redirect callback did not match the expected extension URI.",
    };
  }

  const returnedState = callbackParsed.searchParams.get("state");
  if (returnedState === null || returnedState !== expectedState) {
    return {
      kind: "invalid",
      reason: "Authorization state mismatch. Please try connecting again.",
    };
  }

  const errorCode = callbackParsed.searchParams.get("error");
  if (errorCode !== null && errorCode.length > 0) {
    return {
      kind: "denied",
      reason:
        errorCode === "access_denied"
          ? "Connection cancelled on the consent page."
          : `Authorization declined (${errorCode}).`,
    };
  }

  const code = callbackParsed.searchParams.get("code")?.trim() ?? "";
  if (code.length < 32 || code.length > 128) {
    return {
      kind: "invalid",
      reason: "Authorization response did not include a valid code.",
    };
  }

  return { kind: "code", code, state: returnedState };
}

/** Checks whether the stored extension token is marked expired or past `expiresAt`. */
export function isExtensionTokenExpired(
  config: ExtensionConfig,
  nowMs: number = Date.now(),
): boolean {
  if (config.authStatus === "expired") {
    return true;
  }
  if (config.expiresAt !== undefined && config.expiresAt !== null) {
    const parsed = Date.parse(config.expiresAt);
    if (!Number.isNaN(parsed) && parsed <= nowMs) {
      return true;
    }
  }
  return false;
}

/** Resolves the current extension auth state from a stored config. */
export function resolveExtensionAuthState(
  config: ExtensionConfig | null,
  nowMs: number = Date.now(),
): ExtensionAuthState {
  if (config === null) {
    return { kind: "disconnected" };
  }
  if (isExtensionTokenExpired(config, nowMs)) {
    return { kind: "expired", config };
  }
  if (config.authStatus === "lapsed") {
    return { kind: "lapsed", config };
  }
  return { kind: "connected", config };
}

export async function readExtensionConfig(
  storage: WebExtStorageArea = getWebExtApi().storage.local,
): Promise<ExtensionConfig | null> {
  const data = await storage.get(STORAGE_KEY_CONFIG);
  const parsed = ExtensionConfigSchema.safeParse(data[STORAGE_KEY_CONFIG]);
  return parsed.success ? parsed.data : null;
}

export async function saveExtensionConfig(
  config: ExtensionConfig,
  storage: WebExtStorageArea = getWebExtApi().storage.local,
): Promise<ExtensionConfig> {
  const valid = ExtensionConfigSchema.parse(config);
  await storage.set({ [STORAGE_KEY_CONFIG]: valid });
  return valid;
}

export async function updateExtensionAuthStatus(
  status: "valid" | "expired" | "lapsed",
  storage: WebExtStorageArea,
  expected?: ExtensionConfig,
): Promise<ExtensionConfig | null> {
  const existing = await readExtensionConfig(storage);
  if (
    existing === null ||
    (expected &&
      (expected.token !== existing.token ||
        normalizeBaseUrl(expected.apiBaseUrl) !==
          normalizeBaseUrl(existing.apiBaseUrl) ||
        (expected.spaceId ?? null) !== (existing.spaceId ?? null)))
  )
    return null;
  const updated: ExtensionConfig = { ...existing, authStatus: status };
  await storage.set({ [STORAGE_KEY_CONFIG]: updated });
  return updated;
}

export async function clearExtensionConfig(
  storage: WebExtStorageArea = getWebExtApi().storage.local,
): Promise<void> {
  await storage.remove(STORAGE_KEY_CONFIG);
}

export interface AuthenticateExtensionOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly portalBaseUrl?: string | undefined;
  readonly browser?: ExtensionBrowser | undefined;
  readonly deviceLabel?: string | undefined;
  readonly api?: WebExtApi | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}

/** Runs the interactive PKCE S256 handoff through `/extension/connect` and `POST /v1/extension/token`. */
export async function authenticateExtension(
  options: AuthenticateExtensionOptions = {},
): Promise<ExtensionAuthOutcome> {
  const webext = options.api ?? getWebExtApi();
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBaseUrl = normalizeBaseUrl(
    options.apiBaseUrl ?? DEFAULT_API_BASE_URL,
  );
  const portalBaseUrl = derivePortalBaseUrl({
    portalBaseUrl: options.portalBaseUrl ?? DEFAULT_PORTAL_BASE_URL,
    apiBaseUrl,
  });
  const browser = options.browser ?? detectExtensionBrowser();

  const originPermitted = await ensureOptionalOriginPermission(
    apiBaseUrl,
    webext,
  );
  if (!originPermitted) {
    return {
      kind: "error",
      message: "Host permission is required for the configured local API URL.",
    };
  }

  let redirectUri: string;
  try {
    redirectUri = getExactExtensionRedirectUri(webext);
  } catch (error) {
    return {
      kind: "error",
      message:
        error instanceof Error
          ? error.message
          : "Unable to read extension redirect URI.",
    };
  }

  const pkce = await generatePkcePair();
  const state = generateAuthState();
  const connectUrl = buildExtensionConnectUrl({
    portalBaseUrl,
    browser,
    redirectUri,
    codeChallenge: pkce.codeChallenge,
    state,
    deviceLabel: options.deviceLabel,
  });

  let callbackUrl: string;
  try {
    callbackUrl = await launchExtensionAuthFlow(connectUrl, {
      interactive: true,
      api: webext,
    });
  } catch (error) {
    return {
      kind: "denied",
      message:
        error instanceof Error
          ? error.message
          : "Sign-in window was closed before approval.",
    };
  }

  const callback = parseExtensionAuthCallback(callbackUrl, redirectUri, state);
  if (callback.kind === "denied") {
    return { kind: "denied", message: callback.reason };
  }
  if (callback.kind === "invalid") {
    return { kind: "error", message: callback.reason };
  }

  try {
    const exchanged = await exchangeExtensionToken(
      apiBaseUrl,
      {
        code: callback.code,
        codeVerifier: pkce.codeVerifier,
        redirectUri,
      },
      fetchImpl,
    );

    const draftConfig: ExtensionConfig = {
      apiBaseUrl,
      portalBaseUrl,
      token: exchanged.token,
      tokenId: exchanged.tokenId,
      expiresAt: exchanged.expiresAt,
      authMethod: "pkce",
      browser,
      scopes: [...exchanged.scopes],
      authStatus: "valid",
    };

    let spaceId: string | null = null;
    let spaceName: string | null = null;
    try {
      const space = await testApiConnection(draftConfig, fetchImpl);
      spaceId = space.id;
      spaceName = space.name;
    } catch {
      spaceId = null;
      spaceName = null;
    }

    const saved = await saveExtensionConfig(
      { ...draftConfig, spaceId, spaceName },
      webext.storage.local,
    );
    return { kind: "connected", config: saved };
  } catch (error) {
    if (error instanceof ExtensionApiError && error.isLapsedError) {
      return { kind: "lapsed", message: error.message };
    }
    return {
      kind: "error",
      message:
        error instanceof Error
          ? error.message
          : "Failed to exchange extension authorization code.",
    };
  }
}
