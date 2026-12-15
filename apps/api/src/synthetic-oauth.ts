import { createCipheriv, createDecipheriv, createHmac, createSecretKey, randomBytes } from "node:crypto";
import { createProviderRegistry } from "@marketing/contracts";
import { createSyntheticOAuthStore } from "@marketing/db";
import express from "express";
import type { Request, Response, Router } from "express";
import type { AuthOptions } from "./auth.ts";
import { readSessionDigest } from "./auth-crypto.ts";
import { browserAccess, error, handleBodyError, jsonBody, requestId, unauthenticated } from "./http-security.ts";
import { readField, readId } from "./tenant-input.ts";

const provider = "synthetic";
const issuer = "https://oauth.synthetic.invalid";
const callbackPath = "/v1/oauth/synthetic/callback";
const cancelPath = "/v1/oauth/synthetic/cancel";
const startPath = "/v1/organizations/:organizationId/workspaces/:workspaceId/oauth/synthetic/start";
const allowedCallbackKeys = new Set(["state", "iss", "code", "error"]);
const nonceLength = 12;
const tagLength = 16;
const proofLength = 43;
const uuidLength = 36;
const envelopeLength = nonceLength + proofLength + 2 * uuidLength + tagLength;

export function configureSyntheticOAuth(env: NodeJS.ProcessEnv, transport?: Parameters<typeof createSyntheticOAuthStore>[3]) {
  const keyHex = env.OAUTH_SYNTHETIC_VERIFIER_KEY;
  const redirectUri = env.OAUTH_SYNTHETIC_REDIRECT_URI;
  if (keyHex === undefined && redirectUri === undefined) return undefined;
  if (env.NODE_ENV !== "test" || process.env.NODE_ENV !== "test" || !keyHex || !/^[a-f0-9]{64}$/.test(keyHex)) {
    throw new Error("Invalid environment variables: OAUTH_SYNTHETIC_VERIFIER_KEY");
  }
  const redirect = redirectUri && URL.parse(redirectUri);
  if (!redirect || redirect.protocol !== "https:" || redirectUri !== redirect.origin + callbackPath) {
    throw new Error("Invalid environment variables: OAUTH_SYNTHETIC_REDIRECT_URI");
  }
  const registry = createProviderRegistry([{ id: provider, displayName: "Synthetic OAuth", enabled: true,
    synthetic: true, accountTypes: [], resourceTypes: [], authentication: ["oauth2"], capabilities: [],
    configuration: [], adapterVersion: 1 }], env.NODE_ENV);
  const verifierKey = Buffer.from(keyHex, "hex");
  try {
    const stateKey = createSecretKey(createHmac("sha256", verifierKey)
      .update("marketing-saas/synthetic-oauth-state/v1").digest());
    const store = createSyntheticOAuthStore(env, { provider, issuer, redirectUri }, verifierKey, transport);
    return { store, registry, stateKey, redirectUri, callbackHost: redirect.host };
  } finally {
    verifierKey.fill(0);
  }
}

export type SyntheticOAuth = NonNullable<ReturnType<typeof configureSyntheticOAuth>>;

export function createSyntheticOAuthRouter(auth: AuthOptions, oauth: SyntheticOAuth): Router {
  const { registry, ...fixture } = oauth;
  return createOAuthFixtureRouter(auth, fixture, {
    provider, issuer, callbackPath, cancelPath, startPath,
    enabled: () => !!registry.get(provider)?.authentication.includes("oauth2"),
    authorizationEndpoint: issuer + "/authorize",
    authorizationParameters: { client_id: "synthetic", scope: "profile" },
  });
}

type FixtureProfile = Readonly<{
  provider: string;
  issuer: string;
  callbackPath: string;
  cancelPath: string;
  startPath: string;
  enabled: () => boolean;
  authorizationEndpoint: string;
  authorizationParameters: Readonly<Record<string, string>>;
  activation?: Readonly<{
    path: string;
    run: (scope: Parameters<SyntheticOAuth["store"]["start"]>[0], selection: unknown) => Promise<object | null>;
  }>;
}>;

/** Shared by local fixtures. The API only mounts the pinned synthetic profile. */
type FixtureStore = SyntheticOAuth["store"];

