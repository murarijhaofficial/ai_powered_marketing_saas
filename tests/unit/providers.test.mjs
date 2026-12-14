import assert from "node:assert/strict";
import { test } from "node:test";
import { canTransitionConnection, createProviderRegistry, providerIds, providerRegistry } from "../../packages/contracts/dist/index.js";

process.env.NODE_ENV = "test";
const fixture = () => ({ id: "synthetic", displayName: "Synthetic", enabled: true, synthetic: true,
  accountTypes: ["account"], resourceTypes: ["page"], authentication: ["oauth2"],
  capabilities: ["analytics", "webhooks"], configuration: [], adapterVersion: 1 });

test("provider registry validates registration and prevents production synthetic adapters", () => {
  assert.equal(providerRegistry.list().length, 7);
  for (const id of providerIds) assert.equal(providerRegistry.get(id), undefined);
  assert.equal(providerRegistry.get("unknown"), undefined);
  assert.throws(() => createProviderRegistry([fixture()], "production"));
  assert.throws(() => createProviderRegistry([{ ...fixture(), synthetic: false }], "production"));
  assert.throws(() => createProviderRegistry([fixture(), fixture()], "test"));
  assert.throws(() => createProviderRegistry([{ ...fixture(), capabilities: ["invalid"] }], "test"));
  assert.throws(() => createProviderRegistry([{ ...fixture(), accountTypes: ["account", "account"] }], "test"));
  assert.throws(() => createProviderRegistry([{ ...fixture(), capabilities: new Array(1) }], "test"));
  const input = fixture();
  const registry = createProviderRegistry([input], "test");
  input.capabilities.push("comments");
  assert.deepEqual(registry.get("synthetic").capabilities, ["analytics", "webhooks"]);
});

test("the synthetic registry cannot be enabled by passing a test environment in production", () => {
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    assert.throws(() => createProviderRegistry([fixture()], "test"));
  } finally {
    process.env.NODE_ENV = previous;
  }
});

test("capabilities require enabled provider, implemented version and connection grant", () => {
  const registry = createProviderRegistry([fixture()], "test");
  const adapter = { providerId: "synthetic", version: 1, implementedCapabilities: ["analytics"] };
  assert.equal(registry.supports("synthetic", adapter, "active", ["analytics"], "analytics"), true);
  assert.equal(registry.supports("synthetic", adapter, "revoked", ["analytics"], "analytics"), false);
  assert.equal(registry.supports("synthetic", adapter, "active", [], "analytics"), false);
  assert.equal(registry.supports("synthetic", adapter, "active", ["webhooks"], "webhooks"), false);
  assert.equal(registry.supports("synthetic", { ...adapter, version: 2 }, "active", ["analytics"], "analytics"), false);
  assert.equal(registry.supports("unknown", adapter, "active", ["analytics"], "analytics"), false);
  assert.equal(createProviderRegistry([{ ...fixture(), enabled: false }], "test")
    .supports("synthetic", adapter, "active", ["analytics"], "analytics"), false);
});

test("connection lifecycle keeps revocation terminal for authorization", () => {
  assert.equal(canTransitionConnection("pending", "active"), true);
  assert.equal(canTransitionConnection("active", "revoked"), true);
  assert.equal(canTransitionConnection("revoked", "active"), false);
  assert.equal(canTransitionConnection("disconnected", "active"), false);
  assert.equal(canTransitionConnection("unknown", "active"), false);
});
