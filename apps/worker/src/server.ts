import { createServer } from "node:http";
import { healthHeaders } from "@marketing/contracts";
import type { HealthResponse } from "@marketing/contracts";

export function createWorkerServer(ready: () => boolean = () => false) {
  return createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, (request, response) => {
    const readable = request.method === "GET" || request.method === "HEAD";
    const live = readable && request.url === "/health/live";
    const readiness = readable && request.url === "/health/ready";
    const status = live ? "ok" : readiness ? ready() ? "ready" : "unavailable" : undefined;
    response.writeHead(!status ? 404 : status === "unavailable" ? 503 : 200, {
      ...healthHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(status
      ? JSON.stringify({ service: "worker", status } satisfies HealthResponse)
      : JSON.stringify({ error: "Not found." }));
  });
}
