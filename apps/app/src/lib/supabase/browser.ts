"use client";

import { createBrowserClient } from "@supabase/ssr";
import { requireSupabasePublicEnv } from "./env";

let cachedClient: ReturnType<typeof createBrowserClient> | null = null;

export function createBrowserSupabaseClient() {
  if (cachedClient !== null) {
    return cachedClient;
  }
  const { url, publishableKey } = requireSupabasePublicEnv();
  cachedClient = createBrowserClient(url, publishableKey);
  return cachedClient;
}
