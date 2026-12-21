import { RemovalActionSchema, type RemovalAction } from "@almetia/schemas";
import type { OutboxItem } from "@almetia/sqlite-sync";

export function removalLabel(
  action: RemovalAction,
  context: "action" | "discard" = "action",
): string {
  const verb =
    context === "discard" ? "Discard pending deletion of " : "Delete ";
  switch (action.kind) {
    case "delete_document":
      return verb + "Document";
    case "delete_highlight":
      return verb + "Highlight";
    case "delete_note":
      return verb + "Note";
    case "end_learning":
      return context === "discard"
        ? "Discard pending removal from memory"
        : "Remove from memory";
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

export function removalFromOutbox(item: OutboxItem): RemovalAction | null {
  if (item.kind !== "removal.confirm") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(item.payload_json);
  } catch {
    return null;
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("action" in raw) ||
    !("spaceId" in raw) ||
    raw.spaceId !== item.space_id
  )
    return null;
  const parsed = RemovalActionSchema.safeParse(raw.action);
  return parsed.success ? parsed.data : null;
}
