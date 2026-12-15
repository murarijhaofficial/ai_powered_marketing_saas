import type { createOAuthTransactionStore, OAuthClaim, OAuthProviderBinding, OAuthWorkspaceSession } from "./oauth-transactions.ts";
import { failure } from "./errors.ts";

type TransactionStore = Pick<ReturnType<typeof createOAuthTransactionStore>, "claim" | "finish">;
type Callback = OAuthProviderBinding & Readonly<{ state: string; code: string }>;
type TokenPolicy = Readonly<{
  endpoint: string;
  clientId: string;
  allowedScopes: readonly string[];
  requiredScopes: readonly string[];
  requiredFields: Readonly<Record<string, (value: unknown) => boolean>>;
}>;

export type OAuthTokenTransport = (request: Readonly<{
  url: string;
  method: "POST";
  redirect: "error";
  headers: Readonly<Record<string, string>>;
  body: string;
  signal: AbortSignal;
}>) => Promise<Response>;

type TokenGrant = Readonly<{
  accessToken: string;
  refreshToken: string | undefined;
  tokenType: "Bearer";
  expiresInSeconds: number;
  scopes: readonly string[];
}>;

const maxResponseBytes = 16_384;
const maxTimeoutMs = 5_000;
const maxExpirySeconds = 86_400;
const coreFields = new Set(["access_token", "refresh_token", "token_type", "expires_in", "scope"]);
const acceptedJson = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

function parseGrant(body: string, policy: TokenPolicy): TokenGrant | null {
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  if (Object.values(fields).some((field) => typeof field === "object")) return null;
  // With nested objects and arrays excluded, JSON string tokens followed by ':' are member names.
  const names = [...body.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu)]
    .filter((match) => match[1]).map((match) => JSON.parse(match[0].slice(0, -match[1]!.length)) as string);
  if (new Set(names).size !== names.length || Object.keys(fields).some((name) =>
    !coreFields.has(name) && !Object.hasOwn(policy.requiredFields, name))) return null;

  const { access_token, refresh_token, token_type, expires_in, scope } = fields;
  if (typeof access_token !== "string" || access_token.length > 4096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(access_token) ||
      (refresh_token !== undefined && (typeof refresh_token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(refresh_token))) ||
      typeof token_type !== "string" || !/^bearer$/i.test(token_type) ||
      typeof expires_in !== "number" || !Number.isSafeInteger(expires_in) || expires_in < 1 || expires_in > maxExpirySeconds ||
      typeof scope !== "string" || !/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(scope)) return null;
  const scopes = scope.split(" ");
  if (new Set(scopes).size !== scopes.length || scopes.some((item) => !policy.allowedScopes.includes(item)) ||
      policy.requiredScopes.some((item) => !scopes.includes(item)) ||
      Object.entries(policy.requiredFields).some(([name, validate]) => !Object.hasOwn(fields, name) || !validate(fields[name]))) return null;
  return { accessToken: access_token, refreshToken: refresh_token, tokenType: "Bearer", expiresInSeconds: expires_in, scopes };
}

/** Shared byte and endpoint limits for in-process OAuth fixtures. */
export async function readFixtureJson<T>(response: Response, endpoint: string, signal: AbortSignal,
  parse: (body: string) => T): Promise<T | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const bytes = new Uint8Array(maxResponseBytes);
  let length = 0;
  try {
    const declared = response.headers.get("content-length");
    if (signal.aborted || response.status !== 200 || response.redirected ||
        (response.url && response.url !== endpoint) || !acceptedJson.test(response.headers.get("content-type") ?? "") ||
        (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxResponseBytes))) return null;
    while (true) {
      const chunk = await reader.read();
      if (signal.aborted) return null;
      if (chunk.done) break;
      if (chunk.value.byteLength > bytes.length - length) return null;
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    if (declared !== null && Number(declared) !== length) return null;
    return parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
    bytes.fill(0);
  }
}

type InspectFixtureGrant<T> = (grant: TokenGrant, scope: OAuthWorkspaceSession, signal: AbortSignal,
  evidence: Readonly<{ intentId: string; expiresAtMs: number; deadline: number }>) => Promise<T | null>;

