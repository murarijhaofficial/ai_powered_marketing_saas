import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import express from "express";
import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";
import type { ApiError } from "@marketing/contracts";

export const jsonBody: RequestHandler = express.json({ limit: "4kb", inflate: false });

export function requestId(response: Response) {
  return response.get("X-Request-Id")!;
}

export function error(response: Response, status: number, code: ApiError["error"]["code"], message: string) {
  response.status(status).json({ error: { code, message, requestId: requestId(response) } } satisfies ApiError);
}

export function unauthenticated(response: Response) {
  error(response, 401, "UNAUTHENTICATED", "Sign in to continue.");
}

export function rateLimitAddress(request: Request) {
  const selected = request.ip ?? "";
  const address = isIP(selected) ? selected : request.socket.remoteAddress ?? "";
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return "unknown";

  // URL serializes IPv6 in one form, including IPv4-mapped addresses.
  const canonical = new URL("http://[" + address.split("%")[0] + "]").hostname.slice(1, -1);
  if (canonical.startsWith("::ffff:")) {
    const [high, low] = canonical.slice(7).split(":").map((group) => Number.parseInt(group, 16));
    if (high !== undefined && low !== undefined) return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  const [prefix = "", suffix = ""] = canonical.split("::");
  const left = prefix ? prefix.split(":") : [];
  const right = suffix ? suffix.split(":") : [];
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return groups.slice(0, 4).join(":") + "::/64";
}

export function rateLimitBuckets(key: string) {
  const secret = Buffer.from(key, "hex");
  const bucket = (action: string, subject: string) =>
    createHmac("sha256", secret).update(`${action}:${subject}`).digest("hex");
  return {
    subject: bucket,
    address: (action: string, request: Request) => bucket(action, `ip:${rateLimitAddress(request)}`),
  };
}

export function rateLimited(response: Response, retryAfter = 900) {
  response.set("Retry-After", String(retryAfter));
  error(response, 429, "RATE_LIMITED", "Try again later.");
}

export function browserAccess(allowedOrigin: string, methods: string, extraHeaders?: string): RequestHandler {
  return (request, response, next) => {
    const origin = request.get("Origin");
    const writable = !["GET", "HEAD", "OPTIONS"].includes(request.method);
    response.vary("Origin");
    if (origin === allowedOrigin) {
      response.set("Access-Control-Allow-Origin", origin).set("Access-Control-Allow-Credentials", "true")
        .set("Access-Control-Expose-Headers", "Retry-After, X-Request-Id, Location");
    }
    if ((origin !== undefined && origin !== allowedOrigin) ||
        (writable && (origin !== allowedOrigin || request.get("X-CSRF-Protection") !== "1"))) {
      error(response, 403, "CSRF_REJECTED", "Request origin or CSRF check failed.");
      return;
    }
    if (request.method === "OPTIONS") {
      if (origin !== allowedOrigin) {
        error(response, 403, "CSRF_REJECTED", "Request origin or CSRF check failed.");
        return;
      }
      const headers = "Content-Type, X-CSRF-Protection";
      response.set("Access-Control-Allow-Methods", methods)
        .set("Access-Control-Allow-Headers", extraHeaders ? headers + ", " + extraHeaders : headers).status(204).end();
      return;
    }
    next();
  };
}

export const handleBodyError: ErrorRequestHandler = (failure: unknown, _request, response, next) => {
  if ((failure instanceof URIError) || (failure && typeof failure === "object" && "type" in failure &&
      ["entity.parse.failed", "entity.too.large", "encoding.unsupported", "charset.unsupported",
        "request.size.invalid"].includes(String(failure.type)))) {
    error(response, 400, "INVALID_REQUEST", "Provide a valid request.");
    return;
  }
  next(failure);
};
