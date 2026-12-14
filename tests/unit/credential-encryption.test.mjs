import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { inspect } from "node:util";
import { createCredentialCipher } from "../../packages/db/dist/credential-encryption.js";

const context = Object.freeze({
  organizationId: randomUUID(), workspaceId: randomUUID(), connectionId: randomUUID(),
  provider: "synthetic", purpose: "access_token",
});
const credential = () => Buffer.from("synthetic-credential\0with-binary-\xff", "latin1");
const newKey = (id) => ({ id, key: randomBytes(32).toString("base64url") });
const configure = (entry) => ({ activeKeyId: entry.id, keys: [entry] });
const operationError = { message: "Credential encryption operation failed." };
const configurationError = { message: "Credential encryption configuration is invalid." };

function modified(value) {
  const bytes = Buffer.from(value, "base64url");
  bytes[0] ^= 1;
  return bytes.toString("base64url");
}

test("credential encryption round-trips binary data with canonical scope and envelope fields", () => {
  const entry = newKey("key_v1");
  const cipher = createCredentialCipher(configure(entry));
  const plaintext = credential();
  const envelope = cipher.encrypt(context, plaintext);
  assert.deepEqual(Object.keys(envelope).sort(), ["algorithm", "ciphertext", "keyId", "nonce", "tag", "version"]);
  assert.equal(envelope.version, 1);
  assert.equal(envelope.algorithm, "aes-256-gcm");
  assert.equal(envelope.keyId, entry.id);
  assert.equal(Buffer.from(envelope.nonce, "base64url").length, 12);
  assert.equal(Buffer.from(envelope.tag, "base64url").length, 16);
  assert.equal(Object.isFrozen(envelope), true);
  const equivalentContext = {
    purpose: context.purpose, provider: context.provider, connectionId: context.connectionId.toUpperCase(),
    workspaceId: context.workspaceId.toUpperCase(), organizationId: context.organizationId.toUpperCase(),
  };
  assert.deepEqual(cipher.decrypt(equivalentContext, JSON.parse(JSON.stringify(envelope))), plaintext);
  assert.deepEqual(plaintext, credential());
});

test("repeated writes use distinct random nonces with the same plaintext, key and scope", () => {
  const cipher = createCredentialCipher(configure(newKey("active")));
  const plaintext = credential();
  const writes = Array.from({ length: 128 }, () => cipher.encrypt(context, plaintext));
  assert.equal(new Set(writes.map(({ nonce }) => nonce)).size, writes.length);
  assert.equal(new Set(writes.map(({ ciphertext }) => ciphertext)).size, writes.length);
});

test("credential decryption authenticates ciphertext, nonce, tag and key ID", () => {
  const entry = newKey("active");
  const cipher = createCredentialCipher(configure(entry));
  const envelope = cipher.encrypt(context, credential());
  for (const field of ["ciphertext", "nonce", "tag"]) {
    assert.throws(() => cipher.decrypt(context, { ...envelope, [field]: modified(envelope[field]) }), operationError);
  }
  const alternate = { ...entry, id: "other" };
  const otherCipher = createCredentialCipher(configure(alternate));
  assert.throws(() => otherCipher.decrypt(context, { ...envelope, keyId: alternate.id }), operationError);
});

test("credential decryption rejects substitution of any connection scope member", () => {
  const cipher = createCredentialCipher(configure(newKey("active")));
  const envelope = cipher.encrypt(context, credential());
  for (const replacement of [
    { organizationId: randomUUID() }, { workspaceId: randomUUID() }, { connectionId: randomUUID() },
    { provider: "facebook" }, { purpose: "refresh_token" },
  ]) {
    assert.throws(() => cipher.decrypt({ ...context, ...replacement }, envelope), operationError);
  }
  for (const invalid of [{ connectionId: "not-a-uuid" }, { provider: "unknown" }, { purpose: "access token" }]) {
    assert.throws(() => cipher.encrypt({ ...context, ...invalid }, credential()), operationError);
  }
});

test("only the active key encrypts while a configured historical key still decrypts", () => {
  const historical = newKey("key_v1");
  const active = newKey("key_v2");
  const plaintext = credential();
  const previousEnvelope = createCredentialCipher(configure(historical)).encrypt(context, plaintext);
  const updated = createCredentialCipher({ activeKeyId: active.id, keys: [historical, active] });
  assert.equal(updated.encrypt(context, plaintext).keyId, active.id);
  assert.deepEqual(updated.decrypt(context, previousEnvelope), plaintext);
  assert.throws(() => createCredentialCipher(configure(active)).decrypt(context, previousEnvelope), operationError);
  const wrongKey = createCredentialCipher(configure(newKey(historical.id)));
  assert.throws(() => wrongKey.decrypt(context, previousEnvelope), operationError);
});

