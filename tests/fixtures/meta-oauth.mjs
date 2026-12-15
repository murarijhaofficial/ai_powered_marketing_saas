import { createHash, createHmac, randomBytes } from "node:crypto";
import { createOAuthFixtureRouter } from "../../apps/api/dist/synthetic-oauth.js";
import { metaOAuthContract } from "../../packages/config/dist/index.js";
import { hasMetaCapabilityPermissions, metaCapabilityPermissions } from "../../packages/contracts/dist/index.js";
import { createFixtureCodeExchange } from "../../packages/db/dist/oauth-token-exchange.js";
import { createOAuthTransactionStore } from "../../packages/db/dist/oauth-transactions.js";
import { createFixtureDiscovery, graphRoot } from "./meta-discovery.mjs";

const issuer = "https://meta-login.fixture.invalid";
const callbackPath = metaOAuthContract.callbackPath;
const callbackHost = "meta-client.fixture.invalid";
const redirectUri = "https://" + callbackHost + callbackPath;
const authorizationEndpoint = issuer + "/" + metaOAuthContract.graphVersion + "/dialog/oauth";
const tokenEndpoint = graphRoot + "/oauth/access_token";
const permission = metaCapabilityPermissions.facebook.account_discovery[0];
const discoveryScopes = [...new Set(Object.values(metaCapabilityPermissions)
  .flatMap((capabilities) => Object.values(capabilities).flat()))];
const challengePattern = /^[A-Za-z0-9_-]{43}$/;

export function createMetaOAuthFixture({ auth, control, key, appId = "101", configId = "202",
  requested = [permission], approved = [permission], granted = [permission], timeoutMs = 500,
  onExchange = () => {}, clock = Date.now, discovery }) {
  if (process.env.NODE_ENV !== "test" || auth.config.NODE_ENV !== "test") throw new Error("Meta fixture requires test mode");
  const provider = "meta-fixture";
  const profile = { provider, issuer, callbackPath, authorizationEndpoint, enabled: () => true,
    cancelPath: "/v1/oauth/meta/cancel",
    startPath: "/v1/organizations/:organizationId/workspaces/:workspaceId/oauth/meta/start",
    authorizationParameters: { client_id: appId, config_id: configId } };
  const binding = { provider, issuer, redirectUri };
  const configuration = JSON.stringify([provider, issuer, redirectUri, appId, configId, metaOAuthContract.graphVersion]);
  const deriveKey = (purpose) => createHmac("sha256", key).update(purpose).update(configuration).digest();
  const verifierKey = deriveKey("meta-fixture/verifier/v1");
  const store = createOAuthTransactionStore(control, binding, verifierKey);
  verifierKey.fill(0);
  const codes = new Map();
  const requestedPermissions = new Set(requested);
  const approvedPermissions = new Set(approved);
  const inspect = discovery && createFixtureDiscovery(discovery, requestedPermissions, approvedPermissions);
  const policy = { endpoint: tokenEndpoint, clientId: appId,
    allowedScopes: discovery ? discoveryScopes : [permission], requiredScopes: [permission],
    requiredFields: { app_id: (value) => value === appId, account_id: (value) => value === "fixture-user" } };
  const exchange = createFixtureCodeExchange(store, binding, policy, async (request) => {
    if (request.url !== tokenEndpoint || request.method !== "POST" || request.redirect !== "error" || request.signal.aborted) {
      return new Response(null, { status: 400 });
    }
    const fields = new URLSearchParams(request.body);
    const code = fields.get("code");
    const proof = codes.get(code);
    codes.delete(code);
    const verifier = fields.get("code_verifier");
    if (!proof || proof.expiresAt <= clock() || fields.size !== 5 ||
        fields.get("grant_type") !== "authorization_code" || fields.get("client_id") !== appId ||
        fields.get("redirect_uri") !== redirectUri || !challengePattern.test(verifier ?? "") ||
        createHash("sha256").update(verifier).digest("base64url") !== proof.challenge) {
      return new Response(null, { status: 400 });
    }
    const grantedPermissions = new Set(granted);
    if (!hasMetaCapabilityPermissions("facebook", "account_discovery", {
      requested: requestedPermissions, granted: grantedPermissions, approved: approvedPermissions,
    })) return new Response(null, { status: 403 });
    const response = await onExchange(request);
    return response ?? Response.json({ access_token: "fixture-access", token_type: "Bearer", expires_in: 60,
      scope: [...grantedPermissions].join(" "), app_id: appId, account_id: "fixture-user" });
  }, timeoutMs, inspect);
  const router = createOAuthFixtureRouter(auth, { store: { ...store, exchange }, callbackHost, redirectUri,
    stateKey: deriveKey("meta-fixture/state/v1") }, profile);

  // This represents the provider fixture issuing evidence after checking the authorize request.
  function authorize(url, { denied = false, expiresInMs = 60_000 } = {}) {
    if (process.env.NODE_ENV !== "test") throw new Error("Meta fixture requires test mode");
    const destination = new URL(url);
    const params = destination.searchParams;
    const challenge = params.get("code_challenge");
    const state = params.get("state");
    if (destination.origin + destination.pathname !== authorizationEndpoint || destination.username ||
        destination.password || destination.hash || params.size !== 7 || !state ||
        params.get("client_id") !== appId || params.get("config_id") !== configId ||
        params.get("response_type") !== "code" || params.get("redirect_uri") !== redirectUri ||
        params.get("code_challenge_method") !== "S256" || !challengePattern.test(challenge ?? "")) {
      throw new Error("Invalid Meta fixture authorization");
    }
    if (denied) return new URLSearchParams({ state, iss: issuer, error: "access_denied" });
    const code = randomBytes(24).toString("base64url");
    codes.set(code, { challenge, expiresAt: clock() + expiresInMs });
    return new URLSearchParams({ state, iss: issuer, code });
  }

  return { router, authorize, callbackPath, callbackHost };
}
