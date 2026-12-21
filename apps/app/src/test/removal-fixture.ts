import {
  ApplyRemovalInputSchema,
  PreviewRemovalInputSchema,
  type ApplyRemovalInput,
  type RemovalPreview,
} from "@almetia/schemas";
import { readTrpcInput, trpcOk } from "./setup";

export function removalPreview(
  url: string,
  init?: RequestInit,
  overrides?: Partial<RemovalPreview>,
) {
  const { action } = PreviewRemovalInputSchema.parse(readTrpcInput(url, init));
  return {
    action,
    title: "On reading",
    highlightCount: 2,
    cardCount: 3,
    enrolmentCount: 1,
    previewKey: "a".repeat(64),
    expiresAt: "2099-01-01T00:00:00.000Z",
    ...overrides,
  } satisfies RemovalPreview;
}

export function removalReceipt(input: ApplyRemovalInput) {
  return trpcOk({
    action: input.action,
    operationId: input.operationId,
    highlightCount: 2,
    cardCount: 3,
    enrolmentCount: 1,
    appliedAt: "2026-12-01T09:00:00.000Z",
  });
}

export function applyHighlightRemoval(
  url: string,
  init: RequestInit | undefined,
  remove: (id: string) => void,
) {
  const input = ApplyRemovalInputSchema.parse(readTrpcInput(url, init));
  if (input.action.kind !== "delete_highlight")
    throw new Error("Expected Highlight");
  remove(input.action.highlightId);
  return removalReceipt(input);
}
