import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { readDatabaseEndpoint } from "../../packages/config/dist/index.js";
import {
  AccessMode, createPrimaryConnection, createTenantRouter, databaseError, tenantContextFromAuthorization,
} from "../../packages/db/dist/index.js";
import { checkDevelopmentDatabases, initializeDevelopmentShard } from "../../packages/db/dist/development-shard.js";
import { migrate } from "../../packages/db/dist/migrations.js";

const requireDb = createRequire(new URL("../../packages/db/package.json", import.meta.url));
const { Client, Pool } = requireDb("pg");
const { sql } = requireDb("drizzle-orm");

function localUrl(name) {
  assert.ok(process.env[name], `Set ${name} to a disposable PostgreSQL endpoint.`);
  const url = new URL(process.env[name]);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "A loopback endpoint is required.");
  return url;
}

test("F02 real PostgreSQL routing, migrations, and isolation", { timeout: 90_000 }, async (t) => {
  const adminUrl = localUrl("TEST_DATABASE_URL");
  const standbyUrl = process.env.TEST_DATABASE_REPLICA_URL ? localUrl("TEST_DATABASE_REPLICA_URL") : undefined;
  const name = "f02_" + randomBytes(6).toString("hex");
  const controlDb = name + "_control";
  const shardA = name + "_a";
  const shardB = name + "_b";
  const shardIds = [randomUUID(), randomUUID()];
  const orgs = [randomUUID(), randomUUID(), randomUUID()];
  const spaces = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const roles = ["control_migrator", "control_runtime", "shard_migrator", "shard_runtime", "shard_reader"];
  const legacyTenant = ["marketing_tenant_migrator", "marketing_tenant_runtime"];
  const passwords = new Map([...roles, ...legacyTenant].map((role) => [role, randomBytes(24).toString("hex")]));
  const dbs = [];
  const installedRoles = [];
  const connections = [];
  const routers = [];
  const admin = new Client({ connectionString: adminUrl.href });
  await admin.connect();
  t.after(async () => {
    try {
      await Promise.all(routers.map((router) => router.close()));
      await Promise.all(connections.map((client) => client.end()));
      for (const db of dbs) await admin.query(`DROP DATABASE "${db}" WITH (FORCE)`);
      for (const role of installedRoles) await admin.query(`DROP ROLE "${role}"`);
    } finally {
      await admin.end();
    }
  });
  for (const role of passwords.keys()) {
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${passwords.get(role)}'`);
    installedRoles.push(role);
  }
  for (const [db, allowed] of [[controlDb, roles.slice(0, 2)], [shardA, roles.slice(2)], [shardB, roles.slice(2)]]) {
    await admin.query(`CREATE DATABASE "${db}"`);
    dbs.push(db);
    await admin.query(`REVOKE CONNECT, TEMP ON DATABASE "${db}" FROM PUBLIC`);
    await admin.query(`GRANT CONNECT ON DATABASE "${db}" TO ${allowed.join(", ")}`);
    await admin.query(`GRANT CREATE ON DATABASE "${db}" TO ${allowed[0]}`);
  }

  function url(db, role, host = adminUrl) {
    const endpoint = new URL(host);
    endpoint.pathname = "/" + db;
    if (role) {
      endpoint.username = role;
      endpoint.password = passwords.get(role);
    }
    return endpoint.href;
  }

  async function connect(connectionString) {
    const client = new Client({ connectionString });
    await client.connect();
    connections.push(client);
    return client;
  }

  const migrationEnv = { NODE_ENV: "test", DB_CONTROL_DIRECT_URL: url(controlDb, roles[0]), DB_MIGRATION_APPLY: "1" };
  const tenantEnv = (db) => ({ ...migrationEnv, DB_TENANT_DIRECT_URL: url(db, roles[2]) });
  const primaryRef = ["DB_SHARD_1_PRIMARY_URL", "DB_SHARD_B_PRIMARY_URL"];
  const bootstrapEnv = {
    ...tenantEnv(shardA), DATABASE_URL: url(controlDb, roles[1]),
    DB_SHARD_ENDPOINT_REFS: primaryRef[0], [primaryRef[0]]: url(shardA, roles[3]),
  };
  const control = await connect(url(controlDb, roles[0]));
  await t.test("plans, serializes, applies, and verifies migration history and shard identity", async () => {
    assert.equal((await migrate("control", "status", migrationEnv))[0].status, "pending");
    await assert.rejects(migrate("control", "apply", { ...migrationEnv, DB_MIGRATION_APPLY: undefined }), { category: "configuration" });
    await control.query("select pg_advisory_lock(1835102827, 1)");
    try {
      await assert.rejects(migrate("control", "apply", migrationEnv), { category: "conflict", version: 0 });
    } finally {
      await control.query("select pg_advisory_unlock(1835102827, 1)");
    }
    await control.query("create schema control");
    await assert.rejects(migrate("control", "apply", migrationEnv), { version: 1 });
    assert.equal((await migrate("control", "status", migrationEnv))[0].status, "pending");
    await control.query("drop schema control");
    await admin.query(`REVOKE CREATE ON DATABASE "${shardA}" FROM shard_migrator`);
    try {
      const identities = await checkDevelopmentDatabases(bootstrapEnv);
      assert.equal(identities.length, 4);
      assert.equal(identities.find((entry) => entry.stream === "tenant" && entry.kind === "migrator").create_schema, false);
      await assert.rejects(initializeDevelopmentShard(bootstrapEnv), { category: "permission" });
      assert.equal((await migrate("control", "status", migrationEnv))[0].status, "pending");
    } finally {
      await admin.query(`GRANT CREATE ON DATABASE "${shardA}" TO shard_migrator`);
    }
    const initialized = await initializeDevelopmentShard(bootstrapEnv);
    shardIds[0] = initialized.shardId;
    assert.deepEqual(await initializeDevelopmentShard(bootstrapEnv), initialized);
    assert.deepEqual((await control.query("select primary_ref, replica_ref, lifecycle from control.shards")).rows,
      [{ primary_ref: primaryRef[0], replica_ref: null, lifecycle: "active" }]);
    await control.query("BEGIN");
    try {
      await control.query("create function control.fixture_default() returns integer language sql as 'select 1'");
      const grants = await control.query("select has_function_privilege('control_runtime', 'control.fixture_default()', 'EXECUTE') as allowed");
      assert.equal(grants.rows[0].allowed, false);
    } finally {
      await control.query("ROLLBACK");
    }
    assert.equal((await migrate("control", "apply", migrationEnv))[0].status, "applied");
    assert.equal((await migrate("control", "apply", migrationEnv))[0].status, "applied");
    for (const [index, db] of [shardA, shardB].entries()) {
      assert.equal((await migrate("tenant", "apply", tenantEnv(db), shardIds[index]))[0].status, "applied");
      assert.equal((await migrate("tenant", "status", tenantEnv(db), shardIds[index]))[0].status, "applied");
    }
    await assert.rejects(migrate("tenant", "status", tenantEnv(shardA), shardIds[1]), { category: "stale_route" });
  });

  const replicaRef = "DB_SHARD_A_REPLICA_URL";
  const ownerA = await connect(url(shardA, roles[2]));
  const ownerB = await connect(url(shardB, roles[2]));
  await control.query("insert into control.shards (id, lifecycle, primary_ref) values ($1, 'active', $2)", [shardIds[1], primaryRef[1]]);
  for (const [i, org] of orgs.entries()) {
    await control.query("insert into control.organizations (id, name) values ($1, 'Fixture')", [org]);
    await control.query("insert into control.organization_shards (organization_id, shard_id) values ($1, $2)", [org, shardIds[i === 2 ? 1 : 0]]);
    const owner = i === 2 ? ownerB : ownerA;
    await owner.query("insert into tenant.organization_routes values ($1, 1, true)", [org]);
  }
  async function seedWorkspace(owner, org, workspace, settings) {
    await owner.query("BEGIN");
    try {
      await owner.query("select set_config('app.organization_id', $1, true), set_config('app.workspace_id', $2, true)", [org, workspace]);
      await owner.query("insert into tenant.workspaces values ($1, $2)", [org, workspace]);
      await owner.query("insert into tenant.workspace_settings values ($1, $2, $3)", [org, workspace, settings]);
      await owner.query("COMMIT");
    } catch (error) {
      await owner.query("ROLLBACK");
      throw error;
    }
  }
  for (const [index, space] of spaces.entries()) {
    const org = orgs[Math.min(index, 2)];
    await control.query("insert into control.workspaces (id, organization_id, name) values ($1, $2, 'Fixture')", [space, org]);
    await seedWorkspace(index >= 2 ? ownerB : ownerA, org, space, { fixture: index });
  }

  const env = {
    NODE_ENV: "test", DATABASE_URL: url(controlDb, roles[1]),
    DB_SHARD_ENDPOINT_REFS: primaryRef.join(","),
    [primaryRef[0]]: url(shardA, roles[3]), [primaryRef[1]]: url(shardB, roles[3]),
    DB_POOL_MAX: "1", DB_CONNECT_TIMEOUT_MS: "500", DB_REPLICA_PROBE_INTERVAL_MS: "100",
  };
  function router(overrides = {}) {
    const instance = createTenantRouter({ ...env, ...overrides });
    routers.push(instance);
    return instance;
  }
  const main = router();
  const actorId = randomUUID();
  const context = (organizationId, workspaceId) => tenantContextFromAuthorization({ actorId, organizationId, workspaceId });
  const a = context(orgs[0], spaces[0]);
  const b = context(orgs[2], spaces[2]);
  const get = ({ settings }) => settings.get();

  await t.test("reads two shards, pins primary transactions, rejects unknown tenants and disallows nesting", async () => {
    assert.equal(await main.check(), true);
    assert.deepEqual(await main.transaction(a, AccessMode.CONSISTENT_READ, get), { fixture: 0 });
    assert.deepEqual(await main.transaction(b, AccessMode.CONSISTENT_READ, get), { fixture: 2 });
    assert.deepEqual(await main.transaction(context(orgs[2], spaces[3]), AccessMode.CONSISTENT_READ, get), { fixture: 3 });
    await assert.rejects(main.transaction(context(randomUUID(), randomUUID()), AccessMode.WRITE, () => assert.fail()), { category: "unknown_tenant" });
    await assert.rejects(main.transaction(context(orgs[0], spaces[1]), AccessMode.WRITE, () => assert.fail()), { category: "permission" });
    await assert.rejects(main.transaction(a, AccessMode.CONSISTENT_READ, ({ settings }) => settings.replace({})), { category: "read_only" });
    await assert.rejects(main.transaction(a, AccessMode.WRITE, async ({ settings }) => {
      await settings.replace({ rolledBack: true });
      assert.deepEqual(await settings.get(), { rolledBack: true });
      return main.transaction(b, AccessMode.WRITE, () => assert.fail());
    }), { category: "cross_shard" });
    assert.deepEqual(await main.transaction(a, AccessMode.CONSISTENT_READ, get), { fixture: 0 });
    await main.transaction(a, AccessMode.WRITE, ({ settings }) => settings.replace({ committed: true }));
    assert.deepEqual(await main.transaction(a, AccessMode.CONSISTENT_READ, get), { committed: true });
    assert.deepEqual(await main.transaction(a, AccessMode.EVENTUAL_READ, get), { committed: true });
    let executions = 0;
    await assert.rejects(main.transaction(a, AccessMode.WRITE, async ({ settings }) => {
      executions++;
      await settings.replace({ shouldRollBack: true });
      throw Object.assign(new Error("connection test fixture"), { code: "ECONNRESET" });
    }), { category: "connection" });
    assert.equal(executions, 1);
    assert.deepEqual(await main.transaction(a, AccessMode.CONSISTENT_READ, get), { committed: true });
    await assert.rejects(router({ DB_EVENTUAL_READ_FALLBACK: "reject" }).transaction(a, AccessMode.EVENTUAL_READ, get),
      { category: "unavailable" });
  });

  await t.test("F03 checks workspace access on the primary and observes revocations on the next transaction", async () => {
    const actor = randomUUID();
    const scope = { actorId: actor, organizationId: orgs[2], workspaceId: spaces[2] };
    const sibling = { ...scope, workspaceId: spaces[3] };
    const read = (target) => main.transactionForActor(target, AccessMode.CONSISTENT_READ, get);
    const deny = (target, mode = AccessMode.CONSISTENT_READ) =>
      assert.rejects(main.transactionForActor(target, mode, () => assert.fail("Denied callback ran")), { category: "permission" });
    await control.query("insert into control.actors (id) values ($1)", [actor]);
    await deny(scope);
    await control.query("insert into control.organization_memberships values ($1, $2, 'member')", [scope.organizationId, actor]);
    await deny(scope);
    await assert.rejects(control.query("insert into control.workspace_memberships values ($1, $2, $3, 'viewer')",
      [scope.organizationId, spaces[0], actor]), { code: "23503" });
    await control.query("insert into control.workspace_memberships values ($1, $2, $3, 'viewer')",
      [scope.organizationId, scope.workspaceId, actor]);
    assert.deepEqual(await read(scope), { fixture: 2 });
    assert.deepEqual(await main.transactionForActor(scope, AccessMode.EVENTUAL_READ, get), { fixture: 2 });
    await deny(scope, AccessMode.WRITE);
    await deny(sibling);
    await deny({ ...scope, organizationId: orgs[0], workspaceId: spaces[0] });
    await deny({ ...scope, organizationId: orgs[0] });
    await deny({ ...scope, actorId: randomUUID() });

    await control.query("update control.workspace_memberships set role = 'editor' where actor_id = $1", [actor]);
    await main.transactionForActor(scope, AccessMode.WRITE, ({ settings }) => settings.replace({ updatedByEditor: true }));
    assert.deepEqual(await read(scope), { updatedByEditor: true });
    await control.query("update control.workspace_memberships set revoked_at = clock_timestamp() where actor_id = $1", [actor]);
    await deny(scope);
    await control.query("update control.organization_memberships set role = 'admin' where actor_id = $1", [actor]);
    assert.deepEqual(await read(sibling), { fixture: 3 });
    await control.query("update control.organization_memberships set revoked_at = clock_timestamp() where actor_id = $1", [actor]);
    await deny(sibling);
    await control.query("update control.organization_memberships set revoked_at = null where actor_id = $1", [actor]);
    assert.deepEqual(await read(sibling), { fixture: 3 });
    await control.query("update control.actors set disabled_at = clock_timestamp() where id = $1", [actor]);
    await deny(sibling);

    const runtime = await connect(url(controlDb, roles[1]));
    await assert.rejects(runtime.query("select * from control.organization_memberships"), { code: "42501" });
    await assert.rejects(runtime.query("update control.workspace_memberships set role = 'editor'"), { code: "42501" });

    const ledger = (await control.query("delete from control_meta.migration_history where version = 3 returning version, name, checksum")).rows[0];
    assert.ok(ledger);
    try {
      assert.equal(await main.check(), true);
      assert.deepEqual(await main.transaction(b, AccessMode.CONSISTENT_READ, get), { updatedByEditor: true });
      await assert.rejects(read(scope), { category: "schema_version" });
    } finally {
      await control.query("insert into control_meta.migration_history (version, name, checksum) values ($1, $2, $3)",
        [ledger.version, ledger.name, ledger.checksum]);
    }
  });

  await t.test("enforces PostgreSQL RLS, workspace keys, non-owner grants, and pool context cleanup", async () => {
    // One pool slot guarantees that subsequent transactions reuse the same backend.
    const pool = new Pool({ connectionString: url(shardA, roles[3]), max: 1 });
    const client = await pool.connect();
    let released = false;
    const ownScope = async () => {
      await client.query("BEGIN");
      await client.query("select set_config('app.organization_id', $1, true), set_config('app.workspace_id', $2, true)", [orgs[0], spaces[0]]);
    };
    try {
      const before = await client.query("select pg_backend_pid() as pid");
      await ownScope();
      const select = await client.query("select workspace_id from tenant.workspace_settings order by workspace_id");
      assert.deepEqual(select.rows, [{ workspace_id: spaces[0] }]);
      assert.equal((await client.query("update tenant.workspace_settings set settings = '{}' where workspace_id = $1", [spaces[1]])).rowCount, 0);
      assert.equal((await client.query("delete from tenant.workspace_settings where workspace_id = $1", [spaces[1]])).rowCount, 0);
      await client.query("COMMIT");
      await ownScope();
      await assert.rejects(client.query("insert into tenant.workspace_settings values ($1, $2, '{}')", [orgs[1], spaces[1]]), { code: "42501" });
      await client.query("ROLLBACK");
      await ownScope();
      await assert.rejects(client.query("update tenant.workspace_settings set organization_id = $1 where workspace_id = $2", [orgs[1], spaces[0]]), { code: "42501" });
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await client.query("select set_config('app.organization_id', $1, true), set_config('app.workspace_id', $2, true)", [orgs[0], spaces[1]]);
      await assert.rejects(client.query("insert into tenant.workspace_settings values ($1, $2, '{}')", [orgs[0], spaces[1]]), { code: "23503" });
      await client.query("ROLLBACK");
      await assert.rejects(client.query("truncate tenant.workspace_settings"), { code: "42501" });
      await assert.rejects(client.query("set role shard_migrator"), { code: "42501" });
      await assert.rejects(client.query("set row_security = off").then(() => client.query("select * from tenant.workspace_settings")),
        { code: "42501" });
      await client.query("reset row_security");
      const flags = await client.query(`select relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) = current_user as owns,
        r.rolbypassrls, r.rolsuper from pg_class, pg_roles r
        where pg_class.oid = 'tenant.workspace_settings'::regclass and r.rolname = current_user`);
      assert.deepEqual(flags.rows, [{ relrowsecurity: true, relforcerowsecurity: true, owns: false, rolbypassrls: false, rolsuper: false }]);
      client.release();
      released = true;
      const check = await pool.query("select pg_backend_pid() as pid, (select count(*)::int from tenant.workspace_settings) as visible");
      assert.deepEqual(check.rows, [{ pid: before.rows[0].pid, visible: 0 }]);
    } finally {
      if (!released) client.release(true);
      await pool.end();
    }
  });

  await t.test("denies cross-database logins, runtime DDL, and reader writes", async () => {
    for (const [role, database] of roles.map((role, index) => [role, index < 2 ? shardA : controlDb])) {
      const denied = new Client({ connectionString: url(database, role) });
      try {
        await assert.rejects(denied.connect(), { code: "42501" });
      } finally {
        await denied.end();
      }
    }
    for (const [database, runtimeRole, migrator, schema] of [
      [controlDb, roles[1], roles[0], "control"], [shardA, roles[3], roles[2], "tenant"], [shardA, roles[4], roles[2], "tenant"],
    ]) {
      const runtime = await connect(url(database, runtimeRole));
      await runtime.query("BEGIN");
      try {
        for (const statement of [
          "create schema denied_fixture", "create table public.denied_fixture (id integer)",
          `create table ${schema}.denied_fixture (id integer)`, "create temporary table denied_fixture (id integer)",
          `set role ${migrator}`,
        ]) {
          await runtime.query("SAVEPOINT denied_fixture");
          await assert.rejects(runtime.query(statement), { code: "42501" });
          await runtime.query("ROLLBACK TO SAVEPOINT denied_fixture");
          await runtime.query("RELEASE SAVEPOINT denied_fixture");
        }
        const owners = await runtime.query(`select count(*)::int as mismatches from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ($1, $2) and c.relkind = 'r' and pg_get_userbyid(c.relowner) <> $3`, [schema, schema + "_meta", migrator]);
        assert.equal(owners.rows[0].mismatches, 0);
      } finally {
        await runtime.query("ROLLBACK");
      }
    }
    const reader = await connect(url(shardA, roles[4]));
    await reader.query("BEGIN");
    try {
      await reader.query("select set_config('app.organization_id', $1, true), set_config('app.workspace_id', $2, true)", [orgs[0], spaces[0]]);
      assert.equal((await reader.query("select * from tenant.workspace_settings")).rowCount, 1);
      assert.equal((await reader.query("select tenant.route_matches($1, 1, false) as allowed", [shardIds[0]])).rows[0].allowed, true);
      for (const [statement, parameters] of [
        ["insert into tenant.workspace_settings values ($1, $2, '{}')", [orgs[0], spaces[0]]],
        ["update tenant.workspace_settings set settings = '{}'", []],
        ["delete from tenant.workspace_settings", []],
        ["truncate tenant.workspace_settings", []],
        ["select tenant.route_matches($1, 1, true)", [shardIds[0]]],
      ]) {
        await reader.query("SAVEPOINT denied_fixture");
        await assert.rejects(reader.query(statement, parameters), { code: "42501" });
        await reader.query("ROLLBACK TO SAVEPOINT denied_fixture");
        await reader.query("RELEASE SAVEPOINT denied_fixture");
      }
    } finally {
      await reader.query("ROLLBACK");
    }
  });

  await t.test("enforces the transaction statement timeout and closes the pool", async () => {
    const endpoint = readDatabaseEndpoint(env, primaryRef[0]);
    const connection = createPrimaryConnection(endpoint, {
      DB_POOL_MAX: 1, DB_CONNECT_TIMEOUT_MS: 2_000, DB_STATEMENT_TIMEOUT_MS: 100, DB_IDLE_TIMEOUT_MS: 1_000,
    });
    try {
      await assert.rejects(connection.transaction(true, async (db) => db.execute(sql`select pg_sleep(1)`)),
        (error) => databaseError(error).category === "timeout");
      assert.equal(await connection.check(), true);
    } finally {
      await connection.close();
    }
    assert.equal(await connection.check(), false);
    await assert.rejects(connection.transaction(true, () => assert.fail()), { category: "unavailable" });
  });

  await t.test("falls back from a failed replica and rejects it under reject policy", async () => {
    await control.query("update control.shards set replica_ref = $1 where id = $2", [replicaRef, shardIds[0]]);
    const dead = new URL(url(shardA, roles[3]));
    dead.port = "1";
    const overrides = { DB_SHARD_ENDPOINT_REFS: [...primaryRef, replicaRef].join(","), [replicaRef]: dead.href };
    assert.deepEqual(await router(overrides).transaction(a, AccessMode.EVENTUAL_READ, get), { committed: true });
    await assert.rejects(router({ ...overrides, DB_EVENTUAL_READ_FALLBACK: "reject" }).transaction(a, AccessMode.EVENTUAL_READ, get),
      { category: "unavailable" });
  });

  await t.test("routes eventual reads to a real streaming standby while writes and consistent reads stay on primary", {
    skip: standbyUrl ? false : "TEST_DATABASE_REPLICA_URL is unset",
  }, async () => {
    const standby = await connect(standbyUrl.href);
    assert.equal((await standby.query("select pg_is_in_recovery() as standby")).rows[0].standby, true);
    const marker = (await admin.query("select pg_current_wal_flush_lsn() as marker")).rows[0].marker;
    const deadline = Date.now() + 10_000;
    while (!(await standby.query("select pg_last_wal_replay_lsn() >= $1::pg_lsn as caught_up", [marker])).rows[0].caught_up) {
      assert.ok(Date.now() < deadline, "Standby did not catch up");
      await setTimeout(25);
    }
    const overrides = { DB_SHARD_ENDPOINT_REFS: [...primaryRef, replicaRef].join(","), [replicaRef]: url(shardA, roles[4], standbyUrl) };
    const routed = router({ ...overrides, DB_EVENTUAL_READ_FALLBACK: "reject" });
    const lagAware = router({ ...overrides, DB_REPLICA_MAX_REPLAY_AGE_MS: "1" });
    await standby.query("select pg_wal_replay_pause()");
    try {
      const pauseDeadline = Date.now() + 5_000;
      while ((await standby.query("select pg_get_wal_replay_pause_state() as state")).rows[0].state !== "paused") {
        assert.ok(Date.now() < pauseDeadline, "Standby did not pause");
        await setTimeout(25);
      }
      await routed.transaction(a, AccessMode.WRITE, ({ settings }) => settings.replace({ onPrimary: true }));
      assert.deepEqual(await routed.transaction(a, AccessMode.CONSISTENT_READ, get), { onPrimary: true });
      assert.deepEqual(await routed.transaction(a, AccessMode.EVENTUAL_READ, get), { committed: true });
      assert.deepEqual(await lagAware.transaction(a, AccessMode.EVENTUAL_READ, get), { onPrimary: true });
    } finally {
      await standby.query("select pg_wal_replay_resume()");
    }
  });

  await t.test("fails closed on schema and route version mismatch and enforces the controlled cutover", async () => {
    await ownerA.query("update tenant_meta.migration_history set version = 3 where version = 2");
    await assert.rejects(main.transaction(a, AccessMode.CONSISTENT_READ, get), { category: "schema_version" });
    await ownerA.query("update tenant_meta.migration_history set version = 2 where version = 3");
    await ownerA.query("alter table tenant.workspace_settings no force row level security");
    try {
      await assert.rejects(main.transaction(a, AccessMode.CONSISTENT_READ, get), { category: "permission" });
    } finally {
      await ownerA.query("alter table tenant.workspace_settings force row level security");
    }
    await ownerA.query("set lock_timeout = '100ms'");
    try {
      await main.transaction(a, AccessMode.WRITE, async () => {
        await assert.rejects(ownerA.query("update tenant.organization_routes set enabled = false where organization_id = $1",
          [orgs[0]]), { code: "55P03" });
      });
    } finally {
      await ownerA.query("reset lock_timeout");
    }
    await assert.rejects(control.query("update control.organization_shards set shard_id = $1, routing_version = 2 where organization_id = $2",
      [shardIds[1], orgs[0]]), { code: "23514" });
    await control.query("update control.organization_shards set status = 'paused', routing_version = 2 where organization_id = $1", [orgs[0]]);
    await assert.rejects(main.transaction(a, AccessMode.WRITE, () => assert.fail()), { category: "unavailable" });
    await ownerA.query("update tenant.organization_routes set enabled = false where organization_id = $1", [orgs[0]]);
    await ownerB.query("insert into tenant.organization_routes values ($1, 3, false)", [orgs[0]]);
    await seedWorkspace(ownerB, orgs[0], spaces[0], { moved: true });
    await control.query("update control.organization_shards set status = 'active', shard_id = $1, routing_version = 3 where organization_id = $2",
      [shardIds[1], orgs[0]]);
    await assert.rejects(main.transaction(a, AccessMode.WRITE, () => assert.fail()), { category: "stale_route" });
    await ownerB.query("update tenant.organization_routes set enabled = true where organization_id = $1", [orgs[0]]);
    assert.deepEqual(await main.transaction(a, AccessMode.CONSISTENT_READ, get), { moved: true });
  });

  await t.test("runs the control plane and initial shard in one database under separate owners", async () => {
    await admin.query(`GRANT CONNECT ON DATABASE "${controlDb}" TO marketing_tenant_migrator, marketing_tenant_runtime`);
    await admin.query(`GRANT CREATE ON DATABASE "${controlDb}" TO marketing_tenant_migrator`);
    const singleShard = randomUUID();
    const sharedEnv = { ...migrationEnv, DB_TENANT_DIRECT_URL: url(controlDb, legacyTenant[0]) };
    assert.equal((await migrate("tenant", "apply", sharedEnv, singleShard))[0].status, "applied");
    const singleOrg = randomUUID();
    const singleWorkspace = randomUUID();
    const ref = "DB_SHARD_SINGLE_PRIMARY_URL";
    await control.query("insert into control.shards (id, lifecycle, primary_ref) values ($1, 'active', $2)", [singleShard, ref]);
    await control.query("insert into control.organizations (id, name) values ($1, 'Single shard')", [singleOrg]);
    await control.query("insert into control.workspaces (id, organization_id, name) values ($1, $2, 'Fixture')",
      [singleWorkspace, singleOrg]);
    const owner = await connect(url(controlDb, legacyTenant[0]));
    await owner.query("insert into tenant.organization_routes values ($1, 1, true)", [singleOrg]);
    await seedWorkspace(owner, singleOrg, singleWorkspace, { single: true });
    await control.query("insert into control.organization_shards (organization_id, shard_id) values ($1, $2)", [singleOrg, singleShard]);
    const single = router({ DB_SHARD_ENDPOINT_REFS: ref, [ref]: url(controlDb, legacyTenant[1]) });
    assert.deepEqual(await single.transaction(context(singleOrg, singleWorkspace), AccessMode.CONSISTENT_READ, get), { single: true });
    assert.equal(await router({ DATABASE_URL: url(controlDb, roles[0]) }).check(), false);
  });
});
