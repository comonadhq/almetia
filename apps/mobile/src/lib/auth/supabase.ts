import {
  createClient,
  type Session,
  type SupabaseClient,
} from "@supabase/supabase-js";
import * as AppleAuthentication from "expo-apple-authentication";
import * as Crypto from "expo-crypto";
import * as Linking from "expo-linking";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { resetDailyRecallWidget } from "../../../widgets/daily-recall";
import { unregisterAlmetiaBackgroundSync } from "../background-sync";
import {
  clearExpoShareKeyStore,
  deleteMobileSpaceDatabase,
  getMobileSpaceStore,
  getOpenMobileSpaceStore,
} from "../local-db";
import { createExpoMediaPurgeOptions } from "../mobile-media-fs";
import {
  countPendingOutboxAndAppGroup,
  wipeAppGroupQueue,
} from "../share-queue";
import { signInWithAppleToken } from "./apple-auth";
import {
  createChunkedSecureStorage,
  deriveSupabaseAuthKeys,
  type MobileAuthStorage,
  normalizeMobileEmail,
  parseMobileAuthCallback,
  sanitizeMobileOtpCode,
  SECURE_STORE_CHUNK_SIZE,
} from "./secure-storage";
import {
  createMobileSignOutCoordinator,
  type MobileSpaceSwitchResult,
  performMobileLocalWipe,
  performMobileSpaceSwitch,
  revokeSupabaseSessionWithLocalFallback,
  type SignOutMobileResult,
} from "./sign-out";

export type { MobileSpaceSwitchResult, SignOutMobileResult } from "./sign-out";

WebBrowser.maybeCompleteAuthSession();

export const DEFAULT_MOBILE_API_URL =
  process.env.EXPO_PUBLIC_API_URL ?? "https://api.almetia.com";

export interface MobileSupabaseEnv {
  readonly url: string;
  readonly publishableKey: string;
}

export function readMobileSupabaseEnv(): MobileSupabaseEnv | null {
  const url = process.env.EXPO_PUBLIC_SUPABASE_URL?.trim() ?? "";
  const publishableKey =
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ?? "";
  if (url.length === 0 || publishableKey.length === 0) {
    return null;
  }
  return { url, publishableKey };
}

export function getMobileRedirectUrl(): string {
  return Linking.createURL("auth/callback", { scheme: "almetia" });
}

let cachedClient: SupabaseClient | null = null;
let cachedStorage: MobileAuthStorage | null = null;
const signOutCoordinator = createMobileSignOutCoordinator();

export function isMobileSignOutInFlight(): boolean {
  return signOutCoordinator.isSignOutInFlight();
}

function getMobileAuthStorage(): MobileAuthStorage {
  if (cachedStorage === null) {
    const env = readMobileSupabaseEnv();
    const knownKeys = env !== null ? deriveSupabaseAuthKeys(env.url) : [];
    cachedStorage = createChunkedSecureStorage(
      {
        getItemAsync: (key) => SecureStore.getItemAsync(key),
        setItemAsync: (key, value) => SecureStore.setItemAsync(key, value),
        deleteItemAsync: (key) => SecureStore.deleteItemAsync(key),
      },
      SECURE_STORE_CHUNK_SIZE,
      knownKeys,
    );
  }
  return cachedStorage;
}

export function getMobileSupabaseClient(): SupabaseClient | null {
  const env = readMobileSupabaseEnv();
  if (env === null) {
    return null;
  }
  if (cachedClient === null) {
    const storage = getMobileAuthStorage();
    cachedClient = createClient(env.url, env.publishableKey, {
      auth: {
        storage,
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: false,
        flowType: "pkce",
      },
    });
  }
  return cachedClient;
}

export async function getMobileSession(): Promise<Session | null> {
  const client = getMobileSupabaseClient();
  if (client === null) {
    return null;
  }
  const { data } = await client.auth.getSession();
  return data.session;
}

export async function getMobileAccessToken(): Promise<string> {
  const session = await getMobileSession();
  return session?.access_token ?? "";
}

export async function sendMobileEmailOtp(rawEmail: string): Promise<void> {
  const client = getMobileSupabaseClient();
  if (client === null) {
    throw new Error("Mobile Supabase environment is not configured");
  }
  const email = normalizeMobileEmail(rawEmail);
  const { error } = await client.auth.signInWithOtp({
    email,
    options: {
      shouldCreateUser: true,
      emailRedirectTo: getMobileRedirectUrl(),
    },
  });
  if (error) {
    throw new Error(error.message);
  }
}

export async function verifyMobileEmailOtp(
  rawEmail: string,
  rawCode: string,
): Promise<Session | null> {
  const client = getMobileSupabaseClient();
  if (client === null) {
    throw new Error("Mobile Supabase environment is not configured");
  }
  const email = normalizeMobileEmail(rawEmail);
  const token = sanitizeMobileOtpCode(rawCode);
  if (token.length !== 6) {
    throw new Error("Enter the 6-digit code from your email");
  }
  const primary = await client.auth.verifyOtp({
    email,
    token,
    type: "email",
  });
  if (!primary.error) {
    return primary.data.session;
  }
  const signupFallback = await client.auth.verifyOtp({
    email,
    token,
    type: "signup",
  });
  if (signupFallback.error) {
    throw new Error(primary.error.message);
  }
  return signupFallback.data.session;
}

