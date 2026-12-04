import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../../apps/api/dist/app.js";
import { newSessionToken, sessionCookie } from "../../apps/api/dist/auth-crypto.js";
import { listen } from "../http.mjs";

const origin = "https://app.example.test";
const config = { AUTH_ORIGIN: origin, AUTH_RATE_LIMIT_KEY: "ab".repeat(32) };
const headers = { Origin: origin, "X-CSRF-Protection": "1", "Content-Type": "application/json" };
const body = JSON.stringify({ email: "fixture@example.test", password: "synthetic password only" });

test("auth HTTP routes reject cross-origin and simple requests before touching the store", async (t) => {
  const store = { allowAttempt: () => assert.fail("Rejected request touched the store") };
  const base = await listen(t, createServer(createApp(async () => true, { config, store })));
  for (const testHeaders of [{ Origin: origin }, { "X-CSRF-Protection": "1" },
    { ...headers, Origin: "https://evil.example.test" }, { ...headers, Origin: "null" }]) {
    const response = await fetch(base + "/v1/auth/login", { method: "POST", headers: testHeaders, body });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, "CSRF_REJECTED");
  }
  const preflight = await fetch(base + "/v1/auth/login", { method: "OPTIONS", headers: {
    Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-csrf-protection,content-type",
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
  assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
  assert.match(preflight.headers.get("access-control-allow-headers"), /X-CSRF-Protection/i);
  for (const invalid of ["{", JSON.stringify({ ...JSON.parse(body), actorId: randomUUID() }), "x".repeat(4500)]) {
    const response = await fetch(base + "/v1/auth/login", { method: "POST", headers, body: invalid });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "INVALID_REQUEST");
  }
});

test("auth HTTP routes throttle before password work and ignore untrusted forwarded addresses", async (t) => {
  const attempts = [];
  const store = { allowAttempt: async (...keys) => { attempts.push(keys); return false; } };
  const base = await listen(t, createServer(createApp(async () => true, { config, store })));
  for (const ip of ["192.0.2.1", "192.0.2.2"]) {
    const response = await fetch(base + "/v1/auth/login", { method: "POST", body,
      headers: { ...headers, "X-Forwarded-For": ip } });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "900");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).error.code, "RATE_LIMITED");
  }
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  for (const key of attempts[0]) assert.match(key, /^[a-f0-9]{64}$/);
});

test("session lookup uses only a valid cookie and returns a generic rejection for expired or revoked sessions", async (t) => {
  const actorId = randomUUID();
  const session = newSessionToken();
  const cookie = `${sessionCookie}=${session.token}`;
  let active = true;
  let inspected = 0;
  const store = { actor: async (digest) => {
    inspected++;
    assert.equal(digest, session.digest);
    return active ? actorId : null;
  } };
  const base = await listen(t, createServer(createApp(async () => true, { config, store })));
  const endpoint = base + "/v1/auth/session?actorId=" + randomUUID();
  for (const extra of [{ Authorization: "Bearer " + session.token }, { Cookie: `${cookie}; ${cookie}` }]) {
    const denied = await fetch(endpoint, { headers: extra });
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.code, "UNAUTHENTICATED");
  }
  assert.equal(inspected, 0);
  const accepted = await fetch(endpoint, { headers: { Cookie: cookie } });
  assert.deepEqual(await accepted.json(), { actorId });
  active = false;
  assert.equal((await fetch(endpoint, { headers: { Cookie: cookie } })).status, 401);
});

test("source buckets group IPv6 clients by network and preserve IPv4 identities", async (t) => {
  const buckets = [];
  const store = { allowAttempt: async (bucket) => { buckets.push(bucket); return false; } };
  const options = { config: { ...config, AUTH_TRUSTED_PROXIES: ["127.0.0.1"] }, store };
  const base = await listen(t, createServer(createApp(async () => true, options)));
  for (const address of [null, "2001:db8::1", "2001:0db8:0:0:abcd::2", "2001:db8:0:1::1",
    "192.0.2.1", "::ffff:192.0.2.1", "invalid"]) {
    const requestHeaders = address ? { ...headers, "X-Forwarded-For": address } : headers;
    const response = await fetch(base + "/v1/auth/login", { method: "POST", headers: requestHeaders, body });
    assert.equal(response.status, 429);
  }
  assert.equal(buckets[1], buckets[2]);
  assert.notEqual(buckets[1], buckets[3]);
  assert.equal(buckets[4], buckets[5]);
  assert.equal(buckets[0], buckets[6]);
});
