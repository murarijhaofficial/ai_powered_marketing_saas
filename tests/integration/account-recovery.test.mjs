import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../../apps/api/dist/app.js";
import { newOpaqueToken, readTokenDigest, sessionCookie } from "../../apps/api/dist/auth-crypto.js";
import { listen } from "../http.mjs";

const config = { AUTH_ORIGIN: "https://app.example.test", AUTH_RATE_LIMIT_KEY: "42".repeat(32) };

test("account emails use trusted context and generic responses independent of delivery", async (t) => {
  const session = newOpaqueToken();
  const proofs = [];
  const deliveries = [];
  let allowed = true;
  const store = {
    allowAttempt: async () => allowed,
    async issueAccountAction(type, sessionDigest, email, tokenDigest, request) {
      proofs.push({ type, sessionDigest, email, tokenDigest, request });
      return email === "missing@example.test" ? null : {
        email: "member@example.test", expiresAt: "2026-12-06T00:00:00Z",
      };
    },
    canReset: async () => false,
    redeemAccountAction: async () => false,
  };
  const delivery = { deliver(message) { deliveries.push(message); return new Promise(() => {}); } };
  const base = await listen(t, createServer(createApp(async () => true, { config, store }, undefined, delivery)));
  const disabled = await listen(t, createServer(createApp(async () => true, { config, store })));
  const post = (path, body, overrides, server = base) => fetch(server + "/v1/auth" + path, {
    method: "POST", signal: AbortSignal.timeout(2500),
    headers: { Origin: config.AUTH_ORIGIN, "X-CSRF-Protection": "1", "Content-Type": "application/json", ...overrides },
    body: body && JSON.stringify(body),
  });

  assert.equal((await post("/verification/request")).status, 401);
  assert.equal((await post("/forgot-password", { email: "member@example.test" }, { Origin: "https://other.example.test" })).status, 403);
  assert.equal((await post("/forgot-password", { email: "member@example.test" }, {}, disabled)).status, 503);
  assert.deepEqual(proofs, []);
  const cookie = { Cookie: `${sessionCookie}=${session.token}` };
  const verification = await post("/verification/request", { email: "forged@example.test" }, cookie);
  assert.equal(verification.status, 202);
  assert.equal(proofs[0].sessionDigest, session.digest);
  assert.equal(proofs[0].email, null);
  assert.equal(proofs[0].request, verification.headers.get("x-request-id"));
  assert.equal(proofs[0].tokenDigest, readTokenDigest(deliveries[0].token));

  for (const email of [" Member@Example.Test ", "missing@example.test"]) {
    const response = await post("/forgot-password", { email });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: "accepted" });
  }
  assert.deepEqual(deliveries.map(({ type, email }) => [type, email]),
    [["verify-email", "member@example.test"], ["reset-password", "member@example.test"]]);

  const { token } = newOpaqueToken();
  assert.equal((await post("/verify-email", { token })).status, 401);
  assert.equal((await post("/verify-email", { token }, cookie)).status, 404);
  assert.equal((await post("/reset-password", { token, password: "short" })).status, 400);
  assert.equal((await post("/reset-password", { token, password: "long synthetic passphrase" })).status, 404);
  allowed = false;
  const limited = await post("/forgot-password", { email: "member@example.test" });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "900");
  assert.equal(proofs.length, 3);
});
