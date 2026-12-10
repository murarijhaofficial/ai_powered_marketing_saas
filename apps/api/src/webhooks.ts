import { performance } from "node:perf_hooks";
import type { VerifiedWebhook } from "@marketing/contracts";
import type { WebhookDisposition } from "@marketing/db";
import express from "express";
import type { ErrorRequestHandler, RequestHandler, Router } from "express";
import { rateLimitAddress, requestId } from "./http-security.ts";
import type { WebhookAdapter } from "./webhook-adapters.ts";

type Outcome = "received" | "verified" | "signature_failed" | "unmapped" | "accepted" | "duplicate" |
  "conflict" | "challenge" | "unavailable" | "timed_out" | "rate_limited" | "rejected";
type Observe = (data: { provider: string; outcome: Outcome; requestId: string; durationMs: number }) => void;

export type WebhookOptions = {
  providers: readonly WebhookAdapter[];
  receive: (event: VerifiedWebhook, correlation: string, signal: AbortSignal) => Promise<WebhookDisposition>;
  observe?: Observe;
  timeoutMs?: number;
  takeRate?: (provider: string, source: string) => Promise<{ allowed: boolean; retryAfter: number }>;
};

const raw = express.raw({ type: () => true, limit: "4kb", inflate: false });
const jsonContentType = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

