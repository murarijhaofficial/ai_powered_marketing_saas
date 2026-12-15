import assert from "node:assert/strict";
import { test } from "node:test";
import { metaOAuthContract, readMetaOAuthEnv } from "../../packages/config/dist/index.js";
import { hasMetaCapabilityPermissions, metaCapabilityPermissions, providerRegistry } from "../../packages/contracts/dist/index.js";

const fixture = {
  PROVIDER_META_APP_ID: "9007199254740993",
  PROVIDER_META_LOGIN_CONFIG_ID: "456",
  PROVIDER_META_REDIRECT_URI: "https://api.example.test/v1/oauth/meta/callback",
};

test("Meta validates optional inert configuration and pins the selected endpoints", () => {
  assert.equal(readMetaOAuthEnv({}), undefined);
  assert.deepEqual(readMetaOAuthEnv(fixture), { appId: "9007199254740993", loginConfigId: "456",
    redirectUri: fixture.PROVIDER_META_REDIRECT_URI });
  assert.deepEqual(metaOAuthContract, {
    enabled: false, flow: "facebook_login_for_business_user_token", graphVersion: "v26.0",
    authorizationEndpoint: "https://www.facebook.com/v26.0/dialog/oauth",
    graphBaseUrl: "https://graph.facebook.com/v26.0",
    tokenEndpoint: "https://graph.facebook.com/v26.0/oauth/access_token",
    tokenInspectionEndpoint: "https://graph.facebook.com/v26.0/debug_token",
    callbackPath: "/v1/oauth/meta/callback", responseType: "code", pkce: "undocumented",
  });
  assert.ok(Object.isFrozen(metaOAuthContract));
});

test("Meta rejects partial configuration, invalid IDs, and endpoint or activation overrides", () => {
  assert.throws(() => readMetaOAuthEnv({ PROVIDER_META_APP_ID: "123" }), /PROVIDER_META_LOGIN_CONFIG_ID/);
  for (const invalid of ["", "00", "-1", "1e5", " 123", "123\n"]) {
    assert.throws(() => readMetaOAuthEnv({ ...fixture, PROVIDER_META_APP_ID: invalid }), /PROVIDER_META_APP_ID/);
    assert.throws(() => readMetaOAuthEnv({ ...fixture, PROVIDER_META_LOGIN_CONFIG_ID: invalid }), /PROVIDER_META_LOGIN_CONFIG_ID/);
  }
  for (const name of ["ENABLED", "GRAPH_VERSION", "TOKEN_ENDPOINT", "APP_SECRET", "FIXTURE_TRANSPORT"]) {
    assert.throws(() => readMetaOAuthEnv({ ...fixture, [`PROVIDER_META_${name}`]: "private-sentinel" }), {
      message: "Invalid environment variables: PROVIDER_META_* contains unsupported settings",
    });
  }
});

test("Meta requires the exact configured HTTPS callback URI", () => {
  const uri = fixture.PROVIDER_META_REDIRECT_URI;
  for (const invalid of [uri.replace("https:", "http:"), uri + "?", uri + "#", uri + "/", uri + "\n",
    uri.replace("api.example.test", "user@api.example.test"), uri.replace("api.example.test", "127.0.0.1"),
    uri.replace("/meta/", "/other/../meta/"), uri.replace("/meta/", "/%6deta/"), uri.replace("https://", "https:\\\\")]) {
    assert.throws(() => readMetaOAuthEnv({ ...fixture, PROVIDER_META_REDIRECT_URI: invalid }), /PROVIDER_META_REDIRECT_URI/);
  }
});

test("Meta permission eligibility requires distinct request, grant and approval evidence", () => {
  assert.deepEqual(metaCapabilityPermissions, {
    facebook: {
      account_discovery: ["pages_show_list"],
      organic_publishing: ["pages_show_list", "pages_read_engagement", "pages_manage_posts"],
      analytics: ["pages_show_list", "pages_read_engagement", "read_insights"],
    },
    instagram: {
      account_discovery: ["pages_show_list", "pages_read_engagement", "instagram_basic"],
      organic_publishing: ["pages_show_list", "pages_read_engagement", "instagram_basic", "instagram_content_publish"],
      analytics: ["pages_show_list", "pages_read_engagement", "instagram_basic", "instagram_manage_insights"],
    },
  });
  for (const [provider, capabilities] of Object.entries(metaCapabilityPermissions)) {
    for (const [capability, scopes] of Object.entries(capabilities)) {
      const all = new Set(scopes);
      const evidence = { requested: all, granted: all, approved: all };
      assert.equal(hasMetaCapabilityPermissions(provider, capability, evidence), true);
      const missingScope = new Set(scopes.slice(0, -1));
      for (const field of Object.keys(evidence)) {
        assert.equal(hasMetaCapabilityPermissions(provider, capability, { ...evidence, [field]: missingScope }), false);
      }
    }
  }
  assert.equal(hasMetaCapabilityPermissions("instagram", "webhooks", {}), false);
  assert.equal(hasMetaCapabilityPermissions("unlisted", "account_discovery", {}), false);
});

test("Meta registry remains unavailable even with implemented and granted capability fixtures", () => {
  for (const [id, accountTypes, resourceTypes] of [
    ["facebook", ["page"], ["page"]], ["instagram", ["business", "creator"], ["professional_account"]],
  ]) {
    const entry = providerRegistry.list().find((provider) => provider.id === id);
    assert.deepEqual(entry.accountTypes, accountTypes);
    assert.deepEqual(entry.resourceTypes, resourceTypes);
    assert.deepEqual(entry.capabilities, []);
    assert.equal(entry.enabled, false);
    assert.equal(providerRegistry.get(id), undefined);
    assert.equal(providerRegistry.supports(id, {
      providerId: id, version: 1, implementedCapabilities: ["account_discovery"],
    }, "active", ["account_discovery"], "account_discovery"), false);
  }
});