test("key-ring configuration is strictly validated and isolated from later caller mutations", () => {
  const entry = newKey("active");
  for (const configuration of [
    undefined, null, [], {}, { ...configure(entry), extra: true }, { activeKeyId: "other", keys: [entry] },
    { activeKeyId: "active", keys: [] }, { activeKeyId: "active", keys: new Array(1) },
    { activeKeyId: "active", keys: [entry, newKey("active")] },
    { activeKeyId: "active", keys: [entry, { ...entry, id: "alias" }] },
    configure({ ...entry, id: "invalid key" }), configure({ ...entry, key: entry.key + "=" }),
    configure({ ...entry, key: randomBytes(31).toString("base64url") }),
    configure({ ...entry, key: randomBytes(33).toString("base64url") }),
    configure({ ...entry, key: entry.key + "\n" }), configure({ ...entry, extra: true }),
  ]) {
    assert.throws(() => createCredentialCipher(configuration), configurationError);
  }
  const configuration = configure(entry);
  const cipher = createCredentialCipher(configuration);
  const envelope = cipher.encrypt(context, credential());
  configuration.activeKeyId = "unavailable";
  entry.key = newKey(entry.id).key;
  configuration.keys.length = 0;
  assert.deepEqual(cipher.decrypt(context, envelope), credential());
  assert.equal(cipher.encrypt(context, credential()).keyId, "active");
});

test("malformed and unsupported envelopes and out-of-range plaintext fail closed", () => {
  const cipher = createCredentialCipher(configure(newKey("active")));
  const envelope = cipher.encrypt(context, credential());
  let readAccessor = false;
  const accessor = { ...envelope, get tag() { readAccessor = true; return envelope.tag; } };
  const { tag, ...withoutTag } = envelope;
  for (const malformed of [
    null, [], {}, withoutTag, accessor, Object.create(envelope), { ...envelope, extra: false },
    { ...envelope, version: 2 }, { ...envelope, version: "1" }, { ...envelope, algorithm: "aes-128-gcm" },
    { ...envelope, keyId: "" }, { ...envelope, nonce: envelope.nonce.slice(1) },
    { ...envelope, tag: tag + "=" }, { ...envelope, tag: tag.slice(1) },
    { ...envelope, ciphertext: "" }, { ...envelope, ciphertext: "not+base64/url" },
    { ...envelope, ciphertext: Buffer.alloc(64 * 1024 + 1).toString("base64url") },
  ]) {
    assert.throws(() => cipher.decrypt(context, malformed), operationError);
  }
  assert.equal(readAccessor, false);
  for (const invalid of ["synthetic", Buffer.alloc(0), Buffer.alloc(64 * 1024 + 1)]) {
    assert.throws(() => cipher.encrypt(context, invalid), operationError);
  }
  const limit = Buffer.alloc(64 * 1024, 1);
  assert.deepEqual(cipher.decrypt(context, cipher.encrypt(context, limit)), limit);
});

test("credential errors expose fixed messages with no original cause or secret values", () => {
  const entry = newKey("active");
  const cipher = createCredentialCipher(configure(entry));
  const marker = "synthetic-secret-error-marker";
  const plaintext = Buffer.from(marker);
  const envelope = cipher.encrypt(context, plaintext);
  const cases = [
    [() => createCredentialCipher({ get activeKeyId() { throw new Error(marker); }, keys: [entry] }), configurationError],
    [() => cipher.encrypt({ ...context, purpose: marker + " " }, plaintext), operationError],
    [() => cipher.decrypt(context, { ...envelope, ciphertext: marker + "!" }), operationError],
    [() => cipher.decrypt(context, { ...envelope, tag: modified(envelope.tag) }), operationError],
  ];
  for (const [run, expected] of cases) {
    assert.throws(run, (error) => {
      assert.equal(error.message, expected.message);
      assert.equal(Object.hasOwn(error, "cause"), false);
      assert.equal(inspect(error).includes(marker), false);
      assert.equal(inspect(error).includes(entry.key), false);
      return true;
    });
  }
  assert.equal(JSON.stringify(envelope).includes(marker), false);
  assert.equal(inspect(cipher).includes(entry.key), false);
});