export async function exchangeMobileAuthCallbackUrl(
  rawUrl: string,
): Promise<Session | null> {
  const client = getMobileSupabaseClient();
  if (client === null) {
    throw new Error("Mobile Supabase environment is not configured");
  }
  const parsed = parseMobileAuthCallback(rawUrl);
  if (parsed.kind === "none") {
    return null;
  }
  if (parsed.kind === "error") {
    throw new Error(parsed.message);
  }
  if (parsed.kind === "code") {
    const { data, error } = await client.auth.exchangeCodeForSession(
      parsed.code,
    );
    if (error) {
      throw new Error(error.message);
    }
    return data.session;
  }
  const { data, error } = await client.auth.verifyOtp({
    token_hash: parsed.tokenHash,
    type: parsed.type,
  });
  if (error) {
    throw new Error(error.message);
  }
  return data.session;
}

export async function signInWithMobileGoogle(): Promise<Session | null> {
  const client = getMobileSupabaseClient();
  if (client === null) {
    throw new Error("Mobile Supabase environment is not configured");
  }
  const redirectTo = getMobileRedirectUrl();
  const { data, error } = await client.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo,
      skipBrowserRedirect: true,
    },
  });
  if (error || !data.url) {
    throw new Error(error?.message ?? "Could not start Google sign-in");
  }
  const result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
  if (result.type !== "success") {
    return null;
  }
  return exchangeMobileAuthCallbackUrl(result.url);
}

export async function signInWithMobileApple(): Promise<Session | null> {
  const client = getMobileSupabaseClient();
  if (client === null) {
    throw new Error("Mobile Supabase environment is not configured");
  }
  return signInWithAppleToken<Session>({
    isAvailable: () => AppleAuthentication.isAvailableAsync(),
    getRandomBytes: (byteLength) => Crypto.getRandomBytesAsync(byteLength),
    sha256Hex: (rawNonce) =>
      Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, rawNonce),
    requestCredential: ({ nonce }) =>
      AppleAuthentication.signInAsync({
        requestedScopes: [AppleAuthentication.AppleAuthenticationScope.EMAIL],
        nonce,
      }),
    signInWithIdToken: async ({ provider, token, nonce }) => {
      const { data, error } = await client.auth.signInWithIdToken({
        provider,
        token,
        nonce,
      });
      return {
        session: data.session,
        errorMessage: error?.message ?? null,
      };
    },
  });
}

export interface SignOutMobileOptions {
  readonly confirmDiscardPending?: (
    pendingCount: number,
  ) => Promise<boolean> | boolean;
  readonly force?: boolean;
}

export interface SwitchMobileSpaceOptions extends SignOutMobileOptions {
  readonly clearSessionKeys?: boolean;
  readonly signal?: AbortSignal;
}

export async function wipeMobileLocalData(): Promise<void> {
  await performMobileLocalWipe({
    getStore: getOpenMobileSpaceStore,
    storage: getMobileAuthStorage(),
    deleteLocalDatabaseFile: deleteMobileSpaceDatabase,
    ...createExpoMediaPurgeOptions(),
    unregisterBackgroundSync: unregisterAlmetiaBackgroundSync,
    resetWidget: resetDailyRecallWidget,
    clearShareKeys: clearExpoShareKeyStore,
    wipeAppGroup: wipeAppGroupQueue,
  });
}

export async function signOutMobile(
  options?: SignOutMobileOptions,
): Promise<SignOutMobileResult> {
  const client = getMobileSupabaseClient();
  return signOutCoordinator.signOut({
    getPendingCount: () => countPendingOutboxAndAppGroup(getMobileSpaceStore()),
    getPendingAppGroupCount: () => 0,
    getStore: getOpenMobileSpaceStore,
    storage: getMobileAuthStorage(),
    deleteLocalDatabaseFile: deleteMobileSpaceDatabase,
    ...createExpoMediaPurgeOptions(),
    unregisterBackgroundSync: unregisterAlmetiaBackgroundSync,
    resetWidget: resetDailyRecallWidget,
    clearShareKeys: clearExpoShareKeyStore,
    wipeAppGroup: wipeAppGroupQueue,
    ...(options?.confirmDiscardPending !== undefined
      ? { confirmDiscardPending: options.confirmDiscardPending }
      : {}),
    ...(options?.force !== undefined ? { force: options.force } : {}),
    signOutRemote: async () => {
      if (client !== null) {
        await revokeSupabaseSessionWithLocalFallback(client.auth);
      }
    },
  });
}

export async function switchMobileSpace(
  nextSpaceId: string,
  options?: SwitchMobileSpaceOptions,
): Promise<MobileSpaceSwitchResult> {
  return performMobileSpaceSwitch({
    store: getMobileSpaceStore(),
    storage: getMobileAuthStorage(),
    nextSpaceId,
    deleteLocalDatabaseFile: deleteMobileSpaceDatabase,
    ...createExpoMediaPurgeOptions(),
    reopenStore: getMobileSpaceStore,
    resetWidget: resetDailyRecallWidget,
    clearShareKeys: clearExpoShareKeyStore,
    wipeAppGroup: wipeAppGroupQueue,
    ...(options?.clearSessionKeys !== undefined
      ? { clearSessionKeys: options.clearSessionKeys }
      : {}),
    ...(options?.confirmDiscardPending !== undefined
      ? { confirmDiscardPending: options.confirmDiscardPending }
      : {}),
    ...(options?.force !== undefined ? { force: options.force } : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });
}
