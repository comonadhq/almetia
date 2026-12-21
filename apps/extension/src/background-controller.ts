import { type CaptureReceipt, resolveCapture } from "./lib/capture-receipt";
import { GEIST_TOKENS } from "@almetia/ui/tokens";
import { z } from "zod";
import {
  authenticateExtension,
  isExtensionTokenExpired,
  readExtensionConfig,
  resolveExtensionAuthState,
  updateExtensionAuthStatus,
} from "./lib/auth";
import {
  attachDocumentTranscript,
  buildPortalDocumentUrl,
  captureActivePage,
  clipPageAndOptionalHighlight,
  type SaveUrlResponse,
  createDocumentHighlight,
  createStandaloneHighlight,
  derivePortalBaseUrl,
  ExtensionApiError,
  type ExtensionConfig,
  ExtensionPreferencesSchema,
  type FetchLike,
  findDocumentByUrl,
  checkCapture,
  getDocumentDetail,
  isRetryableCaptureError,
  listProjects,
  normalizeBaseUrl,
  projectCache,
  STORAGE_KEY_PREFERENCES,
  STORAGE_KEY_PROJECTS_CACHE,
  validateClippableUrl,
} from "./lib/clipper";
import {
  type CapturedDomSnapshot,
  type FetchedPageImage,
  uploadCapturedImages,
} from "./lib/dom-capture";
import {
  type ExtensionRuntimeMessage,
  ExtensionRuntimeMessageSchema,
  type PageHighlightRenderItem,
} from "./lib/messages";
import {
  discardOfflineQueueEntry,
  enqueueDocumentHighlight,
  enqueuePageCapture,
  enqueueStandaloneHighlight,
  flushOfflineQueue,
  generateQueueIdempotencyKey,
  OFFLINE_QUEUE_ALARM_NAME,
  needsSpaceCheck,
  reconcileQueueOwnership,
  isQueueEntryOwnedByConfig,
  type QueuePayloadStore,
  readOfflineQueue,
  resumeAuthPausedQueueEntries,
  resumeLapsedPausedQueueEntries,
  retryOfflineQueueEntry,
  verifyConnectionSpace,
} from "./lib/offline-queue";
import {
  readQueueReceipts,
  recordQueueReceipt,
  type QueueReceipt,
} from "./lib/queue-receipts";
import type { SaveReply } from "./lib/save-result";
import { openExtensionSidePanel } from "./lib/webext";

const MENU_SAVE_PAGE = "almetia-save-page";
const MENU_SAVE_HIGHLIGHT = "almetia-save-highlight";
const MENU_SAVE_STANDALONE = "almetia-save-standalone";
const MENU_OPEN_SIDEPANEL = "almetia-open-sidepanel";
const BADGE_CLEAR_ALARM_PREFIX = "almetia-badge-clear:";

export interface TabDomAndMediaPayload {
  readonly snapshot: CapturedDomSnapshot;
  readonly fetchedImages: readonly FetchedPageImage[];
}

export interface BackgroundDeps {
  readonly api: WebExtApi;
  readonly payloadStore: QueuePayloadStore;
  readonly fetchImpl?: FetchLike;
  readonly nowMs?: () => number;
  readonly captureTabDomAndMedia?: (
    tabId: number,
    pageUrl: string,
  ) => Promise<TabDomAndMediaPayload | null>;
}

function decodeBase64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const RawTabDomPayloadSchema = z.object({
  snapshot: z.object({
    mode: z.enum(["page_as_seen", "url_only"]),
    html: z.string().nullable(),
    htmlByteSize: z.number().int().nonnegative(),
    candidateImageUrls: z.array(z.string()),
    truncatedToUrlOnly: z.boolean(),
  }),
  encodedImages: z.array(
    z.object({
      sourceUrl: z.string(),
      base64: z.string(),
    }),
  ),
});

const DEFAULT_IMAGE_FETCH_TIMEOUT_MS = 4_000;
const DEFAULT_IMAGE_CAPTURE_BUDGET_MS = 8_000;

