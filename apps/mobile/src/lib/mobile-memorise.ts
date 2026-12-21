import {
  isSameLearningSubject,
  type MemoriseDraft,
  MemoriseDraftSchema,
  type MemoriseInput,
  MemoriseInputSchema,
  type MemoriseReceipt,
  MemoriseReceiptSchema,
  missingPhrase,
  type PreviewRecallInput,
  PreviewRecallInputSchema,
  type PreviewRecallResult,
  PreviewRecallResultSchema,
} from "@almetia/schemas";

export interface MobileMemoriseEdits {
  readonly question?: string;
  readonly answer?: string;
  readonly phrase?: string;
}

export function buildMobileMemoriseDraft(
  mode: PreviewRecallInput["mode"],
  { text, suggestion }: PreviewRecallResult,
  edits: MobileMemoriseEdits,
): MemoriseDraft | null {
  if (mode === "qa") {
    return (
      MemoriseDraftSchema.safeParse({
        mode,
        front: edits.question,
        back: edits.answer,
      }).data ?? null
    );
  }
  const phrase = edits.phrase?.trim();
  if (!phrase) return null;
  const index = text.indexOf(phrase);
  if (index < 0) return null;
  if (suggestion?.mode === mode && missingPhrase(suggestion.front) === phrase) {
    return suggestion;
  }
  const before = text.slice(0, index).split("\n\n").at(-1) ?? "";
  const after = text.slice(index + phrase.length).split("\n\n", 1)[0] ?? "";
  const front = `${before}{{c1::${phrase}}}${after}`;
  return MemoriseDraftSchema.safeParse({ mode, front }).data ?? null;
}

type MemoriseReply =
  | { readonly kind: "ready"; readonly preview: PreviewRecallResult }
  | { readonly kind: "saved"; readonly receipt: MemoriseReceipt }
  | { readonly kind: "failed" | "stale" | "unavailable" };

export async function postMobileMemorise(
  input: PreviewRecallInput | MemoriseInput,
  apiBaseUrl: string,
  authToken: string,
  signal: AbortSignal,
): Promise<MemoriseReply> {
  const request =
    "operationId" in input
      ? MemoriseInputSchema.safeParse(input)
      : PreviewRecallInputSchema.safeParse(input);
  if (!request.success) return { kind: "unavailable" };
  const body = request.data;
  const action = "operationId" in body ? "memorise" : "preview";
  let data: unknown;
  try {
    const response = await fetch(
      `${apiBaseUrl.replace(/\/+$/, "")}/v1/recall/${action}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${authToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
      },
    );
    if (response.status === 409) return { kind: "stale" };
    if ([400, 401, 402, 403, 404].includes(response.status)) {
      return { kind: "unavailable" };
    }
    if (!response.ok) return { kind: "failed" };
    data = await response.json();
  } catch {
    return { kind: "failed" };
  }
  if ("operationId" in body) {
    const receipt = MemoriseReceiptSchema.safeParse(data);
    if (!receipt.success) return { kind: "failed" };
    const matches =
      body.source.kind === "selection"
        ? receipt.data.subject.kind === "highlight"
        : isSameLearningSubject(body.source, receipt.data.subject);
    return matches
      ? { kind: "saved", receipt: receipt.data }
      : { kind: "failed" };
  }
  const preview = PreviewRecallResultSchema.safeParse(data);
  if (
    !preview.success ||
    (preview.data.suggestion !== null &&
      preview.data.suggestion.mode !== body.mode) ||
    (body.source.kind === "selection" &&
      preview.data.text !== body.source.anchor.exact)
  ) {
    return { kind: "failed" };
  }
  return { kind: "ready", preview: preview.data };
}
