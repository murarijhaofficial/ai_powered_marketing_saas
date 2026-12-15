import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { readDatabaseEndpoint, readDatabaseTuning, readShardEndpoints } from "../../packages/config/dist/index.js";
import { AccessMode, createTenantRouter, databaseError, tenantContextFromAuthorization } from "../../packages/db/dist/index.js";
import { loadMigrationPlan } from "../../packages/db/dist/migrations.js";
import { createPoolCache } from "../../packages/db/dist/pool-cache.js";
import { verifyNeonEndpoint } from "../../packages/db/dist/database-roles.js";

const endpoint = "postgresql://app@db.example/app?sslmode=verify-full";
const routeEnv = {
  NODE_ENV: "test", DATABASE_URL: "postgresql://app@127.0.0.1:1/app",
  DB_SHARD_ENDPOINT_REFS: "DB_SHARD_A_URL", DB_SHARD_A_URL: endpoint,
  DB_CONNECT_TIMEOUT_MS: "100",
};

test("validates database bounds, endpoint references, TLS and direct migration hosts", () => {
  assert.equal(readDatabaseTuning({ DB_POOL_MAX: "7" }).DB_POOL_MAX, 7);
  assert.equal(readDatabaseTuning({}).DB_REPLICA_MAX_REPLAY_AGE_MS, undefined);
  assert.throws(() => readDatabaseTuning({ DB_POOL_MAX: "0", DB_SAFE_READ_ATTEMPTS: "100" }), /DB_POOL_MAX, DB_SAFE_READ_ATTEMPTS/);
  assert.equal(readShardEndpoints(routeEnv).size, 1);
  assert.throws(() => readShardEndpoints({ DB_SHARD_ENDPOINT_REFS: "DATABASE_URL", DATABASE_URL: endpoint }), /DB_SHARD_ENDPOINT_REFS/);
  assert.throws(() => readShardEndpoints({ ...routeEnv, DB_SHARD_ENDPOINT_REFS: "DB_SHARD_A_URL,DB_SHARD_A_URL" }), /DB_SHARD_ENDPOINT_REFS/);
  assert.throws(() => readDatabaseEndpoint({ NODE_ENV: "production", TEST: routeEnv.DATABASE_URL }, "TEST"), /invalid/);
  assert.throws(() => readDatabaseEndpoint({ NODE_ENV: "prod", TEST: endpoint }, "TEST"), /NODE_ENV/);
  assert.throws(() => readDatabaseEndpoint({ TEST: endpoint.replace("db.example", "db-pooler.example") }, "TEST", true), /invalid/);
  assert.throws(() => readDatabaseEndpoint({ TEST: endpoint.replace("db.example", "DB-POOLER.example") }, "TEST", true), /invalid/);
});

test("rejects missing, invalid and forged tenant context before connecting", async (t) => {
  const router = createTenantRouter(routeEnv);
  t.after(() => router.close());
  for (const invalid of [undefined, {}, { organizationId: "spoofed" }]) {
    await assert.rejects(router.transaction(invalid, AccessMode.WRITE, () => assert.fail()), { category: "tenant_context" });
  }
  await assert.rejects(router.transactionForActor({ actorId: "spoofed" }, AccessMode.WRITE, () => assert.fail()),
    { category: "tenant_context" });
  assert.throws(() => tenantContextFromAuthorization({ actorId: "invalid" }), { category: "tenant_context" });
});

test("checks Neon TLS, endpoint mode, role, database, and exact development host before migration", () => {
  const host = "ep-unit-dev.c-8.us-east-2.aws.neon.tech";
  const read = (url) => readDatabaseEndpoint({ TEST: url }, "TEST");
  const direct = `postgresql://control_migrator@${host}/marketing_control?sslmode=require`;
  const pool = `postgresql://control_runtime@${host.replace(".c-", "-pooler.c-")}/marketing_control?sslmode=require`;
  assert.doesNotThrow(() => verifyNeonEndpoint(read(direct), "control", "migration", host));
  assert.doesNotThrow(() => verifyNeonEndpoint(read(pool), "control", "primary", host));
  for (const invalid of [pool, direct.replace("control_migrator", "shard_migrator"),
    direct.replace("marketing_control", "marketing_shard_01"), direct.replace("unit-dev", "unit-prod"), direct.replace("require", "disable")]) {
    assert.throws(() => verifyNeonEndpoint(read(invalid), "control", "migration", host), { category: "configuration" });
  }
});

test("classifies connection and PostgreSQL failures without exposing credentials or driver detail", async (t) => {
  const secret = "test-redaction-marker";
  assert.throws(() => readDatabaseEndpoint({ TEST: "invalid:" + secret }, "TEST"),
    (error) => !String(error).includes(secret) && !error.cause);
  const classified = databaseError(new Error(secret, { cause: { code: "42501", detail: secret } }));
  assert.equal(classified.category, "permission");
  assert.doesNotMatch(JSON.stringify(classified) + classified.stack, new RegExp(secret));
  assert.equal(databaseError({ code: "57014" }).category, "timeout");
  assert.equal(databaseError({ code: "25006" }).category, "read_only");
  assert.equal(databaseError({ code: "23503" }).category, "constraint");
  const router = createTenantRouter(routeEnv);
  t.after(() => router.close());
  const id = "3b10f9d2-8c42-4656-bf71-e506b7319d04";
  const context = tenantContextFromAuthorization({ actorId: id, organizationId: id, workspaceId: id });
  await assert.rejects(router.transaction(context, AccessMode.WRITE, () => assert.fail()), { category: "connection" });
  assert.equal(await router.check(), false);
});

test("maintains the pool cache bound across an eviction, concurrent leases and shutdown", async () => {
  const cache = createPoolCache(1);
  const closed = [];
  const factory = (name) => () => ({ close: async () => { closed.push(name); } });
  let release;
  const active = cache.use("a", factory("a"), () => new Promise((resolve) => { release = resolve; }));
  await assert.rejects(cache.use("b", factory("b"), async () => assert.fail()), { category: "unavailable" });
  release();
  await active;
  await cache.use("b", factory("b"), async () => assert.deepEqual(closed, ["a"]));
  await cache.close();
  await cache.close();
  assert.deepEqual(closed, ["a", "b"]);
  await assert.rejects(cache.use("c", factory("c"), async () => assert.fail()), { category: "unavailable" });
});

test("migration plans validate a contiguous ordered history", async (t) => {
  const control = await loadMigrationPlan("control");
  assert.deepEqual(control.map(({ version }) => version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.match(control[0].checksum, /^[\da-f]{64}$/);
  assert.deepEqual((await loadMigrationPlan("tenant")).map(({ version }) => version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const invalid = await mkdtemp(join(tmpdir(), "f02-plan-"));
  t.after(() => rm(invalid, { recursive: true }));
  await writeFile(join(invalid, "0002_gap.sql"), "SELECT 1");
  await assert.rejects(loadMigrationPlan("control", pathToFileURL(invalid + sep)), { category: "schema_version" });
});