async function exchangeGrant<T extends object>(policy: TokenPolicy, redirectUri: string, claim: OAuthClaim, code: string,
  transport: OAuthTokenTransport, timeoutMs: number, scope: OAuthWorkspaceSession, inspect?: InspectFixtureGrant<T>) {
  const started = performance.now();
  const startedAtMs = Date.now();
  const deadline = Math.min(claim.deadline, started + timeoutMs);
  if (!(deadline > performance.now())) return false;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => { abort.abort(); resolve(null); }, Math.ceil(deadline - performance.now()));
    });
    const request = async () => {
      const body = new URLSearchParams({ grant_type: "authorization_code", client_id: policy.clientId,
        code, code_verifier: claim.verifier, redirect_uri: redirectUri }).toString();
      const response = await transport({ url: policy.endpoint, method: "POST", redirect: "error", body, signal: abort.signal,
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" } });
      const grant = await readFixtureJson(response, policy.endpoint, abort.signal, (body) => parseGrant(body, policy));
      if (!grant || abort.signal.aborted || performance.now() >= deadline) return null;
      if (!inspect) return true;
      const lifetime = grant.expiresInSeconds * 1000;
      const expiresAt = Math.min(claim.deadline, started + lifetime);
      const result = await inspect(grant, scope, abort.signal, {
        intentId: claim.intentId, expiresAtMs: startedAtMs + lifetime, deadline: expiresAt,
      });
      return result && performance.now() < expiresAt ? { result, expiresAt } : null;
    };
    const result = await Promise.race([timeout, request()]);
    return performance.now() < deadline ? result : null;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

const syntheticIssuer = "https://oauth.synthetic.invalid";
const syntheticPolicy: TokenPolicy = {
  endpoint: `${syntheticIssuer}/token`,
  clientId: "synthetic",
  allowedScopes: ["profile"],
  requiredScopes: ["profile"],
  requiredFields: { account_id: (value) => typeof value === "string" && /^[a-z0-9_-]{1,64}$/.test(value) },
};

/** Exchange for the existing pinned synthetic provider. */
export function createSyntheticCodeExchange(store: TransactionStore, binding: OAuthProviderBinding,
  transport: OAuthTokenTransport, timeoutMs = maxTimeoutMs) {
  if (binding.provider !== "synthetic" || binding.issuer !== syntheticIssuer) throw failure("configuration");
  return createFixtureCodeExchange(store, binding, syntheticPolicy, transport, timeoutMs);
}

/** Internal bounded exchange for test fixtures with pinned, non-resolving destinations. */
export function createFixtureCodeExchange<T extends object = never>(store: TransactionStore, binding: OAuthProviderBinding,
  policy: TokenPolicy, transport: OAuthTokenTransport, timeoutMs = maxTimeoutMs, inspect?: InspectFixtureGrant<T>) {
  const { provider, issuer, redirectUri } = binding;
  const endpoint = URL.parse(policy.endpoint);
  if (process.env.NODE_ENV !== "test" || !endpoint || endpoint.protocol !== "https:" ||
      !endpoint.hostname.endsWith(".invalid") || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      typeof transport !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) {
    throw failure("configuration");
  }
  return async function exchange(scope: OAuthWorkspaceSession, callback: Callback): Promise<boolean | T> {
    const { code, state } = callback;
    if (process.env.NODE_ENV !== "test" || callback.provider !== provider || callback.issuer !== issuer ||
        callback.redirectUri !== redirectUri || typeof code !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(code)) return false;
    try {
      // Claim commits before verifier use. A lost commit acknowledgment never reaches transport.
      const claim = await store.claim(scope, { state, provider, issuer: callback.issuer, redirectUri });
      if (!claim) return false;
      const accepted = await exchangeGrant(policy, redirectUri, claim, code, transport, timeoutMs, scope, inspect);
      const finished = await store.finish(scope, claim.intentId, accepted ? "completed" : "failed");
      if (!finished || !accepted || process.env.NODE_ENV !== "test") return false;
      return accepted === true || (performance.now() < accepted.expiresAt && accepted.result);
    } catch {
      return false;
    }
  };
}
