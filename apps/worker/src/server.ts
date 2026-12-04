import { createServer } from "node:http";
import { healthHeaders } from "@marketing/contracts";
import type { HealthResponse } from "@marketing/contracts";

export function createWorkerServer() {
  return createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, (request, response) => {
    const live = request.url === "/health/live" && ["GET", "HEAD"].includes(request.method ?? "");
    response.writeHead(live ? 200 : 404, {
      ...healthHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(live
      ? JSON.stringify({ service: "worker", status: "ok" } satisfies HealthResponse)
      : JSON.stringify({ error: "Not found." }));
  });
}
