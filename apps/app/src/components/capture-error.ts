import { ApiClientError } from "@/lib/api";

export function captureErrorMessage(error: unknown, item: "link" | "passage") {
  if (error instanceof ApiClientError) {
    if (error.status === 400 || error.status === 422) {
      return item === "link"
        ? "Check the URL and title, then try again."
        : "Check the passage and source, then try again.";
    }
    if (error.status === 401) return "Sign in again to save this item.";
    if (error.status === 403)
      return "You do not have permission to save this item.";
  }
  return "Could not confirm the save. Try again.";
}
