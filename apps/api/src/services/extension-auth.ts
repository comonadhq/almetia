import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SpaceDb } from "@almetia/db";
import {
  DEFAULT_EXTENSION_DEVICE_LABEL,
  EXTENSION_CODE_TTL_SECONDS,
  EXTENSION_TOKEN_SCOPES,
  EXTENSION_TOKEN_TTL_DAYS,
  type ExtensionAuthorizeInput,
  type ExtensionAuthorizeResult,
  type ExtensionInspectInput,
  type ExtensionInspectResult,
  type ExtensionTokenExchangeInput,
  type ExtensionTokenExchangeSuccess,
  isAllowedExtensionRedirect,
  isSpaceEntitled,
  SpacePlanSchema,
} from "@almetia/schemas";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type SpacePrincipal, sha256Hex } from "../auth/jwks";

export interface ExtensionAuthDeps {
  readonly redirectAllowlist?: readonly string[] | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export type ExchangeExtensionCodeOutcome =
  | { readonly kind: "ok"; readonly value: ExtensionTokenExchangeSuccess }
  | { readonly kind: "invalid_grant" }
  | { readonly kind: "payment_required" };

const LockedAuthCodeRowSchema = z.object({
  code_hash: z.string(),
  space_id: z.string(),
  user_id: z.string(),
  redirect_uri: z.string(),
  device_label: z.string(),
  code_challenge: z.string(),
  expires_at: z.string(),
  consumed_at: z.string().nullable(),
  minted_token_id: z.string().nullable(),
});

const LockedSpaceRowSchema = z.object({
  id: z.string(),
  plan: SpacePlanSchema,
  trial_ends_at: z.string().nullable(),
});

const LookupSpaceIdRowSchema = z.object({
  space_id: z.string(),
});

const InsertedTokenRowSchema = z.object({
  id: z.string(),
});

function requireInteractiveOwnerJwt(principal: SpacePrincipal): void {
  if (principal.kind !== "jwt" || principal.grantId !== undefined) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only interactive owner sessions may connect browser extensions",
    });
  }
}

function constantTimeEqualsUtf8(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

/** Validates extension redirect allowlist and Space status for `/extension/connect` before consent or Deny. */
export function inspectExtensionConnect(
  principal: SpacePrincipal,
  input: ExtensionInspectInput,
  deps?: ExtensionAuthDeps,
): ExtensionInspectResult {
  requireInteractiveOwnerJwt(principal);
  const allowlist = deps?.redirectAllowlist ?? [];
  const nowMs = (deps?.nowMs ?? Date.now)();
  const allowed = isAllowedExtensionRedirect(input.redirectUri, allowlist);
  const spaceLapsed = !isSpaceEntitled(
    { plan: principal.plan, trialEndsAt: principal.trialEndsAt },
    nowMs,
  );
  return {
    allowed,
    browser: input.browser,
    redirectUri: input.redirectUri,
    deviceLabel: input.deviceLabel ?? DEFAULT_EXTENSION_DEVICE_LABEL,
    scopes: [...EXTENSION_TOKEN_SCOPES],
    expiresInDays: EXTENSION_TOKEN_TTL_DAYS,
    spaceLapsed,
  };
}

/** Mints a 120 s hashed S256 PKCE extension authorization code for an allowlisted redirect URI. */
export async function authorizeExtensionConnect(
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  input: ExtensionAuthorizeInput,
  deps?: ExtensionAuthDeps,
): Promise<ExtensionAuthorizeResult> {
  requireInteractiveOwnerJwt(principal);
  const allowlist = deps?.redirectAllowlist ?? [];
  if (!isAllowedExtensionRedirect(input.redirectUri, allowlist)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Redirect URI is not allowed",
    });
  }

  const nowMs = (deps?.nowMs ?? Date.now)();
  const createdAtIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(
    nowMs + EXTENSION_CODE_TTL_SECONDS * 1000,
  ).toISOString();
  const rawCode = `alm_ext_${randomBytes(24).toString("base64url")}`;
  const codeHash = sha256Hex(rawCode);

  await spaceDb.db.transaction(async (tx) => {
    await tx.execute(sql`
      select private.purge_expired_extension_auth_codes(
        interval '1 hour',
        ${createdAtIso}::timestamptz
      )
    `);
    await tx.execute(sql`
      insert into private.extension_auth_codes (
        code_hash,
        space_id,
        user_id,
        browser,
        redirect_uri,
        device_label,
        code_challenge,
        code_challenge_method,
        created_at,
        expires_at
      ) values (
        ${codeHash},
        ${principal.spaceId}::uuid,
        ${principal.userId}::uuid,
        ${input.browser},
        ${input.redirectUri},
        ${input.deviceLabel},
        ${input.codeChallenge},
        ${input.codeChallengeMethod},
        ${createdAtIso}::timestamptz,
        ${expiresAtIso}::timestamptz
      )
    `);
  });

  const redirectUrl = new URL(input.redirectUri);
  redirectUrl.searchParams.set("code", rawCode);
  redirectUrl.searchParams.set("state", input.state);
  return {
    redirectTo: redirectUrl.toString(),
    expiresAt: expiresAtIso,
  };
}

