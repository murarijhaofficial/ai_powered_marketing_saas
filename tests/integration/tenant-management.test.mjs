import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../../apps/api/dist/app.js";
import { newSessionToken, sessionCookie } from "../../apps/api/dist/auth-crypto.js";
import { DatabaseFailure } from "../../packages/db/dist/index.js";
import { listen } from "../http.mjs";

const config = { AUTH_ORIGIN: "https://app.example.test", AUTH_RATE_LIMIT_KEY: "ab".repeat(32) };

test("tenant HTTP routes bind mutations to the session, strict bodies and idempotency key", async (t) => {
  const session = newSessionToken();
  const id = randomUUID();
  const key = randomUUID();
  const callArgs = [];
  const actor = randomUUID();
  const auth = { actor: async () => actor, allowAttempt: async () => true };
  const store = { createOrganization: async (...args) => {
    callArgs.push(args);
    return { id, name: args[2], role: "owner" };
  } };
  const base = await listen(t, createServer(createApp(async () => true, { config, store: auth }, store)));
  const path = base + "/v1/organizations";
  const headers = { Cookie: `${sessionCookie}=${session.token}`, Origin: config.AUTH_ORIGIN,
    "X-CSRF-Protection": "1", "Content-Type": "application/json", "Idempotency-Key": key };
  const body = JSON.stringify({ name: "  Studio " });
  const create = (overrides, data = body) => fetch(path, { method: "POST", headers: { ...headers, ...overrides }, body: data });
  assert.equal((await create({ Cookie: "" })).status, 401);
  assert.equal((await create({ Origin: "https://evil.example.test" })).status, 403);
  assert.equal((await create({ "Idempotency-Key": "invalid" })).status, 400);
  assert.equal((await create({}, '{"name":"Studio","actorId":"spoofed"}')).status, 400);
  assert.equal((await create({}, "{")).status, 400);
  assert.equal((await fetch(path + "/" + id, { method: "PATCH", headers: { ...headers, "X-CSRF-Protection": "" }, body })).status, 403);
  assert.equal(callArgs.length, 0);

  const preflight = await fetch(path, { method: "OPTIONS", headers: { Origin: config.AUTH_ORIGIN } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("Access-Control-Allow-Methods"), /PATCH/);
  assert.match(preflight.headers.get("Access-Control-Allow-Headers"), /Idempotency-Key/i);
  const created = await create({});
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("Location"), "/v1/organizations/" + id);
  assert.equal(created.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await created.json(), { id, name: "Studio", role: "owner" });
  assert.deepEqual(callArgs[0], [session.digest, key, "Studio", created.headers.get("X-Request-Id")]);
});

test("provisioning throttles by authenticated actor across session rotation", async (t) => {
  const actor = randomUUID();
  const sessions = [newSessionToken(), newSessionToken()];
  const attempts = [];
  const auth = {
    actor: async (digest) => sessions.some((session) => session.digest === digest) ? actor : null,
    allowAttempt: async (...args) => { attempts.push(args); return false; },
  };
  const management = {
    createOrganization: () => assert.fail("Limited request reached provisioning"),
    createWorkspace: () => assert.fail("Limited request reached provisioning"),
  };
  const base = await listen(t, createServer(createApp(async () => true, { config, store: auth }, management)));
  const create = (session, path = "/v1/organizations") => fetch(base + path, {
    method: "POST",
    headers: { Cookie: `${sessionCookie}=${session.token}`, Origin: config.AUTH_ORIGIN, "X-CSRF-Protection": "1",
      "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ name: "Studio" }),
  });
  assert.equal((await create(newSessionToken())).status, 401);
  assert.equal(attempts.length, 0);
  for (const session of sessions) {
    const response = await create(session);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), "900");
  }
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[0][2], 10);
  assert.equal((await create(sessions[0], "/v1/organizations/" + randomUUID() + "/workspaces")).status, 429);
  assert.notEqual(attempts[2][1], attempts[0][1]);
  assert.equal(attempts[2][2], 30);
});

test("tenant HTTP maps conflicts, revoked sessions, inaccessible resources and retryable failures", async (t) => {
  const session = newSessionToken();
  let category;
  const store = { getOrganization: async () => { throw new DatabaseFailure(category); } };
  const base = await listen(t, createServer(createApp(async () => true, { config, store: {} }, store)));
  const path = base + "/v1/organizations/" + randomUUID();
  for (const [kind, status, code] of [["not_found", 404, "NOT_FOUND"], ["forbidden", 403, "FORBIDDEN"],
    ["unauthenticated", 401, "UNAUTHENTICATED"], ["last_owner", 409, "LAST_OWNER"],
    ["idempotency_conflict", 409, "IDEMPOTENCY_CONFLICT"], ["provisioning_unavailable", 503, "PROVISIONING_UNAVAILABLE"],
    ["connection", 503, "SERVICE_UNAVAILABLE"]]) {
    category = kind;
    const response = await fetch(path, { headers: { Cookie: `${sessionCookie}=${session.token}` } });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Retry-After"), status === 503 ? "2" : null);
    const { error } = await response.json();
    assert.equal(error.code, code);
    assert.equal(error.requestId, response.headers.get("X-Request-Id"));
    assert.doesNotMatch(error.message, /Database operation failed/);
  }
});
