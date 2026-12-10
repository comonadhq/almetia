export interface PlausibleSnippet {
  readonly domain: string;
  readonly scriptSrc: string;
}

const HOSTED_PLAUSIBLE_SCRIPT_SRC = "https://plausible.io/js/script.js";

const DOMAIN_RE = /^[a-z0-9.-]+$/i;

export function plausibleSnippetFromEnv(
  env: NodeJS.Dict<string>,
): PlausibleSnippet | null {
  const domain = env.NEXT_PUBLIC_PLAUSIBLE_DOMAIN?.trim() ?? "";
  if (!isPlausibleDomain(domain)) return null;
  const scriptSrc = plausibleScriptSrc(env.NEXT_PUBLIC_PLAUSIBLE_SCRIPT_SRC);
  if (scriptSrc === null) return null;
  return { domain, scriptSrc };
}

function isPlausibleDomain(domain: string): boolean {
  return (
    DOMAIN_RE.test(domain) &&
    domain.includes(".") &&
    !domain.startsWith(".") &&
    !domain.endsWith(".") &&
    !domain.includes("..")
  );
}

function plausibleScriptSrc(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  const scriptSrc =
    trimmed.length === 0 ? HOSTED_PLAUSIBLE_SCRIPT_SRC : trimmed;
  if (!isHttpsScriptSrc(scriptSrc)) return null;
  return scriptSrc;
}

function isHttpsScriptSrc(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
}
