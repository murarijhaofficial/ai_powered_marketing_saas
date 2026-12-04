import { createHmac } from "node:crypto";
import type { readAuthEnv } from "@marketing/config";
import { databaseError } from "@marketing/db";
import type { AuthStore } from "@marketing/db";
import express from "express";
import type { CookieOptions, ErrorRequestHandler, Request, Response, Router } from "express";
import {
  hashPassword, newOpaqueToken, newSessionToken, readCredentials, readEmail, readPassword,
  readSessionDigest, readTokenDigest, sessionCookie, verifyPassword,
} from "./auth-crypto.ts";
import { browserAccess, error, handleBodyError, jsonBody, requestId, unauthenticated } from "./http-security.ts";
import { readField } from "./tenant-input.ts";
import type { TransactionalEmail } from "./transactional-email.ts";

export type AuthOptions = { config: NonNullable<ReturnType<typeof readAuthEnv>>; store: AuthStore };
const cookieOptions: CookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" };
const passwordWorkLimit = 2;
let activePasswordWork = 0;

function rateLimited(response: Response, retryAfter: number) {
  response.set("Retry-After", String(retryAfter));
  error(response, 429, "RATE_LIMITED", "Try again later.");
}

export function readPasswordReset(body: unknown) {
  if (!body || typeof body !== "object" || Object.keys(body).length !== 2 ||
      !("password" in body) || !("token" in body)) return null;
  const password = readPassword(body.password, true);
  const token = readTokenDigest(body.token);
  return password && token ? { password, token } : null;
}

export function createAuthRouter({ config, store }: AuthOptions, delivery?: TransactionalEmail): Router {
  const router = express.Router({ caseSensitive: true, strict: true });
  const rateKey = Buffer.from(config.AUTH_RATE_LIMIT_KEY, "hex");

  router.use(browserAccess(config.AUTH_ORIGIN, "GET, POST"));

  function attempt(request: Request, action: string, subject: string, ceiling?: number) {
    const address = request.ip ?? request.socket.remoteAddress ?? "unknown";
    const limitKey = (bucket: string) => createHmac("sha256", rateKey).update(`${action}:${bucket}`).digest("hex");
    const keys = [limitKey(`ip:${address}`), limitKey(subject)] as const;
    return ceiling === undefined ? store.allowAttempt(...keys) : store.allowAttempt(...keys, ceiling);
  }

  function credentialsHandler(action: "register" | "login") {
    return async (request: Request, response: Response) => {
      const credentials = readCredentials(request.body, action === "register");
      if (!credentials || !request.is("application/json")) {
        error(response, 400, "INVALID_REQUEST", "Provide a valid email and password.");
        return;
      }
      const { email, password } = credentials;
      if (!await attempt(request, action, `email:${email}`)) {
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

  function issueAction(type: "verify-email" | "reset-password") {
    return async (request: Request, response: Response) => {
      const verification = type === "verify-email";
      const session = verification ? readSessionDigest(request.headers.cookie) : null;
      const email = verification ? null : readEmail(readField(request.body, "email"));
      if (verification && !session) return unauthenticated(response);
      if (!verification && (!email || !request.is("application/json"))) {
        return error(response, 400, "INVALID_REQUEST", "Provide a valid email.");
      }
      if (!await attempt(request, type + ":request", session ? `session:${session}` : `email:${email}`, 5)) {
        return rateLimited(response, 900);
      }
      if (!delivery) return error(response, 503, "SERVICE_UNAVAILABLE", "Email delivery is unavailable.");
      const id = requestId(response);
      const secret = newOpaqueToken();
      const recipient = await store.issueAccountAction(type, session, email, secret.digest, id);
      response.status(202).json({ status: "accepted" });
      if (recipient) {
        // A delivery failure or provider latency must not change the account request's response.
        void Promise.resolve().then(() => delivery.deliver({ type, ...recipient, token: secret.token })).catch(() => {
          console.error(JSON.stringify({ service: "api", event: "auth_email_delivery_failed", requestId: id }));
        });
      }
    };
  }

  router.post("/verification/request", issueAction("verify-email"));
  router.post("/forgot-password", jsonBody, issueAction("reset-password"));
  router.post("/verify-email", jsonBody, async (request, response) => {
    const session = readSessionDigest(request.headers.cookie);
    if (!session) return unauthenticated(response);
    const token = readTokenDigest(readField(request.body, "token"));
    if (!token || !request.is("application/json")) return error(response, 400, "INVALID_REQUEST", "Provide a valid token.");
    if (!await attempt(request, "verification:redeem", `session:${session}`)) return rateLimited(response, 900);
    if (!await store.redeemAccountAction("verify-email", session, token, null, requestId(response))) {
      return error(response, 404, "NOT_FOUND", "Verification unavailable.");
    }
    response.status(204).end();
  });

  router.post("/reset-password", jsonBody, async (request, response) => {
    const input = readPasswordReset(request.body);
    if (!input || !request.is("application/json")) return error(response, 400, "INVALID_REQUEST", "Provide a valid token and password.");
    if (!await attempt(request, "password-reset:redeem", `token:${input.token}`)) return rateLimited(response, 900);
    const unavailable = () => error(response, 404, "NOT_FOUND", "Password reset unavailable.");
    if (!await store.canReset(input.token)) return unavailable();
    if (activePasswordWork >= passwordWorkLimit) return rateLimited(response, 1);
    activePasswordWork++;
    try {
      const hash = await hashPassword(input.password);
      if (!await store.redeemAccountAction("reset-password", null, input.token, hash, requestId(response))) return unavailable();
      response.clearCookie(sessionCookie, cookieOptions).status(204).end();
    } finally {
      activePasswordWork--;
    }
  });

  const handleAccountError: ErrorRequestHandler = (cause: unknown, _request, response, next) => {
    const { category } = databaseError(cause);
    if (category === "unauthenticated") return unauthenticated(response);
    if (["schema_version", "connection", "timeout", "conflict", "unavailable"].includes(category)) {
      response.set("Retry-After", "2");
      return error(response, 503, "SERVICE_UNAVAILABLE", "The service is unavailable. Try again shortly.");
    }
    next(cause);
  };
  router.use(handleBodyError, handleAccountError);
  return router;
}