export async function captureTabDomAndMediaViaScripting(
  api: WebExtApi,
  tabId: number,
  pageUrl: string,
  options?: {
    readonly imageFetchTimeoutMs?: number;
    readonly imageCaptureBudgetMs?: number;
  },
): Promise<TabDomAndMediaPayload | null> {
  const imageFetchTimeoutMs = Math.max(
    1,
    options?.imageFetchTimeoutMs ?? DEFAULT_IMAGE_FETCH_TIMEOUT_MS,
  );
  const imageCaptureBudgetMs = Math.max(
    1,
    options?.imageCaptureBudgetMs ?? DEFAULT_IMAGE_CAPTURE_BUDGET_MS,
  );
  try {
    const results = await api.scripting.executeScript({
      target: { tabId },
      args: [pageUrl, imageFetchTimeoutMs, imageCaptureBudgetMs] as const,
      func: async (
        urlArg: string,
        perImageTimeoutMs: number,
        totalBudgetMs: number,
      ) => {
        const normalizeDocumentUrl = (raw: string): string | null => {
          try {
            const parsed = new URL(raw);
            parsed.hash = "";
            return parsed.href;
          } catch {
            return null;
          }
        };
        const liveHref =
          typeof document.location?.href === "string"
            ? document.location.href
            : "";
        const normalizedLive = normalizeDocumentUrl(liveHref);
        const normalizedTarget = normalizeDocumentUrl(urlArg);
        if (
          normalizedLive === null ||
          normalizedTarget === null ||
          normalizedLive !== normalizedTarget
        ) {
          return null;
        }

        const MAX_HTML_BYTES = 5 * 1024 * 1024;
        const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
        const MAX_TOTAL_IPC_IMAGE_BYTES = 24 * 1024 * 1024;
        const MAX_MEDIA_URL_LENGTH = 2048;
        const MAX_IMAGES = 200;

        const baseEl = document.querySelector("base[href]");
        let baseHref = urlArg;
        if (baseEl !== null) {
          const rawHref = baseEl.getAttribute("href")?.trim() ?? "";
          if (rawHref.length > 0) {
            try {
              const resolvedBase = new URL(rawHref, urlArg);
              if (
                resolvedBase.protocol === "http:" ||
                resolvedBase.protocol === "https:"
              ) {
                baseHref = resolvedBase.href;
              }
            } catch {
              baseHref = urlArg;
            }
          }
        }

        const liveImages = Array.from(document.querySelectorAll("img"));
        const candidateSet = new Set<string>();
        const resolvedByIdx: (string | null)[] = [];

        for (const img of liveImages) {
          const raw =
            (img.currentSrc && img.currentSrc.trim().length > 0
              ? img.currentSrc
              : (img.getAttribute("src") ??
                img.getAttribute("data-src") ??
                img.getAttribute("data-original") ??
                img.getAttribute("data-lazy-src"))) ?? "";
          const trimmed = raw.trim();
          const lower = trimmed.toLowerCase();
          if (
            trimmed.length === 0 ||
            lower.startsWith("data:") ||
            lower.startsWith("blob:")
          ) {
            resolvedByIdx.push(null);
            continue;
          }
          try {
            const parsed = new URL(trimmed, baseHref);
            if (
              (parsed.protocol === "http:" || parsed.protocol === "https:") &&
              parsed.href.length <= MAX_MEDIA_URL_LENGTH
            ) {
              resolvedByIdx.push(parsed.href);
              if (candidateSet.size < MAX_IMAGES) candidateSet.add(parsed.href);
            } else {
              resolvedByIdx.push(null);
            }
          } catch {
            resolvedByIdx.push(null);
          }
        }

        const root = document.documentElement;
        if (root === null) return null;
        const clone = root.cloneNode(true);
        if (!(clone instanceof Element)) {
          return null;
        }
        const cloneEl = clone;
        const clonedImages = Array.from(cloneEl.querySelectorAll("img"));
        for (let i = 0; i < clonedImages.length; i += 1) {
          const resolved = resolvedByIdx[i];
          const el = clonedImages[i];
          if (el !== undefined && resolved !== null && resolved !== undefined) {
            el.setAttribute("src", resolved);
          }
        }
        for (const el of Array.from(
          cloneEl.querySelectorAll(
            "script, template, iframe, object, embed, [data-almetia-highlight-host]",
          ),
        )) {
          el.remove();
        }
        for (const mark of Array.from(
          cloneEl.querySelectorAll("mark[data-almetia-highlight-id]"),
        )) {
          const parent = mark.parentNode;
          if (parent !== null) {
            while (mark.firstChild !== null) {
              parent.insertBefore(mark.firstChild, mark);
            }
            parent.removeChild(mark);
          }
        }
        const commentStack: Node[] = [cloneEl];
        while (commentStack.length > 0) {
          const current = commentStack.pop();
          if (current === undefined) continue;
          for (const child of Array.from(current.childNodes)) {
            if (child.nodeType === 8) {
              current.removeChild(child);
            } else if (child.childNodes.length > 0) {
              commentStack.push(child);
            }
          }
        }
        const encoder = new TextEncoder();
        let html = `<!doctype html>${cloneEl.outerHTML}`;
        let htmlByteSize = encoder.encode(html).byteLength;
        if (htmlByteSize > MAX_HTML_BYTES) {
          for (const el of Array.from(
            cloneEl.querySelectorAll("style, link[rel='stylesheet']"),
          )) {
            el.remove();
          }
          for (const el of Array.from(cloneEl.querySelectorAll("[style]"))) {
            el.removeAttribute("style");
          }
          html = `<!doctype html>${cloneEl.outerHTML}`;
          htmlByteSize = encoder.encode(html).byteLength;
        }

        const truncatedToUrlOnly = htmlByteSize > MAX_HTML_BYTES;
        const candidateImageUrls = truncatedToUrlOnly
          ? []
          : Array.from(candidateSet);

        const encodedImages: {
          readonly sourceUrl: string;
          readonly base64: string;
        }[] = [];

        if (!truncatedToUrlOnly && candidateImageUrls.length > 0) {
          let cursor = 0;
          let totalEncodedBytes = 0;
          const captureDeadline = Date.now() + totalBudgetMs;
          const worker = async (): Promise<void> => {
            while (cursor < candidateImageUrls.length) {
              if (totalEncodedBytes >= MAX_TOTAL_IPC_IMAGE_BYTES) return;
              const remainingMs = captureDeadline - Date.now();
              if (remainingMs <= 0) return;
              const nextIdx = cursor;
              cursor += 1;
              const imgUrl = candidateImageUrls[nextIdx];
              if (imgUrl === undefined) continue;
              const controller = new AbortController();
              const requestTimeoutMs = Math.max(
                1,
                Math.min(perImageTimeoutMs, remainingMs),
              );
              let abortListener: (() => void) | null = null;
              const abortPromise = new Promise<never>((_resolve, reject) => {
                abortListener = () => {
                  reject(new Error("Image capture timed out"));
                };
                controller.signal.addEventListener("abort", abortListener, {
                  once: true,
                });
              });
              abortPromise.catch(() => {});
              const timerId = setTimeout(() => {
                controller.abort();
              }, requestTimeoutMs);
              try {
                const fetchPromise = fetch(imgUrl, {
                  credentials: "include",
                  signal: controller.signal,
                });
                fetchPromise.catch(() => {});
                const resp = await Promise.race([fetchPromise, abortPromise]);
                if (!resp.ok) continue;
                const bodyPromise = resp.arrayBuffer();
                bodyPromise.catch(() => {});
                const buf = await Promise.race([bodyPromise, abortPromise]);
                if (
                  buf.byteLength === 0 ||
                  buf.byteLength > MAX_IMAGE_BYTES ||
                  totalEncodedBytes + buf.byteLength > MAX_TOTAL_IPC_IMAGE_BYTES
                ) {
                  continue;
                }
                totalEncodedBytes += buf.byteLength;
                const bytes = new Uint8Array(buf);
                let binary = "";
                const chunkSize = 0x8000;
                for (let off = 0; off < bytes.length; off += chunkSize) {
                  binary += String.fromCharCode(
                    ...bytes.subarray(off, off + chunkSize),
                  );
                }
                encodedImages.push({
                  sourceUrl: imgUrl,
                  base64: btoa(binary),
                });
              } catch {
                // Cross-origin CORS-blocked or timed-out images fall back to remoteMediaUrls.
              } finally {
                clearTimeout(timerId);
                if (abortListener !== null) {
                  controller.signal.removeEventListener("abort", abortListener);
                }
              }
            }
          };
          await Promise.all(
            Array.from({ length: Math.min(3, candidateImageUrls.length) }, () =>
              worker(),
            ),
          );
        }

        return {
          snapshot: {
            mode: truncatedToUrlOnly
              ? ("url_only" as const)
              : ("page_as_seen" as const),
            html: truncatedToUrlOnly ? null : html,
            htmlByteSize,
            candidateImageUrls,
            truncatedToUrlOnly,
          },
          encodedImages,
        };
      },
    });
    const parsed = RawTabDomPayloadSchema.safeParse(results[0]?.result);
    if (!parsed.success) return null;
    const raw = parsed.data;
    const fetchedImages: FetchedPageImage[] = raw.encodedImages.map(
      (entry) => ({
        sourceUrl: entry.sourceUrl,
        bytes: decodeBase64ToBytes(entry.base64),
      }),
    );
    return {
      snapshot: raw.snapshot,
      fetchedImages,
    };
  } catch {
    return null;
  }
}

