export const DEFAULT_API_URL = "https://api.almetia.com";
export const DEFAULT_APP_URL = "https://app.almetia.com";
export const DEFAULT_WEB_URL = "https://almetia.com";
export const DEFAULT_DOCS_URL = "https://docs.almetia.com";

export function safeOrigin(raw: string | undefined, fallback: string): string {
  const value = raw?.trim() ?? "";
  if (value === "") return fallback;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return fallback;
    }
    return parsed.origin;
  } catch {
    return fallback;
  }
}

export const CI_AFFECTED_PROOF = true;
