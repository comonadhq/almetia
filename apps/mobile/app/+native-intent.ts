import { getShareExtensionKey } from "expo-share-intent";
import { rewriteMobileIncomingPath } from "@/lib/navigation";

export function redirectSystemPath({
  path,
}: {
  readonly path: string;
}): string {
  return rewriteMobileIncomingPath(path, getShareExtensionKey());
}
