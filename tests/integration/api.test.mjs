import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../../apps/api/dist/app.js";
import { listen } from "../http.mjs";

test("liveness stays public, uncached, and independent of PostgreSQL", async (t) => {
  let databaseCalls = 0;
  const base = await listen(t, createServer(createApp(async () => {
    databaseCalls++;
    return false;
  })));
  const response = await fetch(base + "/health/live", {
    headers: { "X-Request-Id": "untrusted", Origin: "https://external.example" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-powered-by"), null);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.match(response.headers.get("x-request-id"), /^[a-f0-9-]{36}$/);
  assert.deepEqual(await response.json(), { service: "api", status: "ok" });
  assert.equal(databaseCalls, 0);
});

test("readiness reflects probe results and discards failed probe details", async (t) => {
  let ready = true;
  const base = await listen(t, createServer(createApp(async () => {
    if (ready) return true;
    throw new Error("redaction-sentinel");
  })));
  const healthy = await fetch(base + "/health/ready");
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), { service: "api", status: "ready" });
  ready = false;
  const unhealthy = await fetch(base + "/health/ready");
  assert.equal(unhealthy.status, 503);
  assert.equal(unhealthy.headers.get("cache-control"), "no-store");
  assert.deepEqual(await unhealthy.json(), { service: "api", status: "unavailable" });
});

test("missing API routes return a correlated JSON error", async (t) => {
  const base = await listen(t, createServer(createApp(async () => false)));
  const response = await fetch(base + "/v1/missing?private=redaction-sentinel");
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    error: {
      code: "NOT_FOUND",
      message: "Route not found.",
      requestId: response.headers.get("x-request-id"),
    },
  });
});
