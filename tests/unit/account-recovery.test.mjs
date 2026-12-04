import assert from "node:assert/strict";
import { test } from "node:test";
import { newOpaqueToken } from "../../apps/api/src/auth-crypto.ts";
import { readPasswordReset } from "../../apps/api/src/auth.ts";

test("password reset input requires a canonical token and the registration password policy", () => {
  const { token, digest } = newOpaqueToken();
  const password = "  synthetic passphrase  ";
  assert.deepEqual(readPasswordReset({ token, password }), { token: digest, password });
  for (const body of [
    { token: token + "=", password }, { token, password: "short" }, { token, password: "x".repeat(257) },
    { token, password: "unpaired surrogate \uD800" }, { token, password, email: "a@example.test" },
    { token, password, actorId: "spoofed" }, null,
  ]) {
    assert.equal(readPasswordReset(body), null);
  }
});
