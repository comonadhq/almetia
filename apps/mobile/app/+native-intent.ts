import { getShareExtensionKey } from "expo-share-intent";

export function redirectSystemPath({
  path,
}: {
  readonly path: string;
}): string {
  if (path.includes(`dataUrl=${getShareExtensionKey()}`)) {
    return "/share";
  }
  return path;
}
