import { z } from "zod";
import { readExtensionConfig } from "./auth";
import { type ExtensionConfig, normalizeBaseUrl } from "./clipper";

export const STORAGE_KEY_RECEIPTS = "almetia_queue_receipts_v1";
const HISTORY_LIMIT = 20;

const Id = z.string().min(1);
export const QueueReceiptSchema = z
  .object({
    url: z.string().min(1),
    projectId: Id.nullable(),
    queueEntryId: Id.optional(),
    pageRequest: z
      .object({
        key: Id,
        mode: z.enum(["page_as_seen", "url_only"]),
        truncatedToUrlOnly: z.boolean().optional(),
      })
      .optional(),
    documentId: Id.nullable(),
    highlightId: Id.nullable(),
    captureEventId: Id.nullable(),
    highlightCaptureEventId: Id.nullable().optional(),
    duplicate: z.boolean(),
    resolvedToInbox: z.boolean(),
  })
  .refine(
    (receipt) => receipt.documentId !== null || receipt.highlightId !== null,
  );
export type QueueReceipt = Readonly<z.infer<typeof QueueReceiptSchema>>;

const StoredReceiptSchema = z.object({
  ownerApiBaseUrl: z.string().min(1),
  ownerSpaceId: Id,
  receipt: QueueReceiptSchema,
});
type StoredReceipt = z.infer<typeof StoredReceiptSchema>;

const storageMutationChains = new WeakMap<WebExtStorageArea, Promise<void>>();
const flushLockChains = new WeakMap<WebExtStorageArea, Promise<void>>();

export async function runWithQueueLock<T>(
  storage: WebExtStorageArea,
  name: "flush" | "storage",
  fn: () => Promise<T>,
): Promise<T> {
  const chains = name === "flush" ? flushLockChains : storageMutationChains;
  const runSerialized = (): Promise<T> => {
    const prev = chains.get(storage) ?? Promise.resolve();
    const resultPromise = prev.then(fn, fn);
    chains.set(
      storage,
      resultPromise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return resultPromise;
  };

  const locks = globalThis.navigator?.locks;
  if (locks) {
    return locks.request(`almetia-offline-queue-${name}`, runSerialized);
  }
  return runSerialized();
}

async function readStoredReceipts(
  storage: WebExtStorageArea,
): Promise<StoredReceipt[]> {
  const data = await storage.get(STORAGE_KEY_RECEIPTS);
  const raw = data[STORAGE_KEY_RECEIPTS];
  if (!Array.isArray(raw)) return [];
  const receipts: StoredReceipt[] = [];
  for (const row of raw.slice(0, HISTORY_LIMIT)) {
    const parsed = StoredReceiptSchema.safeParse(row);
    if (parsed.success) receipts.push(parsed.data);
  }
  return receipts;
}

function belongsTo(row: StoredReceipt, config: ExtensionConfig): boolean {
  return (
    row.ownerApiBaseUrl === normalizeBaseUrl(config.apiBaseUrl) &&
    row.ownerSpaceId === config.spaceId
  );
}

export async function readQueueReceipts(
  storage: WebExtStorageArea,
  config: ExtensionConfig | null,
): Promise<readonly QueueReceipt[]> {
  if (!config?.spaceId) return [];
  return (await readStoredReceipts(storage))
    .filter((row) => belongsTo(row, config))
    .map((row) => row.receipt);
}

export async function queueReceiptUpdate(
  storage: WebExtStorageArea,
  config: ExtensionConfig,
  receipt: QueueReceipt,
) {
  const newest = StoredReceiptSchema.parse({
    ownerApiBaseUrl: normalizeBaseUrl(config.apiBaseUrl),
    ownerSpaceId: config.spaceId,
    receipt,
  });
  const history = await readStoredReceipts(storage);
  const others = history.filter((row) => {
    if (!belongsTo(row, config)) return true;
    const previous = row.receipt;
    if (receipt.queueEntryId && previous.queueEntryId === receipt.queueEntryId)
      return false;
    if (receipt.captureEventId !== null)
      return previous.captureEventId !== receipt.captureEventId;
    return (
      previous.highlightId !== receipt.highlightId ||
      previous.documentId !== receipt.documentId
    );
  });
  return {
    [STORAGE_KEY_RECEIPTS]: [newest, ...others].slice(0, HISTORY_LIMIT),
  };
}

export async function recordQueueReceipt(
  storage: WebExtStorageArea,
  config: ExtensionConfig,
  receipt: QueueReceipt,
): Promise<ExtensionConfig | null> {
  if (!config.spaceId) return null;
  return runWithQueueLock(storage, "storage", async () => {
    const live = await readExtensionConfig(storage);
    if (!live) return null;
    await storage.set(await queueReceiptUpdate(storage, config, receipt));
    return live;
  });
}
