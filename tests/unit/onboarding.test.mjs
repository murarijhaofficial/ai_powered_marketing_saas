import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { newOpaqueToken, readTokenDigest } from "../../apps/api/src/auth-crypto.ts";
import { readInvitation } from "../../apps/api/src/onboarding.ts";

test("opaque invitation tokens contain 32 random bytes and hash only canonical values", () => {
  const first = newOpaqueToken();
  const second = newOpaqueToken();
  assert.notEqual(first.token, second.token);
  assert.equal(Buffer.from(first.token, "base64url").length, 32);
  assert.equal(first.digest, createHash("sha256").update(first.token).digest("hex"));
  assert.equal(readTokenDigest(first.token), first.digest);
  for (const invalid of [null, first.token + "=", first.token.slice(0, -1), "A".repeat(42) + "B"]) {
    assert.equal(readTokenDigest(invalid), null);
  }
});

test("invitation input normalizes email and bounds role to the requested scope", () => {
  const email = " Invitee@Example.Test ";
  assert.deepEqual(readInvitation({ email, role: "member" }, false), { email: "invitee@example.test", role: "member" });
  assert.deepEqual(readInvitation({ email, role: "viewer" }, true), { email: "invitee@example.test", role: "viewer" });
  assert.equal(readInvitation({ email, role: "owner" }, false), null);
  assert.equal(readInvitation({ email, role: "admin" }, true), null);
  assert.equal(readInvitation({ email: "bad@address", role: "editor" }, true), null);
  assert.equal(readInvitation({ email, role: "member", verified: true }, false), null);
});
