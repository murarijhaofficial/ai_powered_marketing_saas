import express from "express";
import type { ErrorRequestHandler, RequestHandler, Response } from "express";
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
