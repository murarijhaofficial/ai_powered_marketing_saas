import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerServer } from "../../apps/worker/dist/server.js";
import { listen } from "../http.mjs";

test("worker serves uncached liveness and rejects other routes", async (t) => {
  const base = await listen(t, createWorkerServer());
  const response = await fetch(base + "/health/live");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { service: "worker", status: "ok" });
  const unknown = await fetch(base + "/health/ready");
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "Not found." });
});
