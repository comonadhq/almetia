import { randomUUID } from "node:crypto";
import type { SpaceDb } from "@almetia/db";
import type { AiService } from "@almetia/domain-ai";
import type { JobTransport } from "@almetia/jobs";
import {
  CORRELATION_ID_HEADER,
  type DoorVia,
  logError,
  runWithRequestContext,
} from "@almetia/logger";
import { isAllowedExtensionCorsOrigin } from "@almetia/schemas";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { Layer } from "effect";
import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  createPrincipalResolver,
  Es256JwksVerifier,
  type JwksResolverOptions,
} from "./auth/jwks";
import { createMcpApp } from "./mcp/server";
import { createOAuthApps } from "./oauth/router";
import { createInMemoryRateLimiter, type RateLimitOptions } from "./rate-limit";
import { createRestApp } from "./rest/router";
import { type BillingDeps, cancelStripePlan } from "./services/billing";
import type { DigestDeps } from "./services/digests";
import type { SpaceDeleteDeps } from "./services/export";
import type { ExtensionAuthDeps } from "./services/extension-auth";
import type { FeedFetcherFn } from "./services/feeds";
import type { MediaStorageDeps } from "./services/media";
import type { TelegramDeps } from "./services/telegram";
import { appRouter, type AppRouter } from "./trpc/router";
import {
  createInboundWebhookApp,
  type DownloadAttachmentBytesFn,
  type FetchEmailAttachmentsFn,
  type FetchReceivedEmailFn,
} from "./webhooks/resend-inbound";
import { createStripeWebhookApp } from "./webhooks/stripe";
import { createTelegramWebhookApp } from "./webhooks/telegram";

export interface CreateApiAppOptions {
  readonly spaceDb: SpaceDb;
  readonly jwks: JwksResolverOptions;
  readonly issuerBaseUrl?: string;
  readonly portalBaseUrl?: string;
  readonly aiLayer?: Layer.Layer<AiService>;
  readonly jobTransport: JobTransport;
  readonly rateLimit?: RateLimitOptions;
  readonly router?: AppRouter;
  readonly corsOrigins?: string[];
  readonly resendWebhookSecret?: string;
  readonly resendApiKey?: string;
  readonly fetchReceivedEmail?: FetchReceivedEmailFn;
  readonly fetchEmailAttachments?: FetchEmailAttachmentsFn;
  readonly downloadAttachmentBytes?: DownloadAttachmentBytesFn;
  readonly spaceDelete?: SpaceDeleteDeps;
  readonly billing?: BillingDeps;
  readonly digests?: DigestDeps;
  readonly feedFetcher?: FeedFetcherFn;
  readonly telegram?: TelegramDeps;
  readonly media?: MediaStorageDeps;
  readonly extensionAuth?: ExtensionAuthDeps;
  readonly extensionTokenRateLimit?: RateLimitOptions;
}

function viaForPath(pathname: string): DoorVia | null {
  if (pathname.startsWith("/trpc")) return "portal";
  if (pathname.startsWith("/v1")) return "rest";
  if (pathname.startsWith("/mcp")) return "mcp";
  return null;
}

