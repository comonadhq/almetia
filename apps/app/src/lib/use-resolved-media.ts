"use client";

import { MAX_MEDIA_RESOLVE_IDS } from "@almetia/schemas";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createApiClient, resolveMediaUrls } from "@/lib/api";

const ALMETIA_MEDIA_SCAN_RE =
  /almetia-media:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

export function extractAlmetiaMediaIds(
  sources: readonly (string | null | undefined)[],
): readonly string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const source of sources) {
    if (
      source === null ||
      source === undefined ||
      !source.includes("almetia-media:")
    ) {
      continue;
    }
    ALMETIA_MEDIA_SCAN_RE.lastIndex = 0;
    for (const match of source.matchAll(ALMETIA_MEDIA_SCAN_RE)) {
      const id = match[1]?.toLowerCase();
      if (id !== undefined && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

export function useResolvedMarkdownMedia(
  sources: readonly (string | null | undefined)[],
  options?: { readonly ownerId?: string | null | undefined },
): (mediaId: string) => string | null {
  const mediaIds = extractAlmetiaMediaIds(sources);
  const mediaKey = mediaIds.join(",");
  const ownerId = options?.ownerId;
  const [urlById, setUrlById] = useState<Readonly<Record<string, string>>>({});
  const [refreshTick, setRefreshTick] = useState(0);
  const [nextRefreshAtMs, setNextRefreshAtMs] = useState<number | null>(null);

  const stableIds = useMemo(
    () => (mediaKey.length > 0 ? mediaKey.split(",") : []),
    [mediaKey],
  );

  useEffect(() => {
    if (stableIds.length === 0) {
      setNextRefreshAtMs(null);
      return;
    }
    let cancelled = false;
    const chunks: string[][] = [];
    for (let i = 0; i < stableIds.length; i += MAX_MEDIA_RESOLVE_IDS) {
      chunks.push(stableIds.slice(i, i + MAX_MEDIA_RESOLVE_IDS));
    }
    const fetchedAtMs = Date.now();
    const client = createApiClient(
      ownerId !== undefined && ownerId !== null
        ? { expectedOwnerId: ownerId }
        : undefined,
    );
    void Promise.all(chunks.map((chunk) => resolveMediaUrls(client, chunk)))
      .then((results) => {
        if (cancelled) return;
        const next: Record<string, string> = {};
        let earliestExpiresAtMs: number | null = null;
        for (const res of results) {
          for (const item of res.items) {
            next[item.mediaId.toLowerCase()] = item.url;
            const parsedExpiry = Date.parse(item.expiresAt);
            if (
              Number.isFinite(parsedExpiry) &&
              (earliestExpiresAtMs === null ||
                parsedExpiry < earliestExpiresAtMs)
            ) {
              earliestExpiresAtMs = parsedExpiry;
            }
          }
        }
        setUrlById((prev) => ({ ...prev, ...next }));
        if (earliestExpiresAtMs !== null && earliestExpiresAtMs > fetchedAtMs) {
          const ttlMs = earliestExpiresAtMs - fetchedAtMs;
          const leadMs = Math.min(30_000, Math.floor(ttlMs / 4));
          const refreshWaitMs = Math.max(50, ttlMs - leadMs);
          setNextRefreshAtMs(fetchedAtMs + refreshWaitMs);
        } else {
          setNextRefreshAtMs(null);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ownerId, refreshTick, stableIds]);

  useEffect(() => {
    if (nextRefreshAtMs === null) return;
    const delayMs = Math.max(50, nextRefreshAtMs - Date.now());
    const timer = window.setTimeout(() => {
      setRefreshTick((tick) => tick + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [nextRefreshAtMs]);

  useEffect(() => {
    if (nextRefreshAtMs === null) return;
    const handleVisibilityChange = () => {
      if (
        document.visibilityState === "visible" &&
        Date.now() >= nextRefreshAtMs
      ) {
        setRefreshTick((tick) => tick + 1);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [nextRefreshAtMs]);

  return useCallback(
    (mediaId: string) => urlById[mediaId.toLowerCase()] ?? null,
    [urlById],
  );
}