async function captureSelectionFromTab(
  api: WebExtApi,
  tabId: number,
): Promise<string> {
  try {
    const results = await api.scripting.executeScript({
      target: { tabId },
      func: () => window.getSelection()?.toString() ?? "",
    });
    const first = results[0]?.result;
    return typeof first === "string" ? first.trim() : "";
  } catch {
    return "";
  }
}

/** Creates the testable MV3 background controller managing auth, captures, highlights, and alarm-driven offline retries. */
export function createBackgroundController(deps: BackgroundDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? Date.now;
  const captureTabDomAndMedia =
    deps.captureTabDomAndMedia ??
    ((tabId: number, pageUrl: string) =>
      captureTabDomAndMediaViaScripting(deps.api, tabId, pageUrl));

  async function resolveDefaultCaptureMode(): Promise<
    "page_as_seen" | "url_only"
  > {
    const raw = await deps.api.storage.local.get(STORAGE_KEY_PREFERENCES);
    const parsed = ExtensionPreferencesSchema.safeParse(
      raw[STORAGE_KEY_PREFERENCES],
    );
    return parsed.success && !parsed.data.pageAsSeenDefault
      ? "url_only"
      : "page_as_seen";
  }

  async function recoverLapsedAuthIfNeeded(
    config: ExtensionConfig,
  ): Promise<void> {
    if (config.authStatus !== "lapsed") return;
    if (
      !(await updateExtensionAuthStatus(
        "valid",
        deps.api.storage.local,
        config,
      ))
    )
      return;
    const resumed = await resumeLapsedPausedQueueEntries(
      deps.api.storage.local,
      nowMs,
      config,
    );
    if (resumed > 0) {
      await scheduleQueueAlarmIfNeeded();
    }
  }

  async function flashBadge(
    tabId: number | undefined,
    text: string,
    color: string,
    persistent = false,
  ): Promise<string | undefined> {
    try {
      const details = tabId === undefined ? { text } : { text, tabId };
      const colorDetails = tabId === undefined ? { color } : { color, tabId };
      await deps.api.action.setBadgeBackgroundColor(colorDetails);
      await deps.api.action.setBadgeText(details);
      if (!persistent && deps.api.alarms !== undefined) {
        await deps.api.alarms.create(
          `${BADGE_CLEAR_ALARM_PREFIX}${tabId ?? "global"}`,
          { delayInMinutes: 0.08 },
        );
      }
    } catch {
      return "The browser could not update the toolbar.";
    }
  }

  async function complete(
    config: ExtensionConfig,
    tabId: number | undefined,
    receipt: QueueReceipt,
  ) {
    let notice = "The browser could not update recent saves.";
    try {
      const live = await recordQueueReceipt(
        deps.api.storage.local,
        config,
        receipt,
      );
      if (
        !live ||
        live.token !== config.token ||
        live.spaceId !== config.spaceId ||
        live.apiBaseUrl !== config.apiBaseUrl
      )
        return;
      notice = "The browser could not update the toolbar.";
      await recoverLapsedAuthIfNeeded(config);
      return await flashBadge(tabId, "OK", GEIST_TOKENS.badgeColors.ok);
    } catch {
      return notice;
    }
  }

  async function scheduleQueueAlarmIfNeeded(): Promise<void> {
    if (deps.api.alarms === undefined) return;
    const [entries, config] = await Promise.all([
      readOfflineQueue(deps.api.storage.local),
      readExtensionConfig(deps.api.storage.local),
    ]);
    const hasActive = entries.some(
      (entry) =>
        config !== null &&
        isQueueEntryOwnedByConfig(entry, config) &&
        (entry.status === "pending" || entry.status === "polling"),
    );
    const awaitingSpaceVerification =
      config !== null && needsSpaceCheck(config, entries);
    if (hasActive || awaitingSpaceVerification) {
      await deps.api.alarms.create(OFFLINE_QUEUE_ALARM_NAME, {
        delayInMinutes: 0.5,
        periodInMinutes: 1,
      });
    } else {
      await deps.api.alarms.clear(OFFLINE_QUEUE_ALARM_NAME);
    }
  }

  async function refreshProjectsCache(config: ExtensionConfig): Promise<void> {
    try {
      const projects = await listProjects(config, fetchImpl);
      await deps.api.storage.local.set({
        [STORAGE_KEY_PROJECTS_CACHE]: projectCache(config, projects),
      });
    } catch {
      // Offline or scoped error keeps existing cached Projects intact.
    }
  }

  async function injectAndRenderPageHighlights(
    tabId: number,
    highlights: readonly PageHighlightRenderItem[],
  ): Promise<void> {
    try {
      await deps.api.scripting.executeScript({
        target: { tabId },
        files: ["content-highlights.js"],
      });
      if (deps.api.tabs.sendMessage !== undefined && highlights.length > 0) {
        await deps.api.tabs.sendMessage(tabId, {
          type: "almetia:render_highlights",
          highlights,
        });
      }
    } catch {
      // Restricted tabs (chrome://, browser store) refuse script injection.
    }
  }

  function ownsCapture(
    config: ExtensionConfig,
    owner: Extract<
      ExtensionRuntimeMessage,
      { type: "almetia:clip_page" }
    >["owner"],
  ) {
    return (
      owner === undefined ||
      (normalizeBaseUrl(owner.apiBaseUrl) ===
        normalizeBaseUrl(config.apiBaseUrl) &&
        owner.spaceId === (config.spaceId ?? null) &&
        owner.tokenId === config.tokenId)
    );
  }

  async function captureConnection(
    msg: Extract<
      ExtensionRuntimeMessage,
      { type: "almetia:clip_page" | "almetia:create_highlight" }
    >,
  ) {
    const storage = deps.api.storage.local;
    const config = await readExtensionConfig(storage);
    if (!config || isExtensionTokenExpired(config, nowMs())) {
      if (config) await updateExtensionAuthStatus("expired", storage, config);
      await flashBadge(msg.tabId, "KEY", GEIST_TOKENS.badgeColors.warn, true);
      return {
        ok: false,
        authExpired: true,
        error: "Reconnect your Almetia extension to save.",
      } as const;
    }
    if (ownsCapture(config, msg.owner)) {
      if (config.spaceId) return { ok: true, config } as const;
      try {
        const verified = await verifyConnectionSpace(
          storage,
          config,
          fetchImpl,
        );
        if (verified) return { ok: true, config: verified } as const;
      } catch {
        return {
          ok: false,
          error:
            "Could not verify your Space. Check your connection and try again.",
        } as const;
      }
    }
    return {
      ok: false,
      error: "The connected Space changed. Check your destination.",
    } as const;
  }

  async function findPageSave(
    config: ExtensionConfig,
    url: string,
    key: string,
  ): Promise<SaveReply | undefined> {
    const storage = deps.api.storage.local;
    const entry = (await readOfflineQueue(storage)).find(
      (row) =>
        row.kind === "page_capture" &&
        !row.video &&
        row.idempotencyKey === key &&
        row.url === url &&
        isQueueEntryOwnedByConfig(row, config),
    );
    if (entry) {
      const progress = {
        mode: entry.mode,
        truncatedToUrlOnly: entry.truncatedToUrlOnly,
        queueEntryId: entry.id,
        captureEventId: entry.captureEventId,
        documentId: entry.documentId,
        duplicate: entry.duplicate,
        resolvedToInbox: entry.resolvedToInbox,
      };
      if (entry.status === "pending" || entry.status === "polling")
        return {
          ...progress,
          ok: true,
          queuedOffline: entry.status === "pending",
          queuedChainedWork: Boolean(
            entry.highlightText || entry.transcriptText || entry.pendingReceipt,
          ),
        };
      return {
        ...progress,
        ok: false,
        authExpired: entry.status === "paused_auth",
        spaceLapsed: entry.status === "paused_lapsed",
        error: entry.lastError ?? "Check the original save in Queue.",
      };
    }
    const saved = (await readQueueReceipts(storage, config)).find(
      (row) => row.pageRequest?.key === key && row.url === url,
    );
    if (!saved?.pageRequest) return;
    return {
      ok: true,
      mode: saved.pageRequest.mode,
      truncatedToUrlOnly: saved.pageRequest.truncatedToUrlOnly,
      captureEventId: saved.captureEventId,
      documentId: saved.documentId,
      highlightId: saved.highlightId,
      highlightCaptureEventId: saved.highlightCaptureEventId,
      duplicate: saved.duplicate,
      deduplicated: saved.duplicate,
      resolvedToInbox: saved.resolvedToInbox,
    };
  }

  type PageMessage = Extract<
    ExtensionRuntimeMessage,
    { type: "almetia:clip_page" }
  >;
  const activePageSaves = new Map<string, Promise<Record<string, unknown>>>();
  async function handleClipPage(
    msg: PageMessage,
  ): Promise<Record<string, unknown>> {
    const connection = await captureConnection(msg);
    if (!connection.ok) return connection;
    const { config } = connection;
    const validUrl = validateClippableUrl(msg.url);
    if (!validUrl.ok) {
      await flashBadge(msg.tabId, "ERR", GEIST_TOKENS.badgeColors.error);
      return { ok: false, error: validUrl.reason };
    }
    if (!msg.idempotencyKey || msg.video)
      return savePage(config, msg, validUrl.url);
    const requestId = JSON.stringify([
      normalizeBaseUrl(config.apiBaseUrl),
      config.spaceId,
      validUrl.url,
      msg.idempotencyKey,
    ]);
    const active = activePageSaves.get(requestId);
    if (active) return active;
    const pending = findPageSave(config, validUrl.url, msg.idempotencyKey).then(
      (previous) => previous ?? savePage(config, msg, validUrl.url),
    );
    activePageSaves.set(requestId, pending);
    try {
      return await pending;
    } finally {
      activePageSaves.delete(requestId);
    }
  }

  async function savePage(
    config: ExtensionConfig,
    msg: PageMessage,
    url: string,
  ): Promise<Record<string, unknown>> {
    let mode: "page_as_seen" | "url_only" = msg.mode;
    let html: string | null = null;
    let uploadedMedia: readonly {
      readonly sourceUrl: string;
      readonly mediaId: string;
    }[] = [];
    let remoteMediaUrls: readonly string[] = [];
    let truncatedToUrlOnly = false;

    let capturedForUpload: TabDomAndMediaPayload | null = null;
    if (mode === "page_as_seen" && msg.tabId !== undefined) {
      const captured = await captureTabDomAndMedia(msg.tabId, url);
      if (captured !== null && captured.snapshot.mode === "page_as_seen") {
        html = captured.snapshot.html;
        capturedForUpload = captured;
        remoteMediaUrls = captured.snapshot.candidateImageUrls;
      } else {
        mode = "url_only";
        truncatedToUrlOnly = captured?.snapshot.truncatedToUrlOnly ?? false;
      }
    } else if (mode === "page_as_seen") {
      mode = "url_only";
    }

    const idempotencyKey = msg.idempotencyKey ?? generateQueueIdempotencyKey();
    const hasHighlight =
      msg.selectionText !== undefined && msg.selectionText.trim().length > 0;
    const hasTranscript =
      msg.transcriptText !== undefined && msg.transcriptText.trim().length > 0;
    let receipt: CaptureReceipt | undefined;
    let video: SaveUrlResponse | undefined;
    let transcriptAttached = false;
    const storage = deps.api.storage.local;
    let networkComplete = false;
    const queuePage = async (
      status: "pending" | "polling" | "failed",
      reason?: string,
    ) => {
      if (
        video &&
        (!hasTranscript || transcriptAttached) &&
        hasHighlight &&
        msg.selectionText &&
        status !== "failed"
      ) {
        const queued = await enqueueDocumentHighlight(
          { storage, nowMs },
          {
            url,
            title: msg.title,
            documentId: video.document.id,
            projectId: msg.projectId,
            captureEventId: video.captureEventId,
            resolvedToInbox: video.resolvedToInbox,
            text: msg.selectionText,
            note: msg.note,
            ownerSpaceId: config.spaceId ?? null,
            ownerTokenId: config.tokenId ?? null,
            ownerApiBaseUrl: normalizeBaseUrl(config.apiBaseUrl),
            idempotencyKey: idempotencyKey + ":hl",
          },
        );
        await scheduleQueueAlarmIfNeeded();
        return queued.id;
      }
      const input = {
        url,
        video: msg.video === true,
        title: msg.title,
        mode,
        truncatedToUrlOnly,
        html: receipt === undefined ? html : null,
        uploadedMedia,
        remoteMediaUrls,
        projectId: msg.projectId ?? null,
        fallbackToInbox: msg.fallbackToInbox ?? true,
        readingStatus: msg.readingStatus ?? "inbox",
        highlightText: msg.selectionText,
        highlightNote: msg.note,
        transcriptText: transcriptAttached ? undefined : msg.transcriptText,
        idempotencyKey,
        ownerSpaceId: config.spaceId ?? null,
        ownerTokenId: config.tokenId ?? null,
        ownerApiBaseUrl: normalizeBaseUrl(config.apiBaseUrl),
        captureEventId:
          receipt?.captureEventId ?? video?.captureEventId ?? null,
        duplicate: receipt?.duplicate ?? video?.deduplicated ?? false,
        resolvedToInbox:
          receipt?.resolvedToInbox ?? video?.resolvedToInbox ?? false,
        documentId: receipt?.documentId ?? video?.document.id ?? null,
        serverCaptureFailed: receipt?.state === "failed",
        initialStatus: status,
        lastError: reason,
      };
      const queued = await enqueuePageCapture(
        { storage, payloadStore: deps.payloadStore, nowMs },
        input,
      );
      await scheduleQueueAlarmIfNeeded();
      return queued.id;
    };

    try {
      if (msg.video) {
        const result = await clipPageAndOptionalHighlight(
          config,
          {
            url,
            title: msg.title,
            projectId: msg.projectId,
            selectionText: msg.selectionText,
            note: msg.note,
            transcriptText: msg.transcriptText,
            idempotencyKey,
            onProgress: (progress) => {
              if (progress.saved) video = progress.saved;
              if (progress.transcriptAttached) transcriptAttached = true;
            },
          },
          fetchImpl,
        );
        if ("unfinished" in result) {
          receipt = result.unfinished;
          networkComplete = true;
          const error = receipt.state === "failed" ? receipt.error : undefined;
          const queueEntryId = await queuePage(
            error ? "failed" : "polling",
            error,
          );
          return {
            ...receipt,
            ok: !error,
            queueEntryId,
            queuedChainedWork: !error && (hasHighlight || hasTranscript),
          };
        }
        networkComplete = true;
        const notice = await complete(config, msg.tabId, {
          url,
          projectId: video?.resolvedToInbox ? null : (msg.projectId ?? null),
          documentId: result.documentId,
          highlightId: result.highlightId,
          captureEventId: video?.captureEventId ?? null,
          highlightCaptureEventId: result.highlightCaptureEventId ?? null,
          duplicate: result.highlightId
            ? result.highlightDeduplicated
            : (video?.deduplicated ?? false),
          resolvedToInbox: video?.resolvedToInbox ?? false,
        });
        return {
          notice,
          ok: true,
          mode: "url_only",
          documentId: result.documentId,
          highlightId: result.highlightId,
          captureEventId: video?.captureEventId,
          duplicate: video?.deduplicated,
          resolvedToInbox: video?.resolvedToInbox,
          deduplicated: result.highlightDeduplicated,
          highlightCaptureEventId: result.highlightCaptureEventId,
          transcriptAttached: result.transcriptAttached,
          portalUrl: result.portalUrl,
        };
      }
      if (
        capturedForUpload !== null &&
        capturedForUpload.snapshot.candidateImageUrls.length > 0
      ) {
        const uploaded = await uploadCapturedImages(
          config,
          {
            candidateUrls: capturedForUpload.snapshot.candidateImageUrls,
            fetchedImages: capturedForUpload.fetchedImages,
          },
          fetchImpl,
        );
        uploadedMedia = uploaded.uploadedMedia;
        remoteMediaUrls = uploaded.remoteMediaUrls;
      }

      const submitted = await captureActivePage(
        config,
        {
          url,
          title: msg.title,
          mode,
          html: html ?? undefined,
          uploadedMedia,
          remoteMediaUrls,
          projectId: msg.projectId ?? null,
          fallbackToInbox: msg.fallbackToInbox ?? true,
          readingStatus: msg.readingStatus ?? "inbox",
          idempotencyKey,
        },
        fetchImpl,
      );
      receipt = resolveCapture(submitted);
      if (hasHighlight || hasTranscript || receipt.duplicate) {
        receipt = await checkCapture(config, receipt, fetchImpl);
      }
      const result = {
        mode: submitted.mode,
        truncatedToUrlOnly,
        duplicate: receipt.duplicate,
        resolvedToInbox: receipt.resolvedToInbox,
        captureEventId: receipt.captureEventId,
        documentId: receipt.documentId,
        uploadedImageCount: uploadedMedia.length,
        remoteImageCount: remoteMediaUrls.length,
      };
      networkComplete = receipt.state !== "completed";
      if (receipt.state === "failed" || receipt.state === "discarded") {
        const queueEntryId =
          receipt.state === "failed"
            ? await queuePage("failed", receipt.error)
            : undefined;
        await flashBadge(msg.tabId, "ERR", GEIST_TOKENS.badgeColors.error);
        return { ...result, ok: false, error: receipt.error, queueEntryId };
      }
      if (receipt.state === "pending") {
        const queueEntryId = await queuePage("polling");
        const notice = await flashBadge(
          msg.tabId,
          "...",
          GEIST_TOKENS.badgeColors.warn,
        );
        return {
          ...result,
          notice,
          ok: true,
          queueEntryId,
          queuedOffline: false,
          queuedChainedWork: hasHighlight || hasTranscript,
          highlightId: null,
          portalUrl: null,
        };
      }

      const documentId = receipt.documentId;
      if (hasTranscript && msg.transcriptText !== undefined) {
        await attachDocumentTranscript(
          config,
          { documentId, transcript: msg.transcriptText },
          fetchImpl,
        );
        transcriptAttached = true;
      }
      const passage =
        hasHighlight && msg.selectionText !== undefined
          ? await createDocumentHighlight(
              config,
              {
                documentId,
                text: msg.selectionText,
                note: msg.note,
                idempotencyKey: `${idempotencyKey}:hl`,
              },
              fetchImpl,
            )
          : undefined;
      networkComplete = true;
      const notice = await complete(config, msg.tabId, {
        url,
        pageRequest: { key: idempotencyKey, mode, truncatedToUrlOnly },
        projectId: receipt.resolvedToInbox ? null : (msg.projectId ?? null),
        documentId,
        highlightId: passage?.highlight.id ?? null,
        captureEventId: receipt.captureEventId,
        highlightCaptureEventId: passage?.captureEventId ?? null,
        duplicate: passage?.deduplicated ?? receipt.duplicate,
        resolvedToInbox: receipt.resolvedToInbox,
      });
      return {
        notice,
        ...result,
        ok: true,
        queuedOffline: false,
        queuedChainedWork: false,
        portalUrl: buildPortalDocumentUrl(
          documentId,
          derivePortalBaseUrl(config),
        ),
        highlightId: passage?.highlight.id ?? null,
        highlightCaptureEventId: passage?.captureEventId,
        deduplicated: passage?.deduplicated,
      };
    } catch (error) {
      if (networkComplete) throw error;
      const reason =
        error instanceof Error ? error.message : "Failed to clip page.";
      const expired = error instanceof ExtensionApiError && error.isAuthError;
      const lapsed = error instanceof ExtensionApiError && error.isLapsedError;
      const retryable = isRetryableCaptureError(error);
      if (expired || lapsed) {
        await updateExtensionAuthStatus(
          expired ? "expired" : "lapsed",
          storage,
          config,
        );
      }
      const queued =
        expired || retryable || receipt !== undefined || video !== undefined;
      const queueEntryId = queued
        ? await queuePage(
            !expired && !retryable
              ? "failed"
              : receipt === undefined
                ? "pending"
                : "polling",
            reason,
          )
        : undefined;
      if (expired) {
        await flushOfflineQueue({
          config: { ...config, authStatus: "expired" },
          storage,
          payloadStore: deps.payloadStore,
          fetchImpl,
          nowMs,
        });
      }
      const notice = await flashBadge(
        msg.tabId,
        expired ? "KEY" : retryable ? "QUE" : "ERR",
        retryable || expired
          ? GEIST_TOKENS.badgeColors.warn
          : GEIST_TOKENS.badgeColors.error,
        expired,
      );
      return {
        ok: retryable,
        notice,
        authExpired: expired,
        spaceLapsed: lapsed,
        error: reason,
        queuedOffline: queued,
        queueEntryId,
        mode,
        truncatedToUrlOnly,
        idempotencyKey,
        captureEventId: receipt?.captureEventId,
        documentId: receipt?.documentId ?? video?.document.id ?? null,
        duplicate: receipt?.duplicate,
        resolvedToInbox: receipt?.resolvedToInbox,
      };
    }
  }

  async function handleCreateHighlight(
    msg: Extract<
      ExtensionRuntimeMessage,
      { readonly type: "almetia:create_highlight" }
    >,
  ): Promise<Record<string, unknown>> {
    const connection = await captureConnection(msg);
    if (!connection.ok) return connection;
    const { config } = connection;
    if (msg.standalone === true) {
      const idempotencyKey =
        msg.idempotencyKey ?? generateQueueIdempotencyKey();
      try {
        const created = await createStandaloneHighlight(
          config,
          {
            text: msg.text,
            note: msg.note,
            color: msg.color,
            attributedUrl: msg.url,
            attributedWork: msg.title,
            projectId: msg.projectId ?? null,
            idempotencyKey,
          },
          fetchImpl,
        );
        const notice = await complete(config, msg.tabId, {
          url: msg.url,
          projectId: msg.projectId ?? null,
          documentId: null,
          highlightId: created.highlight.id,
          captureEventId: created.captureEventId ?? null,
          duplicate: created.deduplicated ?? false,
          resolvedToInbox: false,
        });
        return {
          notice,
          ok: true,
          standalone: true,
          deduplicated: created.deduplicated ?? false,
          highlightId: created.highlight.id,
          captureEventId: created.captureEventId,
        };
      } catch (error) {
        if (error instanceof ExtensionApiError && error.isAuthError) {
          await updateExtensionAuthStatus(
            "expired",
            deps.api.storage.local,
            config,
          );
          await flashBadge(
            msg.tabId,
            "KEY",
            GEIST_TOKENS.badgeColors.warn,
            true,
          );
          return { ok: false, authExpired: true, error: error.message };
        }
        if (error instanceof ExtensionApiError && error.isLapsedError) {
          await updateExtensionAuthStatus(
            "lapsed",
            deps.api.storage.local,
            config,
          );
          return { ok: false, spaceLapsed: true, error: error.message };
        }
        if (isRetryableCaptureError(error)) {
          const queued = await enqueueStandaloneHighlight(
            { storage: deps.api.storage.local, nowMs },
            {
              url: msg.url,
              title: msg.title,
              text: msg.text,
              note: msg.note,
              color: msg.color,
              projectId: msg.projectId ?? null,
              idempotencyKey,
              ownerSpaceId: config.spaceId ?? null,
              ownerTokenId: config.tokenId ?? null,
              ownerApiBaseUrl: normalizeBaseUrl(config.apiBaseUrl),
            },
          );
          await scheduleQueueAlarmIfNeeded();
          const notice = await flashBadge(
            msg.tabId,
            "QUE",
            GEIST_TOKENS.badgeColors.warn,
          );
          return {
            ok: true,
            notice,
            queuedOffline: true,
            standalone: true,
            queueEntryId: queued.id,
          };
        }
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to save Standalone Highlight.",
        };
      }
    }

    let documentId = msg.documentId ?? null;
    if (documentId === null) {
      try {
        const existing = await findDocumentByUrl(config, msg.url, fetchImpl);
        documentId = existing?.id ?? null;
      } catch (error) {
        if (error instanceof ExtensionApiError && error.isAuthError) {
          await updateExtensionAuthStatus(
            "expired",
            deps.api.storage.local,
            config,
          );
          await flashBadge(
            msg.tabId,
            "KEY",
            GEIST_TOKENS.badgeColors.warn,
            true,
          );
          return { ok: false, authExpired: true, error: error.message };
        }
        documentId = null;
      }
    }

    if (documentId !== null) {
      const idempotencyKey =
        msg.idempotencyKey ?? generateQueueIdempotencyKey();
      try {
        const created = await createDocumentHighlight(
          config,
          {
            documentId,
            text: msg.text,
            note: msg.note,
            color: msg.color,
            idempotencyKey,
          },
          fetchImpl,
        );
        const notice = await complete(config, msg.tabId, {
          url: msg.url,
          projectId: null,
          documentId: documentId,
          highlightId: created.highlight.id,
          captureEventId: created.captureEventId ?? null,
          duplicate: created.deduplicated ?? false,
          resolvedToInbox: false,
        });
        return {
          notice,
          ok: true,
          documentId,
          highlightId: created.highlight.id,
          captureEventId: created.captureEventId,
          deduplicated: created.deduplicated,
        };
      } catch (error) {
        if (error instanceof ExtensionApiError && error.isAuthError) {
          await updateExtensionAuthStatus(
            "expired",
            deps.api.storage.local,
            config,
          );
          await flashBadge(
            msg.tabId,
            "KEY",
            GEIST_TOKENS.badgeColors.warn,
            true,
          );
          return { ok: false, authExpired: true, error: error.message };
        }
        if (error instanceof ExtensionApiError && error.isLapsedError) {
          await updateExtensionAuthStatus(
            "lapsed",
            deps.api.storage.local,
            config,
          );
          return { ok: false, spaceLapsed: true, error: error.message };
        }
        if (isRetryableCaptureError(error)) {
          const queued = await enqueueDocumentHighlight(
            { storage: deps.api.storage.local, nowMs },
            {
              url: msg.url,
              documentId,
              title: msg.title,
              text: msg.text,
              note: msg.note,
              color: msg.color,
              idempotencyKey,
              ownerSpaceId: config.spaceId ?? null,
              ownerTokenId: config.tokenId ?? null,
              ownerApiBaseUrl: normalizeBaseUrl(config.apiBaseUrl),
            },
          );
          await scheduleQueueAlarmIfNeeded();
          const notice = await flashBadge(
            msg.tabId,
            "QUE",
            GEIST_TOKENS.badgeColors.warn,
          );
          return {
            ok: true,
            notice,
            queuedOffline: true,
            documentId,
            queueEntryId: queued.id,
          };
        }
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to create Highlight.",
        };
      }
    }

    return handleClipPage({
      type: "almetia:clip_page",
      tabId: msg.tabId,
      url: msg.url,
      title: msg.title,
      mode: msg.mode ?? (await resolveDefaultCaptureMode()),
      projectId: msg.projectId ?? null,
      idempotencyKey: msg.idempotencyKey,
      owner: {
        spaceId: config.spaceId ?? null,
        apiBaseUrl: config.apiBaseUrl,
        tokenId: config.tokenId,
      },
      selectionText: msg.text,
      note: msg.note,
    });
  }

  async function handleLookupPage(
    msg: Extract<
      ExtensionRuntimeMessage,
      { readonly type: "almetia:lookup_page" }
    >,
  ): Promise<Record<string, unknown>> {
    const config = await readExtensionConfig(deps.api.storage.local);
    const authState = resolveExtensionAuthState(config, nowMs());
    if (authState.kind === "disconnected" || authState.kind === "expired") {
      return {
        ok: true,
        document: null,
        highlights: [],
        assignedProjects: [],
        authStatus: authState.kind,
      };
    }

    try {
      const found = await findDocumentByUrl(
        authState.config,
        msg.url,
        fetchImpl,
      );
      if (found === null) {
        return {
          ok: true,
          document: null,
          highlights: [],
          assignedProjects: [],
          authStatus: authState.kind === "lapsed" ? "lapsed" : "valid",
        };
      }
      const detail = await getDocumentDetail(
        authState.config,
        found.id,
        fetchImpl,
      );
      if (msg.injectHighlights === true && msg.tabId !== undefined) {
        await injectAndRenderPageHighlights(
          msg.tabId,
          detail.highlights.map((h) => ({
            id: h.id,
            text: h.text,
            ...(h.anchor?.prefix !== undefined && h.anchor.prefix.length > 0
              ? { prefix: h.anchor.prefix }
              : {}),
            ...(h.anchor?.suffix !== undefined && h.anchor.suffix.length > 0
              ? { suffix: h.anchor.suffix }
              : {}),
            note: h.note,
            color: h.color,
          })),
        );
      }
      return {
        ok: true,
        document: detail.document,
        highlights: detail.highlights,
        assignedProjects: detail.projects,
        authStatus: authState.kind === "lapsed" ? "lapsed" : "valid",
      };
    } catch (error) {
      if (error instanceof ExtensionApiError && error.isAuthError) {
        await updateExtensionAuthStatus(
          "expired",
          deps.api.storage.local,
          authState.config,
        );
        await flashBadge(msg.tabId, "KEY", GEIST_TOKENS.badgeColors.warn, true);
        return {
          ok: true,
          document: null,
          highlights: [],
          assignedProjects: [],
          authStatus: "expired",
        };
      }
      return {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to check saved status.",
      };
    }
  }

  async function handleFlushQueue(force = false, entryId?: string) {
    const config = await readExtensionConfig(deps.api.storage.local);
    const summary = await flushOfflineQueue({
      config,
      storage: deps.api.storage.local,
      payloadStore: deps.payloadStore,
      fetchImpl,
      nowMs,
      force,
      ...(entryId ? { entryId } : {}),
    });
    if (summary.pausedAuth) {
      await flashBadge(undefined, "KEY", GEIST_TOKENS.badgeColors.warn, true);
    }
    await scheduleQueueAlarmIfNeeded();
    return summary;
  }

  async function handleMessage(
    rawMessage: unknown,
    sender?: WebExtMessageSender,
  ): Promise<Record<string, unknown> | undefined> {
    try {
      return await dispatchMessage(rawMessage, sender);
    } catch (error) {
      if (error instanceof ExtensionApiError && error.code === "disconnected")
        return { ok: false, error: error.message };
      throw error;
    }
  }

  async function dispatchMessage(
    rawMessage: unknown,
    sender?: WebExtMessageSender,
  ): Promise<Record<string, unknown> | undefined> {
    const parsed = ExtensionRuntimeMessageSchema.safeParse(rawMessage);
    if (!parsed.success) return undefined;
    const msg = parsed.data;

    switch (msg.type) {
      case "almetia:authenticate": {
        const outcome = await authenticateExtension({
          apiBaseUrl: msg.apiBaseUrl,
          portalBaseUrl: msg.portalBaseUrl,
          browser: msg.browser,
          deviceLabel: msg.deviceLabel,
          api: deps.api,
          fetchImpl,
        });
        if (outcome.kind === "connected") {
          await deps.api.action.setBadgeText({ text: "" });
          await reconcileQueueOwnership(deps.api.storage.local, outcome.config);
          await resumeAuthPausedQueueEntries(
            deps.api.storage.local,
            nowMs,
            outcome.config,
          );
          await refreshProjectsCache(outcome.config);
          await handleFlushQueue(true);
        }
        return { ok: outcome.kind === "connected", outcome };
      }
      case "almetia:clip_page":
        return handleClipPage({
          ...msg,
          tabId: msg.tabId ?? sender?.tab?.id,
        });
      case "almetia:create_highlight":
        return handleCreateHighlight({
          ...msg,
          tabId: msg.tabId ?? sender?.tab?.id,
        });
      case "almetia:lookup_page":
        return handleLookupPage({
          ...msg,
          tabId: msg.tabId ?? sender?.tab?.id,
        });
      case "almetia:inject_highlights":
        await injectAndRenderPageHighlights(msg.tabId, msg.highlights);
        return { ok: true };
      case "almetia:flush_queue": {
        const summary = await handleFlushQueue(msg.force === true);
        return { ok: true, summary };
      }
      case "almetia:retry_queue_entry": {
        const config = await readExtensionConfig(deps.api.storage.local);
        const entry = (await readOfflineQueue(deps.api.storage.local)).find(
          (item) => item.id === msg.entryId,
        );
        if (!config || !entry || !isQueueEntryOwnedByConfig(entry, config))
          return { ok: false };
        const found =
          entry.status === "polling" ||
          (await retryOfflineQueueEntry(
            deps.api.storage.local,
            msg.entryId,
            nowMs,
            config,
          ));
        const summary = found
          ? await handleFlushQueue(true, msg.entryId)
          : undefined;
        return { ok: found, summary };
      }
      case "almetia:discard_queue_entry": {
        const config = await readExtensionConfig(deps.api.storage.local);
        if (!config) return { ok: false };
        const discarded = await discardOfflineQueueEntry(
          { storage: deps.api.storage.local, payloadStore: deps.payloadStore },
          msg.entryId,
          config,
        );
        await scheduleQueueAlarmIfNeeded();
        return { ok: discarded };
      }
      case "almetia:open_sidepanel": {
        const opened = await openExtensionSidePanel({
          windowId: msg.windowId ?? sender?.tab?.windowId,
          tabId: msg.tabId ?? sender?.tab?.id,
          api: deps.api,
        });
        void deps.api.runtime
          .sendMessage?.({ type: "almetia:refresh_active_tab" })
          ?.catch(() => {});
        return { ok: opened };
      }
      default: {
        const _exhaustive: never = msg;
        return _exhaustive;
      }
    }
  }

  async function registerContextMenus(): Promise<void> {
    await deps.api.contextMenus.removeAll();
    deps.api.contextMenus.create({
      id: MENU_SAVE_PAGE,
      title: "Save page to Almetia",
      contexts: ["page"],
    });
    deps.api.contextMenus.create({
      id: MENU_SAVE_HIGHLIGHT,
      title: "Save highlight to Almetia",
      contexts: ["selection"],
    });
    deps.api.contextMenus.create({
      id: MENU_SAVE_STANDALONE,
      title: "Save as Standalone Highlight",
      contexts: ["selection"],
    });
    deps.api.contextMenus.create({
      id: MENU_OPEN_SIDEPANEL,
      title: "Open Almetia Sidepanel",
      contexts: ["page", "selection"],
    });
  }

  async function handleAlarm(alarm: WebExtAlarm): Promise<void> {
    if (alarm.name === OFFLINE_QUEUE_ALARM_NAME) {
      await handleFlushQueue(false);
      return;
    }
    if (alarm.name.startsWith(BADGE_CLEAR_ALARM_PREFIX)) {
      const suffix = alarm.name.slice(BADGE_CLEAR_ALARM_PREFIX.length);
      const tabId = suffix === "global" ? undefined : Number(suffix);
      await deps.api.action.setBadgeText(
        tabId !== undefined && Number.isInteger(tabId)
          ? { text: "", tabId }
          : { text: "" },
      );
    }
  }

  async function handleContextMenuClick(
    info: WebExtContextMenuClickData,
    tab?: WebExtTab,
  ): Promise<void> {
    const targetUrl = tab?.url ?? info.pageUrl;
    if (info.menuItemId === MENU_OPEN_SIDEPANEL) {
      await openExtensionSidePanel({
        windowId: tab?.windowId,
        tabId: tab?.id,
        api: deps.api,
      });
      void deps.api.runtime
        .sendMessage?.({ type: "almetia:refresh_active_tab" })
        ?.catch(() => {});
      return;
    }
    if (targetUrl === undefined) return;
    if (info.menuItemId === MENU_SAVE_PAGE) {
      await handleClipPage({
        type: "almetia:clip_page",
        tabId: tab?.id,
        url: targetUrl,
        title: tab?.title,
        mode: await resolveDefaultCaptureMode(),
      });
      return;
    }
    if (info.menuItemId === MENU_SAVE_HIGHLIGHT && info.selectionText) {
      await handleCreateHighlight({
        type: "almetia:create_highlight",
        tabId: tab?.id,
        url: targetUrl,
        title: tab?.title,
        text: info.selectionText,
        standalone: false,
      });
      return;
    }
    if (info.menuItemId === MENU_SAVE_STANDALONE && info.selectionText) {
      await handleCreateHighlight({
        type: "almetia:create_highlight",
        tabId: tab?.id,
        url: targetUrl,
        title: tab?.title,
        text: info.selectionText,
        standalone: true,
      });
    }
  }

  async function handleCommand(
    command: string,
    tab?: WebExtTab,
  ): Promise<void> {
    if (command === "open-sidepanel") {
      await openExtensionSidePanel({
        windowId: tab?.windowId,
        tabId: tab?.id,
        api: deps.api,
      });
      void deps.api.runtime
        .sendMessage?.({ type: "almetia:refresh_active_tab" })
        ?.catch(() => {});
      return;
    }
    if (command !== "clip-selection") return;
    const activeTab =
      tab ??
      (await deps.api.tabs.query({ active: true, currentWindow: true }))[0];
    if (activeTab?.url === undefined) return;
    const selectionText =
      activeTab.id === undefined
        ? ""
        : await captureSelectionFromTab(deps.api, activeTab.id);
    if (selectionText.length > 0) {
      await handleCreateHighlight({
        type: "almetia:create_highlight",
        tabId: activeTab.id,
        url: activeTab.url,
        title: activeTab.title,
        text: selectionText,
        standalone: false,
      });
      return;
    }
    await handleClipPage({
      type: "almetia:clip_page",
      tabId: activeTab.id,
      url: activeTab.url,
      title: activeTab.title,
      mode: await resolveDefaultCaptureMode(),
    });
  }

  function registerListeners(): void {
    deps.api.runtime.onInstalled.addListener(() => {
      void registerContextMenus();
      void scheduleQueueAlarmIfNeeded();
    });
    deps.api.runtime.onStartup?.addListener(() => {
      void handleFlushQueue(false);
    });
    deps.api.alarms?.onAlarm.addListener((alarm) => {
      void handleAlarm(alarm);
    });
    deps.api.contextMenus.onClicked.addListener((info, tab) => {
      void handleContextMenuClick(info, tab);
    });
    deps.api.commands.onCommand.addListener((command, tab) => {
      void handleCommand(command, tab);
    });
    deps.api.runtime.onMessage?.addListener((raw, sender, sendResponse) => {
      const parsed = ExtensionRuntimeMessageSchema.safeParse(raw);
      if (!parsed.success) return undefined;
      void handleMessage(parsed.data, sender).then(
        (response) => sendResponse(response),
        (err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "Unhandled error",
          }),
      );
      return true;
    });
  }

  return {
    registerListeners,
    registerContextMenus,
    handleMessage,
    handleAlarm,
    handleContextMenuClick,
    handleCommand,
    handleFlushQueue,
  };
}