/** Atomically verifies and consumes an extension PKCE code, burning mismatches and revoking PATs on replay. */
export async function exchangeExtensionCode(
  spaceDb: SpaceDb,
  input: ExtensionTokenExchangeInput,
  deps?: ExtensionAuthDeps,
): Promise<ExchangeExtensionCodeOutcome> {
  const allowlist = deps?.redirectAllowlist ?? [];
  const nowMs = (deps?.nowMs ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const codeHash = sha256Hex(input.code);
  const derivedChallenge = createHash("sha256")
    .update(input.codeVerifier, "utf8")
    .digest("base64url");
  const rawToken = `alm_pat_${randomBytes(24).toString("hex")}`;
  const tokenHash = sha256Hex(rawToken);
  const tokenExpiresAtIso = new Date(
    nowMs + EXTENSION_TOKEN_TTL_DAYS * 86_400_000,
  ).toISOString();

  return spaceDb.db.transaction(async (tx) => {
    const rawLookup = await tx.execute(sql`
      select space_id::text as space_id
      from private.extension_auth_codes
      where code_hash = ${codeHash}
      limit 1
    `);
    const lookupRow = z
      .array(LookupSpaceIdRowSchema)
      .parse(Array.from(rawLookup))[0];
    if (lookupRow === undefined) {
      return { kind: "invalid_grant" };
    }

    const rawSpace = await tx.execute(sql`
      select
        id::text as id,
        plan,
        to_char(trial_ends_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as trial_ends_at
      from public.spaces
      where id = ${lookupRow.space_id}::uuid
      for key share
    `);
    const spaceRow = z
      .array(LockedSpaceRowSchema)
      .parse(Array.from(rawSpace))[0];
    if (spaceRow === undefined) {
      return { kind: "invalid_grant" };
    }

    const rawLocked = await tx.execute(sql`
      select
        code_hash,
        space_id::text as space_id,
        user_id::text as user_id,
        redirect_uri,
        device_label,
        code_challenge,
        to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as expires_at,
        to_char(consumed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as consumed_at,
        minted_token_id::text as minted_token_id
      from private.extension_auth_codes
      where code_hash = ${codeHash}
      for update
    `);
    const codeRow = z
      .array(LockedAuthCodeRowSchema)
      .parse(Array.from(rawLocked))[0];
    if (codeRow === undefined) {
      return { kind: "invalid_grant" };
    }

    if (codeRow.consumed_at !== null) {
      if (codeRow.minted_token_id !== null) {
        await tx.execute(sql`
          update private.api_tokens
             set revoked_at = ${nowIso}::timestamptz
           where space_id = ${codeRow.space_id}::uuid
             and id = ${codeRow.minted_token_id}::uuid
             and revoked_at is null
        `);
      }
      return { kind: "invalid_grant" };
    }

    const burnCode = async () => {
      await tx.execute(sql`
        update private.extension_auth_codes
           set consumed_at = ${nowIso}::timestamptz
         where code_hash = ${codeHash}
           and consumed_at is null
      `);
    };

    if (Date.parse(codeRow.expires_at) <= nowMs) {
      await burnCode();
      return { kind: "invalid_grant" };
    }

    const redirectAllowed =
      isAllowedExtensionRedirect(input.redirectUri, allowlist) &&
      codeRow.redirect_uri === input.redirectUri;
    const verifierMatches = constantTimeEqualsUtf8(
      codeRow.code_challenge,
      derivedChallenge,
    );
    if (!redirectAllowed || !verifierMatches) {
      await burnCode();
      return { kind: "invalid_grant" };
    }

    if (
      !isSpaceEntitled(
        {
          plan: spaceRow.plan,
          trialEndsAt:
            spaceRow.trial_ends_at !== null
              ? new Date(spaceRow.trial_ends_at)
              : null,
        },
        nowMs,
      )
    ) {
      await burnCode();
      return { kind: "payment_required" };
    }

    const scopes = [...EXTENSION_TOKEN_SCOPES];
    const rawTokenRow = await tx.execute(sql`
      insert into private.api_tokens (
        space_id,
        name,
        token_hash,
        scopes,
        expires_at
      ) values (
        ${codeRow.space_id}::uuid,
        ${codeRow.device_label},
        ${tokenHash},
        ${sql.param(scopes)}::text[],
        ${tokenExpiresAtIso}::timestamptz
      )
      returning id::text as id
    `);
    const insertedTokens = z
      .array(InsertedTokenRowSchema)
      .parse(Array.from(rawTokenRow));
    const minted = insertedTokens[0];
    if (minted === undefined) {
      throw new Error("Failed to mint extension PAT");
    }

    await tx.execute(sql`
      update private.extension_auth_codes
         set consumed_at = ${nowIso}::timestamptz,
             minted_token_id = ${minted.id}::uuid
       where code_hash = ${codeHash}
         and consumed_at is null
    `);

    return {
      kind: "ok",
      value: {
        token: rawToken,
        tokenId: minted.id,
        expiresAt: tokenExpiresAtIso,
        scopes,
      },
    };
  });
}
