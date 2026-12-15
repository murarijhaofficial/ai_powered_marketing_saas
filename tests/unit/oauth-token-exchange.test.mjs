import assert from "node:assert/strict";
import { test } from "node:test";
import { createSyntheticCodeExchange } from "../../packages/db/dist/oauth-token-exchange.js";

process.env.NODE_ENV = "test";
const binding = { provider: "synthetic", issuer: "https://oauth.synthetic.invalid", redirectUri: "https://app.invalid/callback" };
const scope = { sessionDigest: "synthetic-session" };
const callback = { ...binding, state: "synthetic-state", code: "synthetic-code-marker" };
const verifier = "synthetic-verifier-marker";
const grant = { access_token: "synthetic-access-marker", refresh_token: "synthetic-refresh-marker", token_type: "bearer",
  expires_in: 60, scope: "profile", account_id: "synthetic-account" };

function setup(transport, { claimError, finishError, timeout, deadline = 10_000 } = {}) {
  const events = [];
  let consumed = false;
  const exchange = createSyntheticCodeExchange({
    async claim(input, proof) {
      assert.equal(input, scope);
      assert.deepEqual(proof, { state: callback.state, ...binding });
      if (consumed) return null;
      consumed = true;
      events.push("claimed");
      if (claimError) throw claimError;
      return { intentId: "synthetic-intent", verifier, deadline: performance.now() + deadline };
    },
    async finish(input, intent, status) {
      assert.equal(input, scope);
      assert.equal(intent, "synthetic-intent");
      events.push(status);
      if (finishError) throw finishError;
      return true;
    },
  }, binding, async (request) => {
    events.push("transport");
    return transport(request);
  }, timeout);
  return { exchange: (input = callback) => exchange(scope, input), events };
}

test("exchange binds one form POST to the claim and exposes only a boolean", async () => {
  const { exchange, events } = setup(async ({ url, method, redirect, headers, body, signal }) => {
    assert.deepEqual([url, method, redirect], ["https://oauth.synthetic.invalid/token", "POST", "error"]);
    assert.equal(headers["Content-Type"], "application/x-www-form-urlencoded");
    assert.ok(!signal.aborted);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(body)), { grant_type: "authorization_code",
      client_id: "synthetic", code: callback.code, code_verifier: verifier, redirect_uri: binding.redirectUri });
    return Response.json(grant);
  });
  assert.deepEqual(await Promise.all([exchange({ ...callback, endpoint: "http://127.0.0.1/token" }), exchange()]), [true, false]);
  assert.deepEqual(events, ["claimed", "transport", "completed"]);
});

test("provider, issuer and redirect URI substitutions cannot reach transport or claim", async () => {
  const { exchange, events } = setup(async () => Response.json(grant));
  for (const change of [{ provider: "facebook" }, { issuer: "https://other.invalid" },
    { redirectUri: "https://other.invalid/callback" }, { code: "\n" }]) {
    assert.equal(await exchange({ ...callback, ...change }), false);
  }
  assert.deepEqual(events, []);
  for (const issuer of ["http://oauth.synthetic.invalid", "https://127.0.0.1", "https://oauth.synthetic.invalid@other.invalid"]) {
    assert.throws(() => createSyntheticCodeExchange({}, { ...binding, issuer }, async () => Response.json(grant)),
      { message: "Database operation failed (configuration)" });
  }
  process.env.NODE_ENV = "production";
  try {
    assert.equal(await exchange(), false);
    assert.throws(() => createSyntheticCodeExchange({}, binding, async () => Response.json(grant)),
      { message: "Database operation failed (configuration)" });
    assert.deepEqual(events, []);
  } finally {
    process.env.NODE_ENV = "test";
  }
});

test("malformed, oversized and overprivileged grants fail closed", async () => {
  const json = (body) => new Response(body, { headers: { "Content-Type": "application/json" } });
  const valid = JSON.stringify(grant);
  for (const response of [
    json("{"), json(`{"sc\\u006fpe":"admin",${valid.slice(1)}`), json("[1]"), json(new Uint8Array([255])),
    json(" ".repeat(16_384) + valid), new Response(valid), Response.json(grant, { headers: { "Content-Length": "99999" } }),
    Response.json({ ...grant, scope: "profile admin" }), Response.json({ ...grant, scope: "profile profile" }),
    Response.json({ ...grant, scope: undefined }), Response.json({ ...grant, token_type: "Basic" }),
    Response.json({ ...grant, expires_in: "60" }), Response.json({ ...grant, expires_in: 0 }),
    Response.json({ ...grant, expires_in: 86_401 }), Response.json({ ...grant, account_id: undefined }),
    Response.json({ ...grant, account_id: { value: "account" } }), Response.json({ ...grant, refresh_token: "bad\nvalue" }),
    Response.json({ ...grant, id_token: "unapproved" }), Response.json({ error: "synthetic-provider-secret" }, { status: 400 }),
  ]) {
    const { exchange, events } = setup(async () => response);
    assert.equal(await exchange(), false);
    assert.equal(await exchange(), false);
    assert.deepEqual(events, ["claimed", "transport", "failed"]);
  }
});

test("redirect responses and substituted final destinations are rejected", async () => {
  const redirected = Response.json(grant);
  Object.defineProperty(redirected, "redirected", { value: true });
  const substituted = Response.json(grant);
  Object.defineProperty(substituted, "url", { value: "https://other.invalid/token" });
  for (const response of [Response.redirect("http://127.0.0.1/token", 307), redirected, substituted]) {
    const { exchange, events } = setup(async () => response);
    assert.equal(await exchange(), false);
    assert.deepEqual(events, ["claimed", "transport", "failed"]);
  }
});

test("timeout bounds both transport and body reads and never retries", async () => {
  for (const send of [() => new Promise(() => {}), () => new Response(new ReadableStream({ pull() {} }),
    { headers: { "Content-Type": "application/json" } })]) {
    let signal;
    const { exchange, events } = setup(async (request) => { signal = request.signal; return send(); }, { timeout: 20 });
    assert.equal(await exchange(), false);
    assert.equal(signal.aborted, true);
    assert.equal(await exchange(), false);
    assert.deepEqual(events, ["claimed", "transport", "failed"]);
  }
  const expired = setup(async () => Response.json(grant), { deadline: 0 });
  assert.equal(await expired.exchange(), false);
  assert.deepEqual(expired.events, ["claimed", "failed"]);
});

test("ambiguous claims, transport failures and completion failures return only a fresh-authorization outcome", async () => {
  const secretError = new Error([callback.code, verifier, grant.access_token, grant.refresh_token, "provider-secret-marker"].join(" "));
  for (const [options, expected] of [
    [{ claimError: secretError }, ["claimed"]],
    [{ finishError: secretError }, ["claimed", "transport", "completed"]],
    [{}, ["claimed", "transport", "failed"]],
  ]) {
    const { exchange, events } = setup(async () => {
      if (!options.finishError) throw secretError;
      return Response.json(grant);
    }, options);
    assert.equal(await exchange(), false);
    assert.equal(await exchange(), false);
    assert.deepEqual(events, expected);
  }
});

test("a grant delivered after timeout cannot complete the consumed claim", async () => {
  const late = Promise.withResolvers();
  const { exchange, events } = setup(() => late.promise, { timeout: 20 });
  assert.equal(await exchange(), false);
  late.resolve(Response.json(grant));
  await new Promise(setImmediate);
  assert.equal(await exchange(), false);
  assert.deepEqual(events, ["claimed", "transport", "failed"]);
});
