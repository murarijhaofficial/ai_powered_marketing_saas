import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
const scheme = "scrypt-v1";
const options = { N: 2 ** 16, r: 8, p: 2, maxmem: 72 * 1024 ** 2 };
const saltLength = 16;
const keyLength = 32;
const dummySalt = randomBytes(saltLength);
const encoded = /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{64})$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
export const sessionCookie = "__Host-session";

function deriveKey(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, keyLength, options, (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(saltLength);
  const key = await deriveKey(password, salt);
  return `${scheme}$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifyPassword(password: string, hash: string | null) {
  const match = hash?.match(encoded);
  const salt = match?.[1] ? Buffer.from(match[1], "hex") : dummySalt;
  const expected = match?.[2] ? Buffer.from(match[2], "hex") : Buffer.alloc(keyLength);
  const key = await deriveKey(password, salt);
  return timingSafeEqual(key, expected) && !!match;
}

export function readTokenDigest(token: unknown) {
  if (typeof token !== "string" || !tokenPattern.test(token) ||
      Buffer.from(token, "base64url").toString("base64url") !== token) return null;
  return digest(token);
}

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function newOpaqueToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, digest: digest(token) };
}

export const newSessionToken = newOpaqueToken;

export function readSessionDigest(cookie: string | undefined) {
  const prefix = sessionCookie + "=";
  const values = cookie?.split(";").map((part) => part.trim()).filter((part) => part.startsWith(prefix));
  if (values?.length !== 1) return null;
  return readTokenDigest(values[0]?.slice(prefix.length));
}

const emailPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function readEmail(raw: unknown) {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && email.indexOf("@") <= 64 && emailPattern.test(email) ? email : null;
}

export function readCredentials(body: unknown, registering: boolean) {
  if (!body || typeof body !== "object" || !("email" in body) || !("password" in body) ||
      Object.keys(body).length !== 2 || typeof body.email !== "string" || typeof body.password !== "string") return null;
  const email = readEmail(body.email);
  const password = readPassword(body.password, registering);
  return email && password ? { email, password } : null;
}

export function readPassword(password: unknown, enforceMinimum: boolean) {
  if (typeof password !== "string" || !password.length || Buffer.byteLength(password) > 256 ||
      /[\uD800-\uDFFF]/u.test(password) || (enforceMinimum && [...password].length < 15)) return null;
  return password;
}
