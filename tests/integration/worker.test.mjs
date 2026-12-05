import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerServer } from "../../apps/worker/dist/server.js";
import { listen } from "../http.mjs";

test("worker serves uncached liveness and readiness and rejects other routes", async (t) => {
  let ready = false;
  const base = await listen(t, createWorkerServer(() => ready));
  const response = await fetch(base + "/health/live");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { service: "worker", status: "ok" });
  const unavailable = await fetch(base + "/health/ready");
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { service: "worker", status: "unavailable" });
  ready = true;
  assert.equal((await fetch(base + "/health/ready")).status, 200);
  const unknown = await fetch(base + "/");
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "Not found." });
});
