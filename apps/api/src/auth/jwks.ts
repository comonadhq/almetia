import { createHash } from "node:crypto";
import type { SpaceDb } from "@almetia/db";
import { type SpacePlan, SpacePlanSchema } from "@almetia/schemas";
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  type JSONWebKeySet,
  jwtVerify,
} from "jose";

export const ALL_SCOPES = [
  "space:read",
  "space:write",
  "documents:read",
  "documents:write",
  "highlights:read",
  "highlights:write",
  "recall:read",
  "recall:write",
  "brain:read",
  "brain:write",
  "projects:read",
  "projects:write",
  "capture:read",
  "capture:write",
] as const;

export type ApiScope = (typeof ALL_SCOPES)[number];

export interface SpacePrincipal {
  readonly kind: "jwt" | "pat" | "oauth";
  readonly userId: string;
  readonly spaceId: string;
  readonly scopes: readonly ApiScope[];
  readonly plan: SpacePlan;
  readonly trialEndsAt: Date | null;
}

function toNullableDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

export type AuthFailure =
  | {
      readonly kind: "unauthorized";
      readonly status: 401;
      readonly message: string;
    }
  | {
      readonly kind: "unavailable";
      readonly status: 503;
      readonly message: string;
    };

export type AuthResult =
  | { readonly ok: true; readonly principal: SpacePrincipal }
  | { readonly ok: false; readonly failure: AuthFailure };

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface JwksResolverOptions {
  readonly jwksUrl: string;
  readonly refreshCooldownMs?: number;
  readonly fetchTimeoutMs?: number;
  readonly fetchFn?: FetchLike;
}

export function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function isApiScope(value: string): value is ApiScope {
  return (ALL_SCOPES as readonly string[]).includes(value);
}

function filterScopes(raw: readonly string[]): ApiScope[] {
  return raw.filter(isApiScope);
}

export class Es256JwksVerifier {
  private readonly jwksUrl: string;
  private readonly refreshCooldownMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly fetchFn: FetchLike;
  private cachedKeys: JSONWebKeySet | null = null;
  private lastFetchAt = 0;

