import type { PlausibleSnippet } from "@/lib/plausible";

export function PlausibleAnalytics({
  snippet,
}: {
  readonly snippet: PlausibleSnippet | null;
}) {
  if (snippet === null) return null;
  return <script defer data-domain={snippet.domain} src={snippet.scriptSrc} />;
}
