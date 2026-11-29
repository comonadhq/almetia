import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export const DEFAULT_KINDLE_USB_CLIPPINGS_PATH =
  "/Volumes/Kindle/documents/My Clippings.txt";

export interface KindleUsbScanResult {
  readonly status: "missing" | "unchanged" | "changed";
  readonly sha256: string | null;
  readonly clippingsText: string | null;
}

export async function scanKindleUsbFile(
  filePath: string,
  previousSha256: string | null,
): Promise<KindleUsbScanResult> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return { status: "missing", sha256: null, clippingsText: null };
  }

  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return { status: "missing", sha256: null, clippingsText: null };
  }

  const sha256 = createHash("sha256").update(trimmed, "utf8").digest("hex");
  if (previousSha256 !== null && sha256 === previousSha256) {
    return { status: "unchanged", sha256, clippingsText: null };
  }

  return { status: "changed", sha256, clippingsText: trimmed };
}

export interface KindleUsbWatcherHandle {
  readonly scanNow: () => Promise<KindleUsbScanResult>;
  readonly stop: () => void;
  readonly lastSha256: () => string | null;
}

export function startKindleUsbWatcher(options: {
  readonly filePath?: string;
  readonly intervalMs?: number;
  readonly onClippings: (clippingsText: string) => Promise<void>;
}): KindleUsbWatcherHandle {
  const filePath = options.filePath ?? DEFAULT_KINDLE_USB_CLIPPINGS_PATH;
  const intervalMs = options.intervalMs ?? 15_000;
  let lastHash: string | null = null;
  let scanning = false;

  async function scanNow(): Promise<KindleUsbScanResult> {
    if (scanning) {
      return { status: "unchanged", sha256: lastHash, clippingsText: null };
    }
    scanning = true;
    try {
      const res = await scanKindleUsbFile(filePath, lastHash);
      if (res.status === "changed" && res.clippingsText !== null) {
        await options.onClippings(res.clippingsText);
        lastHash = res.sha256;
      }
      return res;
    } finally {
      scanning = false;
    }
  }

  const timer = setInterval(() => {
    void scanNow();
  }, intervalMs);
  timer.unref();

  return {
    scanNow,
    stop() {
      clearInterval(timer);
    },
    lastSha256() {
      return lastHash;
    },
  };
}