export function createWebhookRouter({ providers, receive, observe, takeRate, timeoutMs = 5_000 }: WebhookOptions): Router {
  const router = express.Router({ caseSensitive: true, strict: true });
  const registered = new Map(providers.map((adapter) => [adapter.id, adapter]));
  if (registered.size !== providers.length || providers.some(({ id }) => !/^[a-z][a-z0-9_-]{0,31}$/.test(id))) {
    throw new Error("Invalid webhook provider registration.");
  }
  const buckets = new Map<string, number>();
  let window = -1;
  let inFlight = 0;
  let total = 0;
  function take(source: string) {
    const minute = Math.floor(performance.now() / 60_000);
    if (minute !== window) {
      buckets.clear();
      window = minute;
      total = 0;
    }
    const count = buckets.get(source);
    if (count === undefined && buckets.size >= 4096) return false;
    if ((count ?? 0) >= 60 || total >= 1200) return false;
    buckets.set(source, (count ?? 0) + 1);
    total++;
    return true;
  }

  const ingress: RequestHandler = (request, response, next) => {
    const provider = typeof request.params.provider === "string" ? registered.get(request.params.provider) : undefined;
    const start = performance.now();
    const correlation = requestId(response);
    function record(outcome: Outcome) {
      observe?.({ provider: provider?.id ?? "unknown", outcome, requestId: correlation,
        durationMs: Math.round(performance.now() - start) });
    }
    function reply(status: number, code: string, outcome: Outcome) {
      if (response.headersSent || response.destroyed) return;
      record(outcome);
      if (!request.complete) response.set("Connection", "close");
      response.status(status).json({ error: { code, requestId: correlation } });
    }

    record("received");
    if (!provider) return void reply(404, "NOT_FOUND", "rejected");
    if (request.method !== "POST" && !(request.method === "GET" && provider.challenge)) {
      response.set("Allow", provider.challenge ? "POST, GET" : "POST");
      return void reply(405, "METHOD_NOT_ALLOWED", "rejected");
    }
    const source = rateLimitAddress(request);
    if (inFlight >= 32 || !take(provider.id + ":" + source)) {
      response.set("Retry-After", String(inFlight >= 32 ? 1 : Math.max(1, Math.ceil((60_000 - performance.now() % 60_000) / 1000))));
      return void reply(429, "RATE_LIMITED", "rate_limited");
    }
    const headers = { timestamp: request.get("X-Webhook-Timestamp"), signature: request.get("X-Webhook-Signature") };
    let challenge: string | undefined;
    if (request.method === "GET" && provider.challenge) {
      const queryStart = request.url.indexOf("?");
      const query = queryStart < 0 ? "" : request.url.slice(queryStart + 1);
      if (query.length > 256 || request.get("transfer-encoding") || Number(request.get("content-length") ?? 0) !== 0) {
        return void reply(400, "INVALID_REQUEST", "rejected");
      }
      const params = new URLSearchParams(query);
      const value = params.get("challenge");
      if (params.size !== 1 || !value || !provider.challenge(value, headers)) {
        return void reply(401, "VERIFICATION_FAILED", "signature_failed");
      }
      challenge = value;
    }
    if (!challenge && request.url.includes("?")) return void reply(400, "INVALID_REQUEST", "rejected");
    if (!challenge && !jsonContentType.test(request.get("Content-Type") ?? "")) {
      return void reply(415, "UNSUPPORTED_MEDIA_TYPE", "rejected");
    }
    if (Number(request.get("content-length")) > 4096) {
      return void reply(413, "PAYLOAD_TOO_LARGE", "rejected");
    }

    const controller = new AbortController();
    let reading = !challenge;
    inFlight++;
    const timeout = setTimeout(() => {
      controller.abort();
      response.set("Connection", "close").set("Retry-After", "1");
      reply(reading ? 408 : 503, reading ? "REQUEST_TIMEOUT" : "SERVICE_UNAVAILABLE", "timed_out");
    }, timeoutMs);
    timeout.unref();
    response.once("close", () => {
      clearTimeout(timeout);
      controller.abort();
    });
    const processBody = (bodyError?: unknown) => {
      reading = false;
      void (async () => {
        try {
          if (controller.signal.aborted) return;
          if (bodyError) {
            const type = typeof bodyError === "object" && "type" in bodyError ? bodyError.type : undefined;
            if (type === "entity.too.large") return reply(413, "PAYLOAD_TOO_LARGE", "rejected");
            if (type === "encoding.unsupported") return reply(415, "UNSUPPORTED_MEDIA_TYPE", "rejected");
            return reply(400, "INVALID_REQUEST", "rejected");
          }
          const body: unknown = request.body;
          if (!challenge && (!Buffer.isBuffer(body) || !provider.verify(body, headers))) {
            return reply(401, "VERIFICATION_FAILED", "signature_failed");
          }
          record("verified");
          // Invalid signatures never reach shared storage. A limiter outage fails closed.
          const rate = await takeRate?.(provider.id, source);
          if (controller.signal.aborted) return;
          if (rate && !rate.allowed) {
            response.set("Retry-After", String(rate.retryAfter));
            return reply(429, "RATE_LIMITED", "rate_limited");
          }
          if (challenge) {
            record("challenge");
            response.type("text/plain").send(challenge);
            return;
          }
          const event = provider.parse(body as Buffer);
          if (!event || event.provider !== provider.id) return reply(400, "INVALID_EVENT", "rejected");
          const result = await receive(event, correlation, controller.signal);
          if (controller.signal.aborted) return;
          if (result === "unmapped") return reply(404, "NOT_FOUND", result);
          if (result === "conflict") return reply(409, "EVENT_CONFLICT", result);
          record(result);
          response.status(202).end();
        } catch {
          if (controller.signal.aborted) return;
          response.set("Retry-After", "1");
          reply(503, "SERVICE_UNAVAILABLE", "unavailable");
        } finally {
          inFlight--;
          clearTimeout(timeout);
        }
      })().catch(next);
    };
    if (challenge) processBody();
    else raw(request, response, processBody);
  };
  router.all("/:provider", ingress);
  router.use((_request, response) => {
    response.status(404).json({ error: { code: "NOT_FOUND", requestId: requestId(response) } });
  });
  const handleError: ErrorRequestHandler = (_error, _request, response, next) => {
    if (response.headersSent) return next(new Error("Webhook request failed."));
    response.status(400).json({ error: { code: "INVALID_REQUEST", requestId: requestId(response) } });
  };
  router.use(handleError);
  return router;
}
