import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../../apps/api/dist/app.js";
import { newOpaqueToken, readTokenDigest, sessionCookie } from "../../apps/api/dist/auth-crypto.js";
import { createLocalInvitationDelivery } from "../../apps/api/dist/invitation-delivery.js";
import { listen } from "../http.mjs";

const config = { AUTH_ORIGIN: "https://app.example.test", AUTH_RATE_LIMIT_KEY: "ab".repeat(32) };

test("invitation HTTP routes enforce session and CSRF checks and keep delivery tokens out of HTTP responses", async (t) => {
  const session = newOpaqueToken();
  const org = randomUUID();
  const id = randomUUID();
  const local = createLocalInvitationDelivery();
  const calls = [];
  let allowed = true;
  const onboarding = {
    allowAttempt: async () => allowed,
    issue: async (...args) => {
      calls.push(args);
      return { status: "deliver", id, email: "invitee@example.test", expiresAt: "2026-12-06T00:00:00Z" };
    },
    accept: async (...args) => { calls.push(args); return false; },
  };
  const auth = { config, store: {} };
  const base = await listen(t, createServer(createApp(async () => true, auth, { onboarding }, local.delivery)));
  const withoutDelivery = await listen(t, createServer(createApp(async () => true, auth, { onboarding })));
  const path = "/v1/organizations/" + org + "/invitations";
  const headers = { Cookie: `${sessionCookie}=${session.token}`, Origin: config.AUTH_ORIGIN,
    "X-CSRF-Protection": "1", "Content-Type": "application/json" };
  const invite = { email: "Invitee@example.test", role: "member" };
  const post = (server, target, body, overrides) => fetch(server + target, {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body),
  });
  assert.equal((await post(base, path, invite, { Cookie: "" })).status, 401);
  assert.equal((await post(base, path, invite, { Origin: "https://wrong.example.test" })).status, 403);
  assert.equal((await post(base, path, { ...invite, role: "owner" })).status, 400);
  assert.equal((await post(withoutDelivery, path, invite)).status, 503);
  assert.equal(calls.length, 0);
  assert.deepEqual(local.take(), []);

  const created = await post(base, path, invite);
  assert.equal(created.status, 202);
  assert.equal(created.headers.get("cache-control"), "no-store");
  assert.deepEqual(await created.json(), { status: "accepted" });
  const [message] = local.take();
  assert.equal(message.id, id);
  assert.deepEqual(calls[0], [session.digest, { organizationId: org, workspaceId: null },
    { email: "invitee@example.test", role: "member" }, readTokenDigest(message.token), created.headers.get("x-request-id")]);

  const accept = (body, overrides) => post(base, "/v1/invitations/accept", body, overrides);
  assert.equal((await accept({ token: message.token }, { "X-CSRF-Protection": "0" })).status, 403);
  assert.equal((await accept({ token: message.token, email: invite.email })).status, 400);
  const refused = await accept({ token: message.token });
  assert.equal(refused.status, 404);
  assert.equal((await refused.json()).error.message, "Invitation unavailable.");
  assert.deepEqual(calls[1], [session.digest, readTokenDigest(message.token), refused.headers.get("x-request-id")]);
  allowed = false;
  const limited = await accept({ token: message.token });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "900");
  assert.equal(calls.length, 2);
});
