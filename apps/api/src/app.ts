import { randomUUID } from "node:crypto";
import { healthHeaders } from "@marketing/contracts";
import type { ApiError, HealthResponse } from "@marketing/contracts";
import express from "express";
import type { ErrorRequestHandler, Express } from "express";
import helmet from "helmet";
import { createAuthRouter } from "./auth.ts";
import type { AuthOptions } from "./auth.ts";
import { createTenantManagementRouter } from "./tenant-management.ts";
import type { TenantManagement } from "@marketing/db";
import type { TransactionalEmail } from "./transactional-email.ts";
import { createWebhookRouter } from "./webhooks.ts";
import type { WebhookOptions } from "./webhooks.ts";
import { createSyntheticOAuthRouter } from "./synthetic-oauth.ts";
import type { SyntheticOAuth } from "./synthetic-oauth.ts";

export function createApp(checkDatabase: () => Promise<boolean>, auth?: AuthOptions, management?: TenantManagement,
  email?: TransactionalEmail, webhooks?: WebhookOptions, oauth?: SyntheticOAuth): Express {
  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.enable("strict routing");
  app.enable("case sensitive routing");
  app.use(helmet());
  app.use((_request, response, next) => {
    response.set(healthHeaders).set("X-Request-Id", randomUUID());
    next();
  });

  app.get("/health/live", (_request, response) => {
    response.json({ service: "api", status: "ok" } satisfies HealthResponse);
  });

  let readiness: Promise<boolean> | undefined;
  app.get("/health/ready", async (_request, response) => {
    readiness ??= Promise.resolve().then(checkDatabase).catch(() => false).finally(() => { readiness = undefined; });
    const ready = await readiness;
    response.status(ready ? 200 : 503)
      .json({ service: "api", status: ready ? "ready" : "unavailable" } satisfies HealthResponse);
  });

  if (auth?.config.AUTH_TRUSTED_PROXIES) app.set("trust proxy", auth.config.AUTH_TRUSTED_PROXIES);
  app.use("/v1/webhooks", createWebhookRouter(webhooks ?? { providers: [], receive: async () => "unmapped" }));

  if (auth) {
    app.use("/v1/auth", createAuthRouter(auth, email));
    if (oauth && process.env.NODE_ENV === "test") app.use(createSyntheticOAuthRouter(auth, oauth));
    if (management) app.use("/v1", createTenantManagementRouter(auth, management, email));
  }

  app.use((_request, response) => {
    const requestId = response.get("X-Request-Id") ?? randomUUID();
    response.set("X-Request-Id", requestId).status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "Route not found.",
        requestId,
      },
    } satisfies ApiError);
  });

  const handleError: ErrorRequestHandler = (_error: unknown, _request, response, next) => {
    const requestId = response.get("X-Request-Id") ?? randomUUID();
    console.error(JSON.stringify({ service: "api", event: "request_error", requestId }));
    if (response.headersSent) {
      next(new Error("Request failed."));
      return;
    }
    response.set("X-Request-Id", requestId).status(500).json({
      error: { code: "INTERNAL_ERROR", message: "Request failed.", requestId },
    } satisfies ApiError);
  };
  app.use(handleError);

  return app;
}
