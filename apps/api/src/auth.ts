import { createHmac } from "node:crypto";
import type { readAuthEnv } from "@marketing/config";
import type { AuthStore } from "@marketing/db";
import express from "express";
import type { CookieOptions, Request, Response, Router } from "express";
import { hashPassword, newSessionToken, readCredentials, readSessionDigest, sessionCookie, verifyPassword } from "./auth-crypto.ts";
import { browserAccess, error, handleBodyError, jsonBody, requestId, unauthenticated } from "./http-security.ts";

export type AuthOptions = { config: NonNullable<ReturnType<typeof readAuthEnv>>; store: AuthStore };
const cookieOptions: CookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" };
const passwordWorkLimit = 2;
let activePasswordWork = 0;

function rateLimited(response: Response, retryAfter: number) {
  response.set("Retry-After", String(retryAfter));
  error(response, 429, "RATE_LIMITED", "Try again later.");
}

export function createAuthRouter({ config, store }: AuthOptions): Router {
  const router = express.Router({ caseSensitive: true, strict: true });
  const rateKey = Buffer.from(config.AUTH_RATE_LIMIT_KEY, "hex");

  router.use(browserAccess(config.AUTH_ORIGIN, "GET, POST"));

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

  router.use(handleBodyError);
  return router;
}
