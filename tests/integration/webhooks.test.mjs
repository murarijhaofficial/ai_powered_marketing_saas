import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createApp } from "../../apps/api/dist/app.js";
import { syntheticWebhookAdapter } from "../../apps/api/dist/webhook-adapters.js";
import { listen } from "../http.mjs";
import { event, send, signed } from "../webhook-fixture.mjs";

const secret = randomBytes(32).toString("hex");
const path = "/v1/webhooks/synthetic";

test("webhook ingress enforces verification, replay window, format and method boundaries", async (t) => {
  const received = [];
  const telemetry = [];
  const now = Date.now();
  const base = await listen(t, createServer(createApp(async () => true, undefined, undefined, undefined, {
    providers: [syntheticWebhookAdapter(secret, () => now)],
    async receive(...args) { received.push(args); return "accepted"; },
    observe: (entry) => telemetry.push(entry),
  })));
  const raw = JSON.stringify(event());
  const stamp = String(Math.floor(now / 1000));
  const headers = signed(secret, "POST", raw, stamp);
  const calls = [
    ["invalid signature", 401, raw, { headers: { ...headers, "X-Webhook-Signature": "0".repeat(64) } }],
    ["changed bytes", 401, raw + " ", { headers }],
    ["missing signature", 401, raw, { headers: { ...headers, "X-Webhook-Signature": "" } }],
    ["past replay", 401, raw, { headers: signed(secret, "POST", raw, String(Number(stamp) - 301)) }],
    ["future replay", 401, raw, { headers: signed(secret, "POST", raw, String(Number(stamp) + 301)) }],
    ["unknown provider", 404, raw, { provider: "meta" }],
    ["content type", 415, raw, { headers: { ...headers, "Content-Type": "text/plain" } }],
    ["content encoding", 415, raw, { headers: { ...headers, "Content-Encoding": "gzip" } }],
    ["oversize", 413, " ".repeat(4097), {}],
    ["invalid JSON", 400, "{", {}],
    ["invalid UTF-8", 400, Buffer.from([0xc0, 0xaf]), {}],
    ["invalid schema", 400, JSON.stringify(event({ organizationId: "payload-tenant" })), {}],
  ];
  for (const [label, status, body, options] of calls) {
    const response = await send(base, secret, body, options);
    assert.equal(response.status, status, label);
    assert.equal((await response.json()).error.requestId, response.headers.get("X-Request-Id"), label);
  }
  const chunked = request(base + path, { method: "POST", headers: { "Content-Type": "application/json" } });
  const chunkedResponse = once(chunked, "response");
  chunked.write(" ".repeat(4096));
  chunked.end(" ");
  const [oversize] = await chunkedResponse;
  assert.equal(oversize.statusCode, 413);
  oversize.resume();
  assert.equal(received.length, 0);
  const response = await send(base, secret, raw, { headers });
  assert.equal(response.status, 202);
  assert.equal(received[0][1], response.headers.get("X-Request-Id"));
  assert.ok(telemetry.some(({ outcome }) => outcome === "signature_failed"));
  assert.ok(telemetry.some(({ outcome }) => outcome === "accepted"));
  assert.ok(telemetry.every((entry) => Object.keys(entry).sort().join() === "durationMs,outcome,provider,requestId"));

  for (const method of ["HEAD", "OPTIONS", "PUT", "PATCH", "DELETE"]) {
    const denied = await fetch(base + path, { method });
    assert.equal(denied.status, 405);
    assert.equal(denied.headers.get("Allow"), "POST, GET");
    await denied.arrayBuffer();
  }
  const challenge = "fixture-proof";
  const url = base + path + "?challenge=" + challenge;
  const accepted = await fetch(url, { headers: signed(secret, "GET", challenge, stamp) });
  assert.equal(accepted.status, 200);
  assert.equal(await accepted.text(), challenge);
  assert.equal((await fetch(url, { headers: signed(secret, "POST", challenge, stamp) })).status, 401);
  assert.equal((await fetch(url + "?extra", { headers: signed(secret, "GET", challenge, stamp) })).status, 401);
  assert.equal(received.length, 1);
});

test("disabled ingress fails closed and deadline responses stop waiting for persistence", async (t) => {
  const disabled = await listen(t, createServer(createApp(async () => true)));
  const body = JSON.stringify(event());
  assert.equal((await send(disabled, secret, body)).status, 404);
  let aborted = false;
  const base = await listen(t, createServer(createApp(async () => true, undefined, undefined, undefined, {
    providers: [syntheticWebhookAdapter(secret)], timeoutMs: 150,
    async receive(_event, _id, signal) {
      await once(signal, "abort");
      aborted = true;
      return "accepted";
    },
  })));
  const result = await send(base, secret, body);
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("Retry-After"), "1");
  assert.equal(aborted, true);

  const slow = request(base + path, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": 10 } });
  const response = once(slow, "response");
  slow.write("{");
  const [incoming] = await response;
  assert.equal(incoming.statusCode, 408);
  incoming.resume();
  slow.destroy();
});

test("source rate limiting buckets addresses and leaves a different source eligible", async (t) => {
  const app = createApp(async () => true, undefined, undefined, undefined, {
    providers: [syntheticWebhookAdapter(secret)], async receive() { return "duplicate"; },
  });
  app.set("trust proxy", "loopback");
  const base = await listen(t, createServer(app));
  const body = JSON.stringify(event());
  for (let attempt = 0; attempt < 61; attempt++) {
    const address = attempt % 2 ? "2001:db8:2:3::1" : "2001:db8:2:3::2";
    const response = await send(base, secret, body, { headers: { "X-Forwarded-For": address } });
    assert.equal(response.status, attempt < 60 ? 202 : 429);
    await response.arrayBuffer();
  }
  const another = await send(base, secret, body, { headers: { "X-Forwarded-For": "2001:db8:2:4::1" } });
  assert.equal(another.status, 202);
});

test("shared admission receives only verified requests and uses the trusted source address", async (t) => {
  for (const trusted of [false, true]) {
    const sources = [];
    const app = createApp(async () => true, undefined, undefined, undefined, {
      providers: [syntheticWebhookAdapter(secret)], async receive() { return "accepted"; },
      async takeRate(provider, source) { sources.push([provider, source]); return { allowed: false, retryAfter: 17 }; },
    });
    if (trusted) app.set("trust proxy", ["127.0.0.1"]);
    const base = await listen(t, createServer(app));
    const body = JSON.stringify(event());
    const headers = { "X-Forwarded-For": "198.51.100.1, 2001:db8:2:3::5" };
    assert.equal((await send(base, secret, body, { headers: { ...headers, "X-Webhook-Signature": "0".repeat(64) } })).status, 401);
    assert.equal(sources.length, 0);
    const response = await send(base, secret, body, { headers });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "17");
    assert.deepEqual(sources, [["synthetic", trusted ? "2001:db8:2:3::/64" : "127.0.0.1"]]);
  }
  const base = await listen(t, createServer(createApp(async () => true, undefined, undefined, undefined, {
    providers: [syntheticWebhookAdapter(secret)], async receive() { assert.fail("must fail closed"); },
    async takeRate() { throw new Error("private database failure"); },
  })));
  const failure = await send(base, secret, JSON.stringify(event()));
  assert.equal(failure.status, 503);
  assert.doesNotMatch(await failure.text(), /private database failure/);
});
