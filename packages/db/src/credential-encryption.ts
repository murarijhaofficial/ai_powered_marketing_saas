import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { providerIds } from "@marketing/contracts";
import type { ProviderId } from "@marketing/contracts";

const version = 1;
const algorithm = "aes-256-gcm";
const keyBytes = 32;
const nonceBytes = 12;
const tagBytes = 16;
const maxCredentialBytes = 64 * 1024;
const keyIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const purposePattern = /^[a-z][a-z0-9_]{0,63}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const providers = new Set<string>([...providerIds, "synthetic"]);

type CredentialContext = Readonly<{
  organizationId: string;
  workspaceId: string;
  connectionId: string;
  provider: ProviderId | "synthetic";
  purpose: string;
}>;

type CredentialEnvelope = Readonly<{
  version: typeof version;
  algorithm: typeof algorithm;
  keyId: string;
  nonce: string;
  ciphertext: string;
  tag: string;
}>;

function invalidData(): never {
  throw new Error("Invalid credential data.");
}

/** Read only declared own data fields from a plain object. */
function fields<Names extends string>(value: unknown, names: readonly Names[]): Record<Names, unknown> {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== names.length) invalidData();
  const result = Object.create(null) as Record<Names, unknown>;
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) invalidData();
    result[name] = descriptor.value;
  }
  return result;
}

function identifier(value: unknown, pattern: RegExp) {
  if (typeof value !== "string" || !pattern.test(value)) invalidData();
  return value;
}

function decode(value: unknown, minBytes: number, maxBytes = minBytes) {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes * 4 / 3)) invalidData();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length < minBytes || bytes.length > maxBytes || bytes.toString("base64url") !== value) {
    bytes.fill(0);
    invalidData();
  }
  return bytes;
}

function readKeyRing(configuration: unknown) {
  const ring = fields(configuration, ["activeKeyId", "keys"]);
  const activeKeyId = identifier(ring.activeKeyId, keyIdPattern);
  const entries = ring.keys;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 32 ||
      Reflect.ownKeys(entries).length !== entries.length + 1) invalidData();
  const keys = new Map<string, KeyObject>();
  for (let index = 0; index < entries.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(entries, index);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) invalidData();
    const entry = fields(descriptor.value, ["id", "key"]);
    const id = identifier(entry.id, keyIdPattern);
    if (keys.has(id)) invalidData();
    const bytes = decode(entry.key, keyBytes);
    try {
      const key = createSecretKey(bytes);
      for (const existing of keys.values()) {
        if (key.equals(existing)) invalidData();
      }
      keys.set(id, key);
    } finally {
      bytes.fill(0);
    }
  }
  const activeKey = keys.get(activeKeyId);
  if (!activeKey) invalidData();
  return { activeKeyId, activeKey, keys };
}

function additionalData(context: CredentialContext, keyId: string) {
  const scope = fields(context, ["organizationId", "workspaceId", "connectionId", "provider", "purpose"]);
  if (typeof scope.provider !== "string" || !providers.has(scope.provider)) invalidData();
  // Organization is the stable tenant identity. Physical shard placement can change independently.
  return Buffer.from(JSON.stringify([
    "marketing-saas/provider-credential", version, algorithm, keyId,
    identifier(scope.organizationId, uuidPattern).toLowerCase(),
    identifier(scope.workspaceId, uuidPattern).toLowerCase(),
    identifier(scope.connectionId, uuidPattern).toLowerCase(),
    scope.provider, identifier(scope.purpose, purposePattern),
  ]), "utf8");
}

/**
 * Internal primitive for server-owned configuration and an already-authorized connection scope.
 * The caller owns the input plaintext and any authenticated plaintext returned by decrypt.
 */
export function createCredentialCipher(configuration: unknown) {
  let ring: ReturnType<typeof readKeyRing>;
  try {
    ring = readKeyRing(configuration);
  } catch {
    throw new Error("Credential encryption configuration is invalid.");
  }

  return Object.freeze({
    activeKeyId: ring.activeKeyId,

    encrypt(context: CredentialContext, plaintext: Buffer): CredentialEnvelope {
      try {
        if (!Buffer.isBuffer(plaintext) || plaintext.length < 1 || plaintext.length > maxCredentialBytes) invalidData();
        const aad = additionalData(context, ring.activeKeyId);
        const nonce = randomBytes(nonceBytes);
        const cipher = createCipheriv(algorithm, ring.activeKey, nonce, { authTagLength: tagBytes });
        cipher.setAAD(aad);
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        return Object.freeze({
          version, algorithm, keyId: ring.activeKeyId, nonce: nonce.toString("base64url"),
          ciphertext: ciphertext.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"),
        });
      } catch {
        throw new Error("Credential encryption operation failed.");
      }
    },

    decrypt(context: CredentialContext, envelope: unknown): Buffer {
      try {
        const data = fields(envelope, ["version", "algorithm", "keyId", "nonce", "ciphertext", "tag"]);
        if (data.version !== version || data.algorithm !== algorithm) invalidData();
        const keyId = identifier(data.keyId, keyIdPattern);
        const key = ring.keys.get(keyId);
        if (!key) invalidData();
        const aad = additionalData(context, keyId);
        const nonce = decode(data.nonce, nonceBytes);
        const tag = decode(data.tag, tagBytes);
        const ciphertext = decode(data.ciphertext, 1, maxCredentialBytes);
        const decipher = createDecipheriv(algorithm, key, nonce, { authTagLength: tagBytes });
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        const plaintext = decipher.update(ciphertext);
        try {
          // GCM update can produce unauthenticated bytes. Expose them only after final verifies the tag.
          const final = decipher.final();
          try { return Buffer.concat([plaintext, final]); }
          finally { final.fill(0); }
        } finally {
          plaintext.fill(0);
        }
      } catch {
        throw new Error("Credential encryption operation failed.");
      }
    },
  });
}
