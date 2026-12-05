import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchOutbox } from "../../apps/worker/dist/dispatcher.js";
import { createWorkerServer } from "../../apps/worker/dist/server.js";
import { listen } from "../http.mjs";

test("dispatcher validates payloads, retries ambiguous commits and stops before the next event", async () => {
  const abort = new AbortController();
  const shard = { id: "shard", reference: "DB_SHARD_TEST_URL" };
  const first = { id: "first", type: "workspace.settings.removed", version: 1, payload: {} };
  const second = { ...first, id: "second", version: 2 };
  const third = { ...first, id: "third" };
  const decisions = [];
  const checks = [];
  const logs = [];
  const store = {
    async authorize(_shard, event) { checks.push(event.id); return "allowed"; },
    outbox: {
      async due(_shard, batch) { assert.equal(batch, 10); return [first, second, third]; },
      async resolve(_shard, event, decision) {
        decisions.push([event.id, decision]);
        if (event === first && decision === "dispatch") throw Object.assign(new Error("synthetic"), { code: "08006" });
        if (event === first) return undefined; // The first commit succeeded and its revision is stale.
        abort.abort();
        return { status: "failed", attempt: 1, latency_ms: 11 };
      },
    },
  };
  await dispatchOutbox(store, shard, abort.signal, 100, 200, (...entry) => logs.push(entry));
  assert.deepEqual(checks, ["first"]);
  assert.deepEqual(decisions, [["first", "dispatch"], ["first", "retry"], ["second", "invalid"]]);
  assert.deepEqual(logs.map(([name, data]) => [name, data.category ?? data.status]), [
    ["outbox_dispatch_error", "connection"], ["outbox_resolution", "skipped"], ["outbox_resolution", "failed"],
  ]);
});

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