export function createOAuthFixtureRouter<T extends object = never>(auth: AuthOptions,
  oauth: Omit<SyntheticOAuth, "registry" | "store"> & { store: Omit<FixtureStore, "exchange"> & {
    exchange: (...args: Parameters<FixtureStore["exchange"]>) => Promise<boolean | T>;
  } },
  profile: FixtureProfile): Router {
  if (process.env.NODE_ENV !== "test" || auth.config.NODE_ENV !== "test") {
    throw new Error("OAuth fixtures require test mode");
  }
  const router = express.Router({ caseSensitive: true, strict: true });
  const { store, stateKey, redirectUri, callbackHost } = oauth;
  const { provider, issuer, callbackPath, cancelPath, startPath, activation } = profile;
  router.use((_request, _response, next) => {
    next(process.env.NODE_ENV === "test" ? undefined : "router");
  });
  const browser = browserAccess(auth.config.AUTH_ORIGIN, "POST");
  const invalid = (response: Response) => error(response, 400, "INVALID_REQUEST", "Invalid OAuth request.");

  // Carry the initiating scope across workspace switches without disclosing it to the provider.
  function seal(state: string, organizationId: string, workspaceId: string, sessionDigest: string) {
    const nonce = randomBytes(nonceLength);
    const cipher = createCipheriv("aes-256-gcm", stateKey, nonce).setAAD(Buffer.from(sessionDigest));
    const ciphertext = cipher.update(state + organizationId + workspaceId, "ascii");
    return Buffer.concat([nonce, ciphertext, cipher.final(), cipher.getAuthTag()]).toString("base64url");
  }

  function open(value: unknown, sessionDigest: string) {
    if (typeof value !== "string" || value.length !== Math.ceil(envelopeLength * 4 / 3)) return null;
    const bytes = Buffer.from(value, "base64url");
    if (bytes.length !== envelopeLength || bytes.toString("base64url") !== value) return null;
    const decipher = createDecipheriv("aes-256-gcm", stateKey, bytes.subarray(0, nonceLength))
      .setAAD(Buffer.from(sessionDigest)).setAuthTag(bytes.subarray(-tagLength));
    let decoded: string;
    try {
      decoded = Buffer.concat([decipher.update(bytes.subarray(nonceLength, -tagLength)), decipher.final()]).toString("ascii");
    } catch {
      return null;
    }
    const workspaceOffset = proofLength + uuidLength;
    return { state: decoded.slice(0, proofLength), organizationId: decoded.slice(proofLength, workspaceOffset),
      workspaceId: decoded.slice(workspaceOffset) };
  }

  router.options([startPath, cancelPath], browser);
  if (activation) {
    router.options(activation.path, browser);
    router.post(activation.path, browser, jsonBody, async (request, response) => {
      const sessionDigest = readSessionDigest(request.headers.cookie);
      if (!sessionDigest) return unauthenticated(response);
      const organizationId = readId(request.params.organizationId);
      const workspaceId = readId(request.params.workspaceId);
      if (!organizationId || !workspaceId || request.originalUrl.includes("?")) return invalid(response);
      if (!profile.enabled()) return error(response, 404, "NOT_FOUND", "Provider unavailable.");
      const result = await activation.run({ sessionDigest, organizationId, workspaceId,
        requestId: requestId(response) }, request.body);
      if (!result) return error(response, 400, "INVALID_REQUEST", "Fixture activation unavailable.");
      response.json(result);
    });
  }
  router.post(startPath, browser, async (request, response) => {
    const sessionDigest = readSessionDigest(request.headers.cookie);
    if (!sessionDigest) return unauthenticated(response);
    const organizationId = readId(request.params.organizationId);
    const workspaceId = readId(request.params.workspaceId);
    if (!organizationId || !workspaceId || request.originalUrl.includes("?")) return invalid(response);
    if (!profile.enabled()) {
      return error(response, 404, "NOT_FOUND", "Provider unavailable.");
    }
    const intent = await store.start({ sessionDigest, organizationId, workspaceId, requestId: requestId(response) });
    if (!intent) return error(response, 403, "FORBIDDEN", "OAuth authorization unavailable.");
    const destination = new URL(profile.authorizationEndpoint);
    destination.search = new URLSearchParams({ ...profile.authorizationParameters, response_type: "code",
      redirect_uri: redirectUri, state: seal(intent.state, organizationId, workspaceId, sessionDigest),
      code_challenge: intent.challenge, code_challenge_method: intent.challengeMethod }).toString();
    response.json({ authorizationUrl: destination.href });
  });

  router.get(callbackPath, async (request, response) => {
    const [path, query] = splitTarget(request);
    if (request.method !== "GET" || !request.secure || request.get("Host") !== callbackHost || path !== callbackPath) {
      return invalid(response);
    }
    const sessionDigest = readSessionDigest(request.headers.cookie);
    if (!sessionDigest) return unauthenticated(response);
    const params = parseCallback(query, issuer);
    if (!params) return invalid(response);
    const intent = open(params.get("state"), sessionDigest);
    if (!intent) return invalid(response);
    const { organizationId, workspaceId, state } = intent;
    const scope = { organizationId, workspaceId, sessionDigest, requestId: requestId(response) };
    if (params.has("error")) {
      if (!await store.cancel(scope, state)) return invalid(response);
      response.json({ status: "denied" });
      return;
    }
    const result = await store.exchange(scope, { provider, issuer: params.get("iss")!, redirectUri, state, code: params.get("code")! });
    if (!result) {
      return error(response, 400, "INVALID_REQUEST", "OAuth authorization unavailable. Start a new authorization.");
    }
    response.json(result === true ? { status: "completed" } : { status: "completed", discovery: result });
  });

  router.post(cancelPath, browser, jsonBody, async (request, response) => {
    const sessionDigest = readSessionDigest(request.headers.cookie);
    if (!sessionDigest) return unauthenticated(response);
    const intent = open(readField(request.body, "state"), sessionDigest);
    if (!intent || request.originalUrl.includes("?")) return invalid(response);
    const { organizationId, workspaceId, state } = intent;
    if (!await store.cancel({ organizationId, workspaceId, sessionDigest, requestId: requestId(response) }, state)) {
      return invalid(response);
    }
    response.status(204).end();
  });
  router.use(handleBodyError);
  return router;
}

function splitTarget(request: Request) {
  const target = request.originalUrl;
  const queryStart = target.indexOf("?");
  return queryStart < 0 ? [target, ""] as const : [target.slice(0, queryStart), target.slice(queryStart + 1)] as const;
}

function parseCallback(query: string, issuer: string) {
  if (!query || query.length > 1024) return null;
  const params = new Map<string, string>();
  try {
    for (const pair of query.split("&")) {
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);
      if (separator < 1 || !allowedCallbackKeys.has(name) || params.has(name)) return null;
      params.set(name, decodeURIComponent(pair.slice(separator + 1).replaceAll("+", " ")));
    }
  } catch {
    return null;
  }
  const code = params.get("code");
  const denial = params.get("error");
  if (params.size !== 3 || !params.has("state") || params.get("iss") !== issuer ||
      (code !== undefined ? !/^[A-Za-z0-9_-]{1,256}$/.test(code) : denial !== "access_denied")) return null;
  return params;
}