  constructor(options: JwksResolverOptions) {
    this.jwksUrl = options.jwksUrl;
    this.refreshCooldownMs = options.refreshCooldownMs ?? 30_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 3_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async fetchJwks(force: boolean): Promise<JSONWebKeySet | null> {
    const now = Date.now();
    if (!force && this.cachedKeys !== null) {
      return this.cachedKeys;
    }
    if (
      force &&
      this.lastFetchAt > 0 &&
      now - this.lastFetchAt < this.refreshCooldownMs
    ) {
      return this.cachedKeys;
    }
    this.lastFetchAt = now;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    try {
      const resp = await this.fetchFn(this.jwksUrl, {
        signal: controller.signal,
      });
      if (!resp.ok) {
        return null;
      }
      const parsed: unknown = await resp.json();
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("keys" in parsed) ||
        !Array.isArray(parsed.keys)
      ) {
        return null;
      }
      this.cachedKeys = parsed as JSONWebKeySet;
      return this.cachedKeys;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async verify(
    token: string,
  ): Promise<
    | { readonly ok: true; readonly userId: string }
    | { readonly ok: false; readonly failure: AuthFailure }
  > {
    let header: { alg?: string; kid?: string };
    try {
      header = decodeProtectedHeader(token);
    } catch {
      return {
        ok: false,
        failure: {
          kind: "unauthorized",
          status: 401,
          message: "Malformed JWT header",
        },
      };
    }

    if (header.alg !== "ES256") {
      return {
        ok: false,
        failure: {
          kind: "unauthorized",
          status: 401,
          message: "Unsupported JWT algorithm",
        },
      };
    }

    const firstSet = await this.fetchJwks(false);
    if (firstSet === null) {
      return {
        ok: false,
        failure: {
          kind: "unavailable",
          status: 503,
          message: "JWKS unavailable",
        },
      };
    }

    const attemptVerify = async (
      jwks: JSONWebKeySet,
    ): Promise<string | null> => {
      try {
        const keySet = createLocalJWKSet(jwks);
        const { payload } = await jwtVerify(token, keySet, {
          algorithms: ["ES256"],
        });
        return typeof payload.sub === "string" && payload.sub.length > 0
          ? payload.sub
          : null;
      } catch {
        return null;
      }
    };

    const firstSub = await attemptVerify(firstSet);
    if (firstSub !== null) {
      return { ok: true, userId: firstSub };
    }

    const hasKid =
      typeof header.kid === "string" &&
      firstSet.keys.some((k) => k.kid === header.kid);
    if (!hasKid) {
      const refreshed = await this.fetchJwks(true);
      if (refreshed !== null && refreshed !== firstSet) {
        const secondSub = await attemptVerify(refreshed);
        if (secondSub !== null) {
          return { ok: true, userId: secondSub };
        }
      }
    }

    return {
      ok: false,
      failure: {
        kind: "unauthorized",
        status: 401,
        message: "Invalid or expired JWT",
      },
    };
  }
}

export interface PrincipalResolver {
  resolvePrincipal: (
    authorizationHeader: string | undefined,
  ) => Promise<AuthResult>;
}

export function createPrincipalResolver(
  spaceDb: SpaceDb,
  jwksVerifier: Es256JwksVerifier,
): PrincipalResolver {
  return {
    async resolvePrincipal(
      authorizationHeader: string | undefined,
    ): Promise<AuthResult> {
      if (
        authorizationHeader === undefined ||
        !authorizationHeader.startsWith("Bearer ")
      ) {
        return {
          ok: false,
          failure: {
            kind: "unauthorized",
            status: 401,
            message: "Missing bearer token",
          },
        };
      }
      const token = authorizationHeader.slice("Bearer ".length).trim();
      if (token.length === 0) {
        return {
          ok: false,
          failure: {
            kind: "unauthorized",
            status: 401,
            message: "Empty bearer token",
          },
        };
      }

      if (token.startsWith("alm_pat_")) {
        const hash = sha256Hex(token);
        const rows = await spaceDb.client<
          {
            space_id: string;
            owner_id: string;
            scopes: string[];
            plan: string;
            trial_ends_at: Date | string | null;
          }[]
        >`
          select t.space_id, s.owner_id, t.scopes, s.plan, s.trial_ends_at
          from private.api_tokens t
          join public.spaces s on s.id = t.space_id
          where t.token_hash = ${hash}
            and t.revoked_at is null
            and (t.expires_at is null or t.expires_at > now())
          limit 1
        `;
        const row = rows[0];
        if (row === undefined) {
          return {
            ok: false,
            failure: {
              kind: "unauthorized",
              status: 401,
              message: "Invalid or revoked PAT",
            },
          };
        }
        return {
          ok: true,
          principal: {
            kind: "pat",
            userId: row.owner_id,
            spaceId: row.space_id,
            scopes: filterScopes(row.scopes),
            plan: SpacePlanSchema.parse(row.plan),
            trialEndsAt: toNullableDate(row.trial_ends_at),
          },
        };
      }

      if (token.startsWith("alm_oat_")) {
        const hash = sha256Hex(token);
        const rows = await spaceDb.client<
          {
            space_id: string;
            user_id: string;
            scopes: string[];
            plan: string;
            trial_ends_at: Date | string | null;
          }[]
        >`
          select t.space_id, t.user_id, t.scopes, s.plan, s.trial_ends_at
          from private.oauth_tokens t
          join public.spaces s on s.id = t.space_id
          where t.token_hash = ${hash}
            and t.revoked_at is null
            and t.expires_at > now()
          limit 1
        `;
        const row = rows[0];
        if (row === undefined) {
          return {
            ok: false,
            failure: {
              kind: "unauthorized",
              status: 401,
              message: "Invalid or revoked OAuth token",
            },
          };
        }
        return {
          ok: true,
          principal: {
            kind: "oauth",
            userId: row.user_id,
            spaceId: row.space_id,
            scopes: filterScopes(row.scopes),
            plan: SpacePlanSchema.parse(row.plan),
            trialEndsAt: toNullableDate(row.trial_ends_at),
          },
        };
      }

      const verified = await jwksVerifier.verify(token);
      if (!verified.ok) {
        return verified;
      }

      const spaceRows = await spaceDb.client<
        { id: string; plan: string; trial_ends_at: Date | string | null }[]
      >`
        select id, plan, trial_ends_at
        from public.spaces
        where owner_id = ${verified.userId}
        limit 1
      `;
      const spaceRow = spaceRows[0];
      if (spaceRow === undefined) {
        return {
          ok: false,
          failure: {
            kind: "unauthorized",
            status: 401,
            message: "No Space found for user",
          },
        };
      }

      return {
        ok: true,
        principal: {
          kind: "jwt",
          userId: verified.userId,
          spaceId: spaceRow.id,
          scopes: [...ALL_SCOPES],
          plan: SpacePlanSchema.parse(spaceRow.plan),
          trialEndsAt: toNullableDate(spaceRow.trial_ends_at),
        },
      };
    },
  };
}

export type DoorScopeRequirement =
  ApiScope | { readonly anyOf: readonly ApiScope[] };

export function principalHasScope(
  principal: SpacePrincipal,
  required: ApiScope,
): boolean {
  return principal.scopes.includes(required);
}

/** Evaluates whether a principal satisfies a single scope or an `anyOf` scope set. */
export function principalSatisfiesDoorScope(
  principal: Pick<SpacePrincipal, "scopes">,
  requirement: DoorScopeRequirement,
): boolean {
  if (typeof requirement === "string") {
    return principal.scopes.includes(requirement);
  }
  return requirement.anyOf.some((scope) => principal.scopes.includes(scope));
}

export function formatDoorScopeRequirement(
  requirement: DoorScopeRequirement,
): string {
  if (typeof requirement === "string") {
    return requirement;
  }
  return `one of [${requirement.anyOf.join(", ")}]`;
}
