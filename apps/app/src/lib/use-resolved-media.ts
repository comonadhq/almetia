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

  const stableIds = useMemo(
    () => (mediaKey.length > 0 ? mediaKey.split(",") : []),
    [mediaKey],
  );

  useEffect(() => {
    if (stableIds.length === 0) {
      return;
    }
    let cancelled = false;
    const chunks: string[][] = [];
    for (let i = 0; i < stableIds.length; i += MAX_MEDIA_RESOLVE_IDS) {
      chunks.push(stableIds.slice(i, i + MAX_MEDIA_RESOLVE_IDS));
    }
    const client = createApiClient(
      ownerId !== undefined && ownerId !== null
        ? { expectedOwnerId: ownerId }
        : undefined,
    );
    void Promise.all(chunks.map((chunk) => resolveMediaUrls(client, chunk)))
      .then((results) => {
        if (cancelled) return;
        const next: Record<string, string> = {};
        for (const res of results) {
          for (const item of res.items) {
            next[item.mediaId.toLowerCase()] = item.url;
          }
        }
        setUrlById((prev) => ({ ...prev, ...next }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ownerId, stableIds]);

  return useCallback(
    (mediaId: string) => urlById[mediaId.toLowerCase()] ?? null,
    [urlById],
  );
}