export function createApiApp(options: CreateApiAppOptions): Hono {
  const app = new Hono();
  const router = options.router ?? appRouter;
  const jobTransport = options.jobTransport;
  const issuerBaseUrl = (
    options.issuerBaseUrl ?? "http://localhost:3602"
  ).replace(/\/+$/, "");
  const portalBaseUrl = options.portalBaseUrl ?? "http://localhost:3601";
  const jwksVerifier = new Es256JwksVerifier(options.jwks);
  const resolver = createPrincipalResolver(options.spaceDb, jwksVerifier);

  const portalCorsOrigins = options.corsOrigins ?? ["http://localhost:3601"];
  const extensionRedirectAllowlist =
    options.extensionAuth?.redirectAllowlist ?? [];
  const allowedCorsHeaders = [
    "Authorization",
    "Content-Type",
    CORRELATION_ID_HEADER,
    "Mcp-Session-Id",
    "trpc-accept",
  ];
  const allowedCorsMethods = [
    "GET",
    "POST",
    "PATCH",
    "PUT",
    "DELETE",
    "OPTIONS",
  ];

  const portalCors = cors({
    origin: portalCorsOrigins,
    allowHeaders: allowedCorsHeaders,
    allowMethods: allowedCorsMethods,
    credentials: true,
  });

  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (
      origin !== undefined &&
      !portalCorsOrigins.includes(origin) &&
      c.req.path.startsWith("/v1/") &&
      isAllowedExtensionCorsOrigin(origin, extensionRedirectAllowlist)
    ) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Headers", allowedCorsHeaders.join(", "));
      c.header("Access-Control-Allow-Methods", allowedCorsMethods.join(", "));
      if (c.req.method === "OPTIONS") {
        return c.body(null, 204);
      }
      await next();
      return;
    }
    if (origin !== undefined && portalCorsOrigins.includes(origin)) {
      return portalCors(c, next);
    }
    await next();
  });

  app.use("*", async (c, next) => {
    const correlationId = c.req.header(CORRELATION_ID_HEADER) ?? randomUUID();
    c.header(CORRELATION_ID_HEADER, correlationId);
    const via = viaForPath(c.req.path);
    if (via === null) {
      await next();
      return;
    }
    await runWithRequestContext({ correlationId, via }, () => next());
  });

  const extensionTokenRateLimiter = createInMemoryRateLimiter(
    options.extensionTokenRateLimit ?? { windowMs: 60_000, maxRequests: 20 },
  );
  app.post("/v1/extension/token", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    return extensionTokenRateLimiter(c, next);
  });

  const rateLimiter = createInMemoryRateLimiter(
    options.rateLimit ?? { windowMs: 60_000, maxRequests: 120 },
  );
  app.use("/trpc/*", rateLimiter);
  app.use("/v1/*", rateLimiter);
  app.use("/mcp", rateLimiter);
  app.use("/mcp/*", rateLimiter);

  app.get("/health", (c) => c.json({ service: "almetia-api", status: "ok" }));

  const effectiveSpaceDeleteDeps: SpaceDeleteDeps = {
    ...options.spaceDelete,
    cancelStripeSubscription:
      options.spaceDelete?.cancelStripeSubscription ??
      ((input) => cancelStripePlan(options.spaceDb, input, options.billing)),
  };

  const effectiveTelegramDeps: TelegramDeps | undefined =
    options.telegram !== undefined || options.billing?.nowMs !== undefined
      ? {
          ...options.telegram,
          nowMs: options.telegram?.nowMs ?? options.billing?.nowMs,
        }
      : undefined;

  const effectiveDigestDeps: DigestDeps = {
    ...options.digests,
    resendApiKey: options.digests?.resendApiKey ?? options.resendApiKey,
    telegramBotToken:
      options.digests?.telegramBotToken ?? options.telegram?.botToken,
    appBaseUrl: options.digests?.appBaseUrl ?? portalBaseUrl,
    nowMs: options.digests?.nowMs ?? options.billing?.nowMs,
  };

  const effectiveMediaDeps: MediaStorageDeps = {
    ...options.media,
    supabaseUrl: options.media?.supabaseUrl ?? options.spaceDelete?.supabaseUrl,
    supabaseServiceRoleKey:
      options.media?.supabaseServiceRoleKey ??
      options.spaceDelete?.supabaseServiceRoleKey,
    nowMs: options.media?.nowMs ?? options.billing?.nowMs,
  };

  const effectiveExtensionAuthDeps: ExtensionAuthDeps = {
    redirectAllowlist: extensionRedirectAllowlist,
    nowMs: options.extensionAuth?.nowMs ?? options.billing?.nowMs,
  };

  const webhookApp = createInboundWebhookApp(options.spaceDb, {
    webhookSecret: options.resendWebhookSecret,
    resendApiKey: options.resendApiKey,
    fetchReceivedEmail: options.fetchReceivedEmail,
    fetchEmailAttachments: options.fetchEmailAttachments,
    downloadAttachmentBytes: options.downloadAttachmentBytes,
    jobTransport,
    nowMs: options.billing?.nowMs,
  });
  const stripeWebhookApp = createStripeWebhookApp(options.spaceDb, {
    webhookSecret: options.billing?.webhookSecret,
    nowMs: options.billing?.nowMs,
    billing: options.billing,
  });
  webhookApp.route("/", stripeWebhookApp);
  const telegramWebhookApp = createTelegramWebhookApp(
    options.spaceDb,
    jobTransport,
    effectiveTelegramDeps,
  );
  webhookApp.route("/", telegramWebhookApp);
  app.route("/webhooks", webhookApp);

  const { wellKnownApp, oauthApp } = createOAuthApps(
    options.spaceDb,
    resolver,
    issuerBaseUrl,
    portalBaseUrl,
    options.billing?.nowMs,
  );
  app.route("/.well-known", wellKnownApp);
  app.route("/oauth", oauthApp);

  const restApp = createRestApp(
    router,
    options.spaceDb,
    jobTransport,
    resolver,
    effectiveSpaceDeleteDeps,
    options.billing,
    issuerBaseUrl,
    options.feedFetcher,
    effectiveTelegramDeps,
    effectiveDigestDeps,
    effectiveMediaDeps,
    effectiveExtensionAuthDeps,
    portalBaseUrl,
    options.aiLayer,
  );
  app.route("/v1", restApp);

  const mcpApp = createMcpApp(
    router,
    options.spaceDb,
    jobTransport,
    resolver,
    effectiveSpaceDeleteDeps,
    options.billing,
    issuerBaseUrl,
    options.feedFetcher,
    effectiveTelegramDeps,
    effectiveDigestDeps,
    effectiveMediaDeps,
    portalBaseUrl,
    options.aiLayer,
  );
  app.route("/mcp", mcpApp);

  app.all("/trpc/*", async (c) => {
    const correlationId =
      c.res.headers.get(CORRELATION_ID_HEADER) ?? randomUUID();
    const auth = await resolver.resolvePrincipal(c.req.header("authorization"));
    return fetchRequestHandler({
      endpoint: "/trpc",
      req: c.req.raw,
      router,
      createContext: () => ({
        spaceDb: options.spaceDb,
        jobTransport,
        principal: auth.ok ? auth.principal : null,
        ...(auth.ok
          ? {}
          : {
              authFailureStatus: auth.failure.status,
              authFailureMessage: auth.failure.message,
            }),
        correlationId,
        spaceDeleteDeps: effectiveSpaceDeleteDeps,
        billingDeps: options.billing,
        digestDeps: effectiveDigestDeps,
        feedFetcher: options.feedFetcher,
        telegramDeps: effectiveTelegramDeps,
        mediaDeps: effectiveMediaDeps,
        extensionAuthDeps: effectiveExtensionAuthDeps,
        oauthResource: `${issuerBaseUrl}/mcp`,
        portalBaseUrl,
        aiLayer: options.aiLayer,
        nowMs: options.billing?.nowMs,
      }),
      onError: ({ error, path }) => {
        if (error.code === "INTERNAL_SERVER_ERROR") {
          logError("trpc.unhandled", {
            correlationId,
            path: path ?? "unknown",
            error: error.message,
          });
        }
      },
    });
  });

  app.onError((err, c) => {
    const correlationId = c.res.headers.get(CORRELATION_ID_HEADER) ?? "unknown";
    logError("api.unhandled_error", { correlationId, error: err.message });
    return c.json(
      {
        error: "internal_error",
        message: "Internal server error",
        correlationId,
      },
      500,
    );
  });

  return app;
}
