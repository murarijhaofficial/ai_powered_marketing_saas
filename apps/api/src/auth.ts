import { createHmac } from "node:crypto";
import type { readAuthEnv } from "@marketing/config";
import type { ApiError } from "@marketing/contracts";
import type { AuthStore } from "@marketing/db";
import express from "express";
import type { CookieOptions, ErrorRequestHandler, Request, Response, Router } from "express";
import { hashPassword, newSessionToken, readCredentials, readSessionDigest, sessionCookie, verifyPassword } from "./auth-crypto.ts";

export type AuthOptions = { config: NonNullable<ReturnType<typeof readAuthEnv>>; store: AuthStore };
const cookieOptions: CookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" };
const csrfHeader = "X-CSRF-Protection";
const jsonBody = express.json({ limit: "4kb", inflate: false });
const passwordWorkLimit = 2;
let activePasswordWork = 0;

function requestId(response: Response) {
  return response.get("X-Request-Id")!;
}

function error(response: Response, status: number, code: ApiError["error"]["code"], message: string) {
  response.status(status).json({ error: { code, message, requestId: requestId(response) } } satisfies ApiError);
}

function unauthenticated(response: Response) {
  error(response, 401, "UNAUTHENTICATED", "Sign in to continue.");
}

function rateLimited(response: Response, retryAfter: number) {
  response.set("Retry-After", String(retryAfter));
  error(response, 429, "RATE_LIMITED", "Try again later.");
}

export function createAuthRouter({ config, store }: AuthOptions): Router {
  const router = express.Router({ caseSensitive: true, strict: true });
  const rateKey = Buffer.from(config.AUTH_RATE_LIMIT_KEY, "hex");

  router.use((request, response, next) => {
    const origin = request.get("Origin");
    response.vary("Origin");
    if (origin === config.AUTH_ORIGIN) {
      response.set("Access-Control-Allow-Origin", origin).set("Access-Control-Allow-Credentials", "true")
        .set("Access-Control-Expose-Headers", "Retry-After, X-Request-Id");
    }
    if ((origin !== undefined && origin !== config.AUTH_ORIGIN) ||
        (request.method === "POST" && (origin !== config.AUTH_ORIGIN || request.get(csrfHeader) !== "1"))) {
      error(response, 403, "CSRF_REJECTED", "Request origin or CSRF check failed.");
      return;
    }
    if (request.method === "OPTIONS") {
      if (origin !== config.AUTH_ORIGIN) {
        error(response, 403, "CSRF_REJECTED", "Request origin or CSRF check failed.");
        return;
      }
      response.set("Access-Control-Allow-Methods", "GET, POST")
        .set("Access-Control-Allow-Headers", `Content-Type, ${csrfHeader}`).status(204).end();
      return;
    }
    next();
  });

  function credentialsHandler(action: "register" | "login") {
    return async (request: Request, response: Response) => {
      const credentials = readCredentials(request.body, action === "register");
      if (!credentials || !request.is("application/json")) {
        error(response, 400, "INVALID_REQUEST", "Provide a valid email and password.");
        return;
      }
      const { email, password } = credentials;
      const limitKey = (subject: string) => createHmac("sha256", rateKey).update(`${action}:${subject}`).digest("hex");
      if (!await store.allowAttempt(limitKey(`ip:${request.ip ?? request.socket.remoteAddress ?? "unknown"}`),
        limitKey(`email:${email}`))) {
        rateLimited(response, 900);
        return;
      }
      if (activePasswordWork >= passwordWorkLimit) {
        rateLimited(response, 1);
        return;
      }
      activePasswordWork++;
      try {
        if (action === "register") {
          await store.register(email, await hashPassword(password), requestId(response));
          response.status(202).json({ status: "accepted" });
          return;
        }
        const hash = await store.credential(email);
        const verified = await verifyPassword(password, hash);
        const session = newSessionToken();
        const expiry = await store.login(email, verified ? hash : null, readSessionDigest(request.headers.cookie),
          session.digest, requestId(response));
        if (!expiry) {
          error(response, 401, "INVALID_CREDENTIALS", "Invalid email or password.");
          return;
        }
        response.cookie(sessionCookie, session.token, { ...cookieOptions, expires: expiry }).status(204).end();
      } finally {
        activePasswordWork--;
      }
    };
  }

  router.post("/register", jsonBody, credentialsHandler("register"));
  router.post("/login", jsonBody, credentialsHandler("login"));
  router.get("/session", async (request, response) => {
    const digest = readSessionDigest(request.headers.cookie);
    const actorId = digest && await store.actor(digest);
    if (actorId) response.json({ actorId });
    else unauthenticated(response);
  });
  router.post("/rotate", async (request, response) => {
    const digest = readSessionDigest(request.headers.cookie);
    const session = newSessionToken();
    const expiry = digest && await store.changeSession(digest, session.digest, false, requestId(response));
    if (expiry) response.cookie(sessionCookie, session.token, { ...cookieOptions, expires: expiry }).status(204).end();
    else unauthenticated(response);
  });
  router.post("/logout", async (request, response) => {
    const digest = readSessionDigest(request.headers.cookie);
    if (digest) await store.changeSession(digest, null, false, requestId(response));
    response.clearCookie(sessionCookie, cookieOptions).status(204).end();
  });
  router.post("/logout-all", async (request, response) => {
    const digest = readSessionDigest(request.headers.cookie);
    if (digest && await store.changeSession(digest, null, true, requestId(response))) {
      response.clearCookie(sessionCookie, cookieOptions).status(204).end();
    } else unauthenticated(response);
  });

  const handleBodyError: ErrorRequestHandler = (failure: unknown, _request, response, next) => {
    if (failure && typeof failure === "object" && "type" in failure &&
        ["entity.parse.failed", "entity.too.large", "encoding.unsupported", "charset.unsupported",
          "request.size.invalid"].includes(String(failure.type))) {
      error(response, 400, "INVALID_REQUEST", "Provide a valid JSON request.");
      return;
    }
    next(failure);
  };
  router.use(handleBodyError);
  return router;
}
