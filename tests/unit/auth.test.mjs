import assert from "node:assert/strict";
import { test } from "node:test";
import { hashPassword, newSessionToken, readCredentials, readSessionDigest, sessionCookie, verifyPassword } from "../../apps/api/src/auth-crypto.ts";
import { readAuthEnv } from "../../packages/config/dist/index.js";

test("password hashes use independent salts and reject mismatches and malformed records", async () => {
  const password = "synthetic café passphrase";
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  assert.match(first, /^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.notEqual(first, second);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword(password + " ", first), false);
  assert.equal(await verifyPassword(password, null), false);
  assert.equal(await verifyPassword(password, "malformed"), false);
});

test("credential input canonicalizes email, preserves passwords, and rejects client identity fields", () => {
  const password = "  synthetic password  ";
  assert.deepEqual(readCredentials({ email: " Fixture+tag@Example.TEST ", password }, true),
    { email: "fixture+tag@example.test", password });
  for (const value of ["short", "𐍈".repeat(65), "synthetic password \uD800"]) {
    assert.equal(readCredentials({ email: "fixture@example.test", password: value }, true), null);
  }
  assert.equal(readCredentials({ email: "invalid..address@example.test", password }, true), null);
  assert.equal(readCredentials({ email: "fixture@example.test", password, organizationId: "untrusted" }, false), null);
});

test("session cookies require a single canonical opaque token", () => {
  const session = newSessionToken();
  const cookie = `${sessionCookie}=${session.token}`;
  assert.match(session.digest, /^[0-9a-f]{64}$/);
  assert.notEqual(session.digest, newSessionToken().digest);
  assert.equal(readSessionDigest(`other=1; ${cookie}`), session.digest);
  for (const invalid of [undefined, `${cookie}; ${cookie}`, `${sessionCookie}=${session.digest}`,
    `${cookie.slice(0, -1)}B`, `${cookie}=`]) {
    assert.equal(readSessionDigest(invalid), null);
  }
});

test("authentication configuration requires an exact browser origin and a separate rate-limit key", () => {
  const env = { AUTH_ORIGIN: "https://app.example.test", AUTH_RATE_LIMIT_KEY: "ae".repeat(32), NODE_ENV: "production" };
  assert.equal(readAuthEnv({}), undefined);
  assert.equal(readAuthEnv(env).AUTH_ORIGIN, env.AUTH_ORIGIN);
  for (const origin of ["http://127.0.0.1:4000", "https://app.example.test/", "https://app.example.test/path", "*"]) {
    assert.throws(() => readAuthEnv({ ...env, AUTH_ORIGIN: origin }), /AUTH_ORIGIN/);
  }
  assert.throws(() => readAuthEnv({ AUTH_ORIGIN: env.AUTH_ORIGIN }), /AUTH_RATE_LIMIT_KEY/);
  assert.throws(() => readAuthEnv({ ...env, AUTH_TRUSTED_PROXIES: "true" }), /AUTH_TRUSTED_PROXIES/);
});
