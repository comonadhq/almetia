export const APPLE_AUTH_CANCELLED_CODE = "ERR_REQUEST_CANCELED" as const;
export const APPLE_NONCE_BYTE_LENGTH = 32 as const;

export interface AppleCredentialResult {
  readonly identityToken: string | null;
}

export interface AppleIdTokenExchangeInput {
  readonly provider: "apple";
  readonly token: string;
  readonly nonce: string;
}

export interface AppleIdTokenExchangeOutput<TSession> {
  readonly session: TSession | null;
  readonly errorMessage: string | null;
}

export interface AppleAuthDeps<TSession> {
  readonly isAvailable: () => Promise<boolean>;
  readonly getRandomBytes: (byteLength: number) => Promise<Uint8Array>;
  readonly sha256Hex: (rawNonce: string) => Promise<string>;
  readonly requestCredential: (options: {
    readonly nonce: string;
  }) => Promise<AppleCredentialResult>;
  readonly signInWithIdToken: (
    input: AppleIdTokenExchangeInput,
  ) => Promise<AppleIdTokenExchangeOutput<TSession>>;
}

export function generateRawNonceHex(bytes: Uint8Array): string {
  if (bytes.byteLength < APPLE_NONCE_BYTE_LENGTH) {
    throw new Error(
      `Apple sign-in nonce requires at least ${String(APPLE_NONCE_BYTE_LENGTH)} random bytes`,
    );
  }
  let hex = "";
  for (let i = 0; i < APPLE_NONCE_BYTE_LENGTH; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) {
      throw new Error("Apple sign-in nonce bytes were truncated");
    }
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export function isAppleAuthCancelledError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  return Reflect.get(error, "code") === APPLE_AUTH_CANCELLED_CODE;
}

export function formatSignedInAccountLabel(
  email: string | null | undefined,
  provider?: string | null,
): string {
  const trimmed = email?.trim();
  if (trimmed !== undefined && trimmed.length > 0) {
    return trimmed;
  }
  return provider === "apple" ? "Signed in with Apple" : "Signed in";
}

export async function signInWithAppleToken<TSession>(
  deps: AppleAuthDeps<TSession>,
): Promise<TSession | null> {
  const available = await deps.isAvailable();
  if (!available) {
    throw new Error("Sign in with Apple is not available on this device");
  }

  const randomBytes = await deps.getRandomBytes(APPLE_NONCE_BYTE_LENGTH);
  const rawNonce = generateRawNonceHex(randomBytes);
  const hashedNonce = await deps.sha256Hex(rawNonce);

  let credential: AppleCredentialResult;
  try {
    credential = await deps.requestCredential({ nonce: hashedNonce });
  } catch (error) {
    if (isAppleAuthCancelledError(error)) {
      return null;
    }
    throw error;
  }

  const token = credential.identityToken?.trim() ?? "";
  if (token.length === 0) {
    throw new Error("Apple did not return an identity token");
  }

  const exchange = await deps.signInWithIdToken({
    provider: "apple",
    token,
    nonce: rawNonce,
  });
  if (exchange.errorMessage !== null) {
    throw new Error(exchange.errorMessage);
  }
  return exchange.session;
}
