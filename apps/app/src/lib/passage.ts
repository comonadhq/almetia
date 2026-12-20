import { internalPath } from "./auth/internal-path";

export interface PassageRef {
  readonly id: string;
  readonly documentId: string | null;
}

export type PassagePath =
  `/documents/${string}?highlight=${string}` | `/highlights/${string}`;
export type PassageHref = PassagePath | `/documents/${string}`;

export function passagePath({ id, documentId }: PassageRef): PassagePath {
  return documentId === null
    ? `/highlights/${encodeURIComponent(id)}`
    : `/documents/${encodeURIComponent(documentId)}?highlight=${encodeURIComponent(id)}`;
}

export function passageHref(item: PassageRef, from?: string): PassageHref {
  const path = passagePath(item);
  if (!from) return path;
  return `${path}${item.documentId === null ? "?" : "&"}from=${encodeURIComponent(from)}`;
}

const destinations = {
  "/": "Back to Today",
  "/inbox": "Back to Inbox",
  "/library": "Back to Library",
  "/feeds": "Back to Feeds",
  "/review": "Back to Review",
  "/highlights": "Back to Highlights",
  "/search": "Back to results",
  "/projects": "Back to Projects",
  "/notes": "Back to Notes",
} as const;

type StaticPortalRoute = keyof typeof destinations;
type PortalRoute =
  StaticPortalRoute | `/projects/${string}` | `/notes/${string}`;

export interface ReaderBackOrigin {
  readonly path: PortalRoute;
  readonly search: string;
  readonly label: string;
}

function isStaticRoute(path: string): path is StaticPortalRoute {
  return Object.hasOwn(destinations, path);
}

export type OriginQuery = Pick<URLSearchParams, "getAll">;
export type OriginCandidate = string | null;
export type ReaderBackHref = PortalRoute | `${PortalRoute}?${string}`;

export function requestedOrigin(query: OriginQuery): OriginCandidate {
  const origins = query.getAll("from");
  return origins.length === 1 ? (origins[0] ?? null) : null;
}

export function resolveReaderBackOrigin(
  rawFrom: OriginCandidate,
  fallback: "/library" | "/highlights" = "/library",
): ReaderBackOrigin {
  const safe = { path: fallback, label: destinations[fallback], search: "" };
  if (!rawFrom || internalPath(rawFrom) !== rawFrom) return safe;
  const parsed = URL.parse(rawFrom, "https://almetia.local");
  if (
    !parsed ||
    parsed.origin !== "https://almetia.local" ||
    parsed.searchParams.has("edit") ||
    parsed.searchParams.has("save")
  )
    return safe;
  const { pathname, search } = parsed;
  if (isStaticRoute(pathname))
    return { path: pathname, search, label: destinations[pathname] };
  const [, group, id, rest] = pathname.split("/");
  if (id && rest === undefined) {
    if (group === "projects")
      return { path: `/projects/${id}`, search, label: "Back to Project" };
    if (group === "notes")
      return { path: `/notes/${id}`, search, label: "Back to Note" };
  }
  return safe;
}

export function backHref({ path, search }: ReaderBackOrigin): ReaderBackHref {
  return search.length > 1 ? `${path}?${search.slice(1)}` : path;
}
