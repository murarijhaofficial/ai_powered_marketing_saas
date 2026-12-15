import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createApp } from "../../apps/api/dist/app.js";
import { listen } from "../http.mjs";

test("API startup rejects unsupported Meta configuration with a sanitized error", async () => {
  const entry = fileURLToPath(new URL("../../apps/api/dist/index.js", import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath, [entry], {
    env: { NODE_ENV: "test", PROVIDER_META_ENABLED: "private-sentinel" }, timeout: 5_000,
  }), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.deepEqual(JSON.parse(error.stderr), { service: "api", event: "startup_error",
      message: "Invalid environment variables: PROVIDER_META_* contains unsupported settings" });
    return true;
  });
});

test("the default API has no Meta callback", async (t) => {
  const base = await listen(t, createServer(createApp(async () => false)));
  const response = await fetch(base + "/v1/oauth/meta/callback?code=synthetic");
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, "NOT_FOUND");
});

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

test("concurrent readiness requests share one probe and the next request checks again", { timeout: 5_000 }, async (t) => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const base = await listen(t, createServer(createApp(async () => { calls++; await gate; return true; })));
  const requests = Array.from({ length: 8 }, () => fetch(base + "/health/ready"));
  while (!calls) await delay(5);
  await delay(50);
  assert.equal(calls, 1);
  release();
  const responses = await Promise.all(requests);
  assert.ok(responses.every(({ status }) => status === 200));
  await Promise.all(responses.map((response) => response.arrayBuffer()));
  assert.equal((await fetch(base + "/health/ready")).status, 200);
  assert.equal(calls, 2);
});
