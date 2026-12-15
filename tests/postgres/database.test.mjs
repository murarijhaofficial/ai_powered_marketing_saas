import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createApp } from "../../apps/api/dist/app.js";
import { newSessionToken, readSessionDigest, sessionCookie } from "../../apps/api/dist/auth-crypto.js";
import { createLocalEmailDelivery } from "../../apps/api/dist/transactional-email.js";
import { readDatabaseEndpoint } from "../../packages/config/dist/index.js";
import {
  AccessMode, createJobWorkerStore, createPrimaryConnection, createTenantRouter, databaseError, tenantContextFromAuthorization,
} from "../../packages/db/dist/index.js";
import { checkDevelopmentDatabases, initializeDevelopmentShard } from "../../packages/db/dist/development-shard.js";
import { loadMigrationPlan, migrate } from "../../packages/db/dist/migrations.js";
import { listen } from "../http.mjs";
import { verifyOutbox } from "./outbox.mjs";
import { verifyWebhooks } from "./webhooks.mjs";
import { verifyOperations } from "./operations.mjs";
import { verifyConnections } from "./connections.mjs";
import { verifyCredentials } from "./credentials.mjs";

// The synthetic policy checks the actual process as well as injected configuration.
process.env.NODE_ENV = "test";

const requireDb = createRequire(new URL("../../packages/db/package.json", import.meta.url));
const { Client, Pool } = requireDb("pg");
const { sql } = requireDb("drizzle-orm");

function localUrl(name) {
  assert.ok(process.env[name], `Set ${name} to a disposable PostgreSQL endpoint.`);
  const url = new URL(process.env[name]);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "A loopback endpoint is required.");
  return url;
}

async function verifyWorkerProcess(t, env, enqueue, row, cancel, setActorDisabled) {
  const entry = new URL("../../apps/worker/dist/index.js", import.meta.url);
  const settings = { ...env, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    WORKER_POLL_MS: "50", WORKER_CONCURRENCY: "1", WORKER_LEASE_MS: "1500", WORKER_HEARTBEAT_MS: "200",
    WORKER_JOB_TIMEOUT_MS: "4000", WORKER_BACKOFF_BASE_MS: "100", WORKER_BACKOFF_CAP_MS: "100", WORKER_SHUTDOWN_MS: "3500" };
  async function waitFor(check, label) {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await check()) return;
      await setTimeout(50);
    }
    assert.fail(`Timed out waiting for ${label}`);
  }
  async function start(id, overrides = {}, drain = false) {
    const portProbe = createServer().listen(0, "127.0.0.1");
    await once(portProbe, "listening");
    const { port } = portProbe.address();
    await new Promise((resolve) => portProbe.close(resolve));
    // Windows terminates Node for kill(SIGTERM). Dispatch the same registered handler over IPC for the drain case.
    const ipc = drain && process.platform === "win32";
    const args = ipc ? ["--input-type=module", "--eval",
      `await import(${JSON.stringify(entry.href)}); process.once('message', () => { process.disconnect(); process.emit('SIGTERM'); });`]
      : [fileURLToPath(entry)];
    const child = spawn(process.execPath, args, {
      env: { ...settings, ...overrides, WORKER_HEALTH_PORT: String(port), WORKER_ID: id },
      stdio: ["ignore", "ignore", "ignore", ...(ipc ? ["ipc"] : [])],
    });
    const stopped = once(child, "close");
    t.after(async () => { child.kill("SIGKILL"); await stopped; });
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/health/ready`).catch(() => null))?.ok, "worker readiness");
    return { child, stopped, shutdown() { if (ipc) child.send("shutdown"); else child.kill("SIGTERM"); } };
  }
  const probe = (delayMs, result = "success") => ({ type: "internal.probe", version: 1, payload: { result, delayMs },
    correlationId: randomUUID(), idempotencyKey: randomUUID(), maxAttempts: 2 });

  const worker = await start("process_first", {}, true);
  const slow = await enqueue(probe(2200));
  await waitFor(async () => (await row(slow)).worker_id === "process_first", "first claim");
  const claimed = await row(slow);
  await waitFor(async () => (await row(slow)).lease_expires_at > claimed.lease_expires_at, "heartbeat renewal");
  worker.shutdown();
  assert.deepEqual(await worker.stopped, [0, null]);
  assert.equal((await row(slow)).status, "succeeded");
  assert.equal((await row(slow)).attempts, 1);

  const crashing = await start("process_crash");
  const recoverable = await enqueue(probe(2250));
  await waitFor(async () => (await row(recoverable)).worker_id === "process_crash", "claim before crash");
  crashing.child.kill("SIGKILL");
  await crashing.stopped;
  const replacement = await start("process_replacement");
  await waitFor(async () => (await row(recoverable)).status === "succeeded", "crash recovery");
  assert.equal((await row(recoverable)).attempts, 2);
  const retrying = await enqueue(probe(0, "retry"));
  await waitFor(async () => (await row(retrying)).status === "dead_lettered", "retry exhaustion");
  const permanent = await enqueue(probe(0, "permanent"));
  await waitFor(async () => (await row(permanent)).status === "failed", "permanent failure");
  const cancelled = await enqueue(probe(3000));
  await waitFor(async () => (await row(cancelled)).worker_id === "process_replacement", "claim before cancellation");
  assert.equal(await cancel(cancelled), true);
  await waitFor(async () => (await row(cancelled)).status === "cancelled", "running cancellation");
  const revoked = await enqueue(probe(3000));
  await waitFor(async () => (await row(revoked)).worker_id === "process_replacement", "claim before authorization revocation");
  await setActorDisabled(true);
  try {
    await waitFor(async () => (await row(revoked)).status === "failed", "running authorization revocation");
    assert.equal((await row(revoked)).failure_code, "permission_revoked");
  } finally {
    await setActorDisabled(false);
  }
  replacement.child.kill("SIGKILL");
  await replacement.stopped;

  const limited = await start("process_deadline", { WORKER_JOB_TIMEOUT_MS: "300", WORKER_SHUTDOWN_MS: "100" }, true);
  const timeout = await enqueue({ ...probe(1000), maxAttempts: 1 });
  await waitFor(async () => (await row(timeout)).status === "dead_lettered", "handler timeout");
  assert.equal((await row(timeout)).failure_code, "timeout");
  const interrupted = await enqueue(probe(2250));
  await waitFor(async () => (await row(interrupted)).worker_id === "process_deadline", "claim before drain deadline");
  limited.shutdown();
  assert.deepEqual(await limited.stopped, [0, null]);
  assert.equal((await row(interrupted)).status, "running");
  const finalWorker = await start("process_final");
  await waitFor(async () => (await row(interrupted)).status === "succeeded", "recovery after drain deadline");
  finalWorker.child.kill("SIGKILL");
  await finalWorker.stopped;
}

test("F02 real PostgreSQL routing, migrations, and isolation", { timeout: 180_000 }, async (t) => {
  const adminUrl = localUrl("TEST_DATABASE_URL");
  const standbyUrl = process.env.TEST_DATABASE_REPLICA_URL ? localUrl("TEST_DATABASE_REPLICA_URL") : undefined;
  const name = "f02_" + randomBytes(6).toString("hex");
  const controlDb = name + "_control";
  const upgradeDb = name + "_upgrade";
  const shardA = name + "_a";
  const shardB = name + "_b";
  const shardIds = [randomUUID(), randomUUID()];
  const orgs = [randomUUID(), randomUUID(), randomUUID()];
  const spaces = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const controlWorkerRole = "control_job_worker";
  const shardWorkerRole = "shard_job_worker";
  const roles = ["control_migrator", "control_runtime", "shard_migrator", "shard_runtime", "shard_reader"];
  const legacyTenant = ["marketing_tenant_migrator", "marketing_tenant_runtime"];
  const passwords = new Map([...roles, ...legacyTenant, controlWorkerRole, shardWorkerRole].map((role) => [role, randomBytes(24).toString("hex")]));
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
  const controlRoles = [...roles.slice(0, 2), controlWorkerRole];
  const shardRoles = [...roles.slice(2), shardWorkerRole];
  for (const [db, allowed] of [[controlDb, controlRoles], [upgradeDb, controlRoles], [shardA, shardRoles], [shardB, shardRoles]]) {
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
    assert.ok((await migrate("tenant", "apply", tenantEnv(shardA), shardIds[0])).every(({ status }) => status === "applied"));
    assert.ok((await migrate("tenant", "status", tenantEnv(shardA), shardIds[0])).every(({ status }) => status === "applied"));
    await assert.rejects(migrate("tenant", "status", tenantEnv(shardA), shardIds[1]), { category: "stale_route" });
  });

  await t.test("upgrades both F02 ledgers and preserves existing control and shard data", async () => {
    const oldControl = await connect(url(upgradeDb, roles[0]));
    const oldTenant = await connect(url(shardB, roles[2]));
    const org = randomUUID();
    const workspace = randomUUID();
    const upgradeEnv = { ...migrationEnv, DB_CONTROL_DIRECT_URL: url(upgradeDb, roles[0]) };
    for (const [stream, owner, originalRole, runtimeRole] of [
      ["control", oldControl, "marketing_directory_runtime", roles[1]],
      ["tenant", oldTenant, "marketing_tenant_runtime", roles[3]],
    ]) {
      const metadata = stream + "_meta";
      // Reconstruct the F02 deployment from its immutable SQL before invoking the current runner.
      await owner.query(`create schema ${metadata}; revoke all on schema ${metadata} from public;
        create table ${metadata}.migration_history (version integer primary key check (version > 0),
          name text not null unique, checksum text not null, applied_at timestamptz not null default clock_timestamp())`);
      for (const migration of (await loadMigrationPlan(stream)).slice(0, 2)) {
        await owner.query(migration.sql.replaceAll(` TO ${originalRole};`, ` TO ${runtimeRole};`));
        await owner.query(`insert into ${metadata}.migration_history (version, name, checksum) values ($1, $2, $3)`,
          [migration.version, migration.name, migration.checksum]);
      }
    }
    await oldControl.query("insert into control.organizations (id, name) values ($1, 'Before upgrade')", [org]);
    await oldControl.query("insert into control.workspaces (organization_id, id, name) values ($1, $2, 'Before upgrade')", [org, workspace]);
    await oldTenant.query("insert into tenant.shard_identity (shard_id) values ($1)", [shardIds[1]]);
    await oldTenant.query("insert into tenant.organization_routes values ($1, 1, true)", [org]);
    for (const [stream, settings, shardId] of [["control", upgradeEnv], ["tenant", tenantEnv(shardB), shardIds[1]]]) {
      let before = await migrate(stream, "status", settings, shardId);
      assert.deepEqual(before.filter(({ status }) => status === "applied").map(({ version }) => version), [1, 2]);
      // Reconstruct the ledger immediately before each stream's latest migration.
      const previous = stream === "control" ? 12 : 9;
      const owner = stream === "control" ? oldControl : oldTenant;
      const metadata = stream + "_meta";
      for (const { sql: migration, version, name, checksum } of (await loadMigrationPlan(stream)).slice(2, previous)) {
        await owner.query("begin");
        try {
          await owner.query(migration);
          await owner.query(`insert into ${metadata}.migration_history (version, name, checksum) values ($1, $2, $3)`,
            [version, name, checksum]);
          await owner.query("commit");
        } catch (cause) {
          await owner.query("rollback");
          throw cause;
        }
      }
      before = await migrate(stream, "status", settings, shardId);
      assert.deepEqual(before.filter(({ status }) => status === "pending").map(({ version }) => version), [previous + 1]);
      const applied = await migrate(stream, "apply", settings, shardId);
      assert.deepEqual(applied, before.map((entry) => ({ ...entry, status: "applied" })));
      assert.deepEqual(await migrate(stream, "apply", settings, shardId), applied);
    }
    assert.deepEqual((await oldControl.query("select name, provisioning_state from control.workspaces where id = $1", [workspace])).rows,
      [{ name: "Before upgrade", provisioning_state: "ready" }]);
    assert.equal((await oldTenant.query("select routing_version from tenant.organization_routes where organization_id = $1", [org]))
      .rows[0].routing_version, 1);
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

  await t.test("F05.1 isolates queue producers, restricts workers, and fences claims and retries", async (queueTest) => {
    const actor = randomUUID();
    const scope = { actorId: actor, organizationId: orgs[2], workspaceId: spaces[2] };
    const sibling = { ...scope, workspaceId: spaces[3] };
    await control.query("insert into control.actors (id) values ($1)", [actor]);
    await control.query("insert into control.organization_memberships values ($1, $2, 'admin')", [scope.organizationId, actor]);
    const workerEnv = { NODE_ENV: "test", WORKER_DIRECTORY_URL: url(controlDb, controlWorkerRole),
      DB_SHARD_ENDPOINT_REFS: primaryRef.join(","), DB_POOL_MAX: "3", DB_STATEMENT_TIMEOUT_MS: "200",
      DB_CONNECT_TIMEOUT_MS: "500", [primaryRef[0]]: url(shardA, shardWorkerRole), [primaryRef[1]]: url(shardB, shardWorkerRole) };
    function workerStore(overrides = {}) {
      const store = createJobWorkerStore({ ...workerEnv, ...overrides });
      routers.push(store);
      return store;
    }
    const first = workerStore();
    const second = workerStore();
    const shards = await first.refreshShards();
    assert.deepEqual(await second.refreshShards(), shards);
    const shard = shards.find(({ id }) => id === shardIds[1]);
    const wrong = workerStore({ [primaryRef[1]]: url(shardA, shardWorkerRole) });
    await wrong.refreshShards();
    await assert.rejects(wrong.claim(shard, "worker_a", 1000, 3000), { category: "stale_route" });
    await assert.rejects(first.claim({ ...shard, reference: primaryRef[0] }, "worker_a", 1000, 3000), { category: "configuration" });
    assert.throws(() => workerStore({ [primaryRef[1]]: url(shardB, roles[3]) }), { category: "configuration" });

    const controlWorker = await connect(url(controlDb, controlWorkerRole));
    const shardWorker = await connect(url(shardB, shardWorkerRole));
    const producer = await connect(url(shardB, roles[3]));
    const reader = await connect(url(shardB, roles[4]));
    for (const [client, statement] of [[controlWorker, "select * from control.auth_sessions"],
      [controlWorker, "select * from control.shards"], [controlWorker, "create schema worker_ddl"],
      [shardWorker, "select * from tenant.workspaces"], [shardWorker, "select * from tenant_jobs.jobs"],
      [shardWorker, "delete from tenant_jobs.jobs"], [shardWorker, "create temp table worker_temp (n int)"],
      [shardWorker, "select tenant_jobs.settle(null, null, null, 'expired', null, 100, 100)"],
      [shardWorker, "select tenant_jobs.cancel(null, null, null)"], [producer, "select * from tenant_jobs.jobs"],
      [producer, "select tenant_jobs.claim('fixture', 1000, 3000)"], [reader, "select tenant_jobs.claim('fixture', 1000, 3000)"]]) {
      await assert.rejects(client.query(statement), { code: "42501" });
    }
    await admin.query(`GRANT TEMP ON DATABASE "${shardB}" TO ${shardWorkerRole}`);
    try {
      await assert.rejects(first.check(shard), { category: "permission" });
    } finally {
      await admin.query(`REVOKE TEMP ON DATABASE "${shardB}" FROM ${shardWorkerRole}`);
    }

    const input = (extra = {}) => ({ type: "internal.probe", version: 1, payload: { result: "success", delayMs: 0 },
      idempotencyKey: randomUUID(), correlationId: randomUUID(), ...extra });
    const concurrentProducer = router();
    const enqueue = (job, target = scope, producerRouter = main) =>
      producerRouter.transactionForActor(target, AccessMode.WRITE, ({ jobs }) => jobs.enqueue(job));
    const cancel = (id, target = scope) => main.transactionForActor(target, AccessMode.WRITE, ({ jobs }) => jobs.cancel(id));
    const row = async (id) => (await ownerB.query("select * from tenant_jobs.jobs where id = $1", [id])).rows[0];
    const claim = (store = first, worker = "worker_a") => store.claim(shard, worker, 1000, 3000);
    const success = { outcome: "success" };
    const retry = { outcome: "retry", reason: "handler_failed" };
    const finish = (job, result = success, worker = "worker_a") => first.finish(shard, job, worker, result, 100, 100);
    const recover = () => first.recover(shard, 100, 100);
    const expire = (id) => ownerB.query("update tenant_jobs.jobs set lease_expires_at = clock_timestamp() where id = $1", [id]);
    const due = (id) => ownerB.query("update tenant_jobs.jobs set run_at = clock_timestamp() where id = $1", [id]);

    const rolledBack = input();
    await assert.rejects(main.transactionForActor(scope, AccessMode.WRITE, async ({ jobs }) => {
      await jobs.enqueue(rolledBack);
      throw new Error("rollback fixture");
    }), { category: "unexpected" });
    assert.equal((await ownerB.query("select id from tenant_jobs.jobs where idempotency_key = $1", [rolledBack.idempotencyKey])).rowCount, 0);
    await assert.rejects(main.transactionForActor(scope, AccessMode.CONSISTENT_READ, ({ jobs }) => jobs.enqueue(input())), { category: "read_only" });
    const shared = input({ maxAttempts: 2 });
    const [id, duplicate] = await Promise.all([enqueue(shared), enqueue(shared, scope, concurrentProducer)]);
    assert.equal(duplicate, id);
    assert.equal(await enqueue({ ...shared, correlationId: randomUUID() }), id);
    assert.equal((await row(id)).correlation_id, shared.correlationId);
    await assert.rejects(enqueue({ ...shared, priority: 1 }), { category: "idempotency_conflict" });
    const siblingId = await enqueue(shared, sibling);
    assert.notEqual(siblingId, id);
    assert.equal(await cancel(id, sibling), false);
    assert.equal(await cancel(siblingId, sibling), true);
    const scheduled = await enqueue(input({ scheduledAt: new Date(Date.now() + 60_000), priority: 9 }));

    const [mine, theirs] = await Promise.all([claim(), claim(second, "worker_b")]);
    const job = mine ?? theirs;
    const holder = mine ? "worker_a" : "worker_b";
    assert.equal(Number(Boolean(mine)) + Number(Boolean(theirs)), 1);
    assert.equal(job.id, id);
    assert.equal(await first.authorize(shard, job), "allowed");
    assert.equal(await first.renew(shard, job, holder, 2000), true);
    assert.equal(await first.renew(shard, { ...job, leaseToken: randomUUID() }, holder, 2000), false);
    assert.equal(await finish(job, success, "wrong_worker"), null);
    await expire(id);
    assert.equal(await first.renew(shard, job, holder, 2000), false);
    assert.equal(await finish(job, success, holder), null);
    assert.deepEqual(await recover(), [{ status: "retrying", total: 1 }]);
    const recovering = await row(id);
    assert.equal(recovering.failure_code, "lease_expired");
    assert.ok(recovering.run_at - recovering.updated_at >= 49 && recovering.run_at - recovering.updated_at <= 100);
    await due(id);
    const reclaimed = await claim();
    assert.equal(reclaimed.attempt, 2);
    assert.notEqual(reclaimed.leaseToken, job.leaseToken);
    assert.equal(await finish(job, success, holder), null);
    assert.equal(await finish(reclaimed, retry), "dead_lettered");
    assert.equal((await row(id)).failure_code, "handler_failed");
    assert.equal((await first.metrics(shard)).dead_lettered, 1);
    assert.equal(await claim(), null);
    assert.equal(await cancel(scheduled), true);

    const locked = await enqueue(input());
    const lockedClaim = await claim();
    const { pid: workerPid } = (await shardWorker.query("select pg_backend_pid() as pid")).rows[0];
    await ownerB.query("begin");
    let renewal;
    try {
      await ownerB.query("select id from tenant_jobs.jobs where id = $1 for update", [locked]);
      renewal = shardWorker.query("select tenant_jobs.renew($1, $2, 'worker_a', 2000) as renewed",
        [locked, lockedClaim.leaseToken]);
      let blocked = false;
      for (let attempt = 0; attempt < 30 && !blocked; attempt++) {
        blocked = (await admin.query("select cardinality(pg_blocking_pids($1)) > 0 as blocked", [workerPid])).rows[0].blocked;
        if (!blocked) await setTimeout(10);
      }
      assert.equal(blocked, true);
      await setTimeout(1100);
    } finally {
      await ownerB.query("rollback");
    }
    assert.equal((await renewal).rows[0].renewed, false);
    assert.deepEqual(await recover(), [{ status: "retrying", total: 1 }]);
    assert.equal(await cancel(locked), true);

    const lower = await enqueue(input());
    const higher = await enqueue(input({ priority: 9 }));
    const priorityClaim = await claim();
    const otherClaim = await claim(second, "worker_b");
    assert.equal(priorityClaim.id, higher);
    assert.equal(otherClaim.id, lower);
    assert.equal(await finish(priorityClaim), "succeeded");
    assert.equal(await finish(otherClaim, success, "worker_b"), "succeeded");
    await ownerB.query("update tenant_jobs.jobs set completed_at = clock_timestamp() - interval '8 days' where id = any($1::uuid[])", [[id, lower]]);
    assert.equal(await first.prune(shard), 1);
    assert.equal(await row(lower), undefined);
    assert.equal((await row(id)).status, "dead_lettered");
    await ownerB.query("update tenant_jobs.jobs set completed_at = clock_timestamp() - interval '31 days' where id = $1", [id]);
    assert.equal(await first.prune(shard), 1);
    assert.equal(await row(id), undefined);

    const retrying = await enqueue(input());
    assert.equal(await finish(await claim(), retry), "retrying");
    assert.equal(await cancel(retrying), true);
    assert.equal((await row(retrying)).failure_code, null);
    const cancelled = await enqueue(input());
    const running = await claim();
    assert.equal(await cancel(cancelled), true);
    assert.equal(await first.renew(shard, running, "worker_a", 1000), false);
    assert.equal(await finish(running), "cancelled");

    const fenced = await enqueue(input({ maxAttempts: 1 }));
    const oldRoute = await claim();
    await ownerB.query("update tenant.organization_routes set enabled = false where organization_id = $1", [scope.organizationId]);
    try {
      assert.equal(await first.renew(shard, oldRoute, "worker_a", 1000), false);
      assert.equal(await finish(oldRoute), "dead_lettered");
      assert.equal((await row(fenced)).failure_code, "route_unavailable");
    } finally {
      await ownerB.query("update tenant.organization_routes set enabled = true where organization_id = $1", [scope.organizationId]);
    }
    const revoked = await enqueue(input());
    const revokedJob = await claim();
    assert.equal(await first.authorize(shard, { ...revokedJob, routingVersion: revokedJob.routingVersion + 1 }), "unavailable");
    await control.query("update control.shards set primary_ref = 'DB_SHARD_JOB_FENCE_URL' where id = $1", [shard.id]);
    try {
      assert.equal(await first.authorize(shard, revokedJob), "unavailable");
    } finally {
      await control.query("update control.shards set primary_ref = $1 where id = $2", [shard.reference, shard.id]);
    }
    const setActorDisabled = (disabled) => control.query(
      "update control.actors set disabled_at = case when $2 then clock_timestamp() end where id = $1", [actor, disabled]);
    await setActorDisabled(true);
    assert.equal(await first.authorize(shard, revokedJob), "denied");
    assert.equal(await finish(revokedJob, { outcome: "permanent", reason: "permission_revoked" }), "failed");
    assert.equal((await row(revoked)).failure_code, "permission_revoked");
    await setActorDisabled(false);

    await queueTest.test("built worker renews, drains, and recovers after process death", async (processTest) => {
      await verifyWorkerProcess(processTest, workerEnv, enqueue, row, cancel, setActorDisabled);
    });
  });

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

    const ledger = (await control.query("delete from control_meta.migration_history where version >= 3 returning version, name, checksum")).rows;
    try {
      assert.deepEqual(ledger.map(({ version }) => version).sort((a, b) => a - b), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
      assert.equal(await main.check(), true);
      assert.deepEqual(await main.transaction(b, AccessMode.CONSISTENT_READ, get), { updatedByEditor: true });
      await assert.rejects(read(scope), { category: "schema_version" });
    } finally {
      for (const entry of ledger) {
        await control.query("insert into control_meta.migration_history (version, name, checksum) values ($1, $2, $3)",
          [entry.version, entry.name, entry.checksum]);
      }
    }
  });

  await t.test("F03.2 authenticates on the control primary and enforces session and workspace authorization", async (authTest) => {
    const origin = "https://app.example.test";
    const config = { AUTH_ORIGIN: origin, AUTH_RATE_LIMIT_KEY: randomBytes(32).toString("hex") };
    const base = await listen(authTest, createServer(createApp(main.auth.check, { config, store: main.auth })));
    const alternate = router();
    const otherBase = await listen(authTest, createServer(createApp(alternate.auth.check, { config, store: alternate.auth })));
    const email = "fixture@example.test";
    const password = "synthetic PostgreSQL test password";
    const requestIds = new Set();
    async function request(path, { method = "POST", body, cookie, server = base } = {}) {
      const headers = { Origin: origin, "X-CSRF-Protection": "1" };
      if (cookie) headers.Cookie = cookie;
      if (body) headers["Content-Type"] = "application/json";
      const response = await fetch(server + "/v1/auth/" + path, { method, headers, body: JSON.stringify(body) });
      requestIds.add(response.headers.get("x-request-id"));
      return response;
    }
    const login = (cookie, body = { email, password }) => request("login", { body, cookie });
    const session = (cookie, server) => request("session", { cookie, method: "GET", server });
    function issuedCookie(response) {
      assert.equal(response.status, 204);
      const header = response.headers.get("set-cookie");
      assert.match(header, /^__Host-session=[A-Za-z0-9_-]{43};/);
      assert.match(header, /; Path=\//);
      assert.match(header, /; Expires=/);
      assert.match(header, /; HttpOnly/);
      assert.match(header, /; Secure/);
      assert.match(header, /; SameSite=Lax/);
      assert.doesNotMatch(header, /; Domain=/i);
      return header.split(";", 1)[0];
    }

    assert.equal(await main.auth.check(), true);
    const runtime = await connect(url(controlDb, roles[1]));
    for (const table of ["auth_credentials", "auth_sessions", "auth_rate_limits", "auth_audit_events"]) {
      await assert.rejects(runtime.query(`select * from control.${table}`), { code: "42501" });
      await assert.rejects(runtime.query(`delete from control.${table}`), { code: "42501" });
    }
    const status = await migrate("control", "status", migrationEnv);
    assert.deepEqual(status.map(({ version, status }) => [version, status]),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((version) => [version, "applied"]));
    const gate = (await control.query("delete from control_meta.migration_history where version >= 4 returning version, name, checksum")).rows;
    try {
      assert.equal(await main.check(), true);
      assert.equal(await main.auth.check(), false);
      assert.equal((await fetch(base + "/health/ready")).status, 503);
    } finally {
      for (const entry of gate) {
        await control.query("insert into control_meta.migration_history (version, name, checksum) values ($1, $2, $3)",
          [entry.version, entry.name, entry.checksum]);
      }
    }

    const registration = await request("register", { body: { email, password } });
    const duplicate = await request("register", { body: { email: email.toUpperCase(), password: password + " changed" } });
    for (const response of [registration, duplicate]) {
      assert.equal(response.status, 202);
      assert.equal(response.headers.get("set-cookie"), null);
      assert.deepEqual(await response.json(), { status: "accepted" });
    }
    const credentials = await control.query("select actor_id, password_hash from control.auth_credentials where email = $1", [email]);
    assert.equal(credentials.rowCount, 1);
    const { actor_id: actor, password_hash: hash } = credentials.rows[0];
    assert.match(hash, /^scrypt-v1\$/);
    assert.ok(!hash.includes(password));

    async function deniedCredentials(response) {
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("set-cookie"), null);
      const { error } = await response.json();
      assert.deepEqual(error, { code: "INVALID_CREDENTIALS", message: "Invalid email or password.",
        requestId: response.headers.get("x-request-id") });
    }
    await deniedCredentials(await login(null, { email, password: password + " changed" }));
    await deniedCredentials(await login(null, { email: "unknown@example.test", password }));
    await control.query("update control.actors set disabled_at = clock_timestamp() where id = $1", [actor]);
    await deniedCredentials(await login());
    await control.query("update control.actors set disabled_at = null where id = $1", [actor]);

    const fixed = `${sessionCookie}=${newSessionToken().token}`;
    const first = issuedCookie(await login(fixed));
    assert.notEqual(first, fixed);
    assert.equal((await session(fixed)).status, 401);
    const current = issuedCookie(await login(first));
    assert.notEqual(current, first);
    assert.equal((await session(first, otherBase)).status, 401);
    assert.deepEqual(await (await session(current, otherBase)).json(), { actorId: actor });
    const currentDigest = readSessionDigest(current);
    const persisted = await control.query("select token_digest from control.auth_sessions where actor_id = $1", [actor]);
    assert.deepEqual(persisted.rows, [{ token_digest: currentDigest }]);
    assert.ok(!current.includes(currentDigest));

    const target = { organizationId: orgs[2], workspaceId: spaces[2] };
    const deny = (digest, workspace = target, mode = AccessMode.CONSISTENT_READ) =>
      assert.rejects(main.transactionForSession(digest, workspace, mode, () => assert.fail("Denied callback ran")),
        { category: "permission" });
    await deny(currentDigest);
    await control.query("insert into control.organization_memberships (organization_id, actor_id, role) values ($1, $2, 'member')",
      [target.organizationId, actor]);
    await control.query("insert into control.workspace_memberships (organization_id, workspace_id, actor_id, role) values ($1, $2, $3, 'viewer')",
      [target.organizationId, target.workspaceId, actor]);
    await control.query("insert into control.actors (id) values ($1)", [actorId]);
    await control.query("insert into control.organization_memberships (organization_id, actor_id, role) values ($1, $2, 'owner')",
      [orgs[0], actorId]);
    assert.deepEqual(await main.transactionForActor({ actorId, organizationId: orgs[0], workspaceId: spaces[0] },
      AccessMode.CONSISTENT_READ, get), { committed: true });
    assert.deepEqual(await main.transactionForSession(currentDigest, target, AccessMode.CONSISTENT_READ, get), { updatedByEditor: true });
    await deny(currentDigest, { ...target, workspaceId: spaces[3] });
    await deny(currentDigest, { organizationId: orgs[0], workspaceId: spaces[0], actorId });
    await deny(currentDigest, { ...target, actorId, role: "admin" }, AccessMode.WRITE);
    await control.query("update control.workspace_memberships set revoked_at = clock_timestamp() where actor_id = $1", [actor]);
    await deny(currentDigest);
    await control.query("update control.workspace_memberships set revoked_at = null where actor_id = $1", [actor]);
    await control.query("update control.actors set disabled_at = clock_timestamp() where id = $1", [actor]);
    assert.equal((await session(current)).status, 401);
    await deny(currentDigest);
    await control.query("update control.actors set disabled_at = null where id = $1", [actor]);

    const idle = issuedCookie(await login());
    const absolute = await control.query(`update control.auth_sessions
      set absolute_expires_at = clock_timestamp() + interval '2 minutes',
          expires_at = clock_timestamp() + interval '1 minute'
      where token_digest = $1 returning absolute_expires_at`, [currentDigest]);
    const rotation = await Promise.all([
      request("rotate", { cookie: current }),
      request("rotate", { cookie: current, server: otherBase }),
    ]);
    assert.deepEqual(rotation.map(({ status }) => status).sort(), [204, 401]);
    const rotated = issuedCookie(rotation.find(({ status }) => status === 204));
    assert.equal((await session(current)).status, 401);
    await deny(currentDigest);
    assert.equal((await session(rotated)).status, 200);
    const rotatedRow = (await control.query("select expires_at, absolute_expires_at from control.auth_sessions where token_digest = $1",
      [readSessionDigest(rotated)])).rows[0];
    assert.deepEqual(rotatedRow, { expires_at: absolute.rows[0].absolute_expires_at, absolute_expires_at: absolute.rows[0].absolute_expires_at });
    await control.query("update control.auth_sessions set expires_at = clock_timestamp() - interval '1 second' where token_digest = $1",
      [readSessionDigest(idle)]);
    assert.equal((await session(idle)).status, 401);
    assert.equal((await request("rotate", { cookie: idle })).status, 401);
    await deny(readSessionDigest(idle));

    const other = issuedCookie(await login());
    const logout = await request("logout", { cookie: rotated });
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get("set-cookie"), /^__Host-session=; Path=\/; Expires=/);
    assert.equal((await session(rotated, otherBase)).status, 401);
    assert.equal((await session(other, otherBase)).status, 200);
    const siblingSession = issuedCookie(await login());
    assert.equal((await request("logout-all", { cookie: other, server: otherBase })).status, 204);
    assert.equal((await session(other)).status, 401);
    assert.equal((await session(siblingSession)).status, 401);
    assert.equal((await request("logout-all", { cookie: other })).status, 401);
    assert.equal((await control.query("select 1 from control.auth_sessions where actor_id = $1", [actor])).rowCount, 0);

    const audit = (await control.query("select event, actor_id, request_id from control.auth_audit_events")).rows;
    assert.deepEqual(audit.map(({ event }) => event).sort(), [
      "registration", "registration", "login_failed", "login_failed", "login_failed",
      "login", "login", "login", "login", "login", "rotation", "logout", "logout_all",
    ].sort());
    for (const record of audit) {
      assert.ok(requestIds.has(record.request_id));
      if (record.event === "login_failed") assert.equal(record.actor_id, null);
      else if (record.event !== "registration") assert.equal(record.actor_id, actor);
    }

    const accountKey = randomBytes(32).toString("hex");
    const addressKey = randomBytes(32).toString("hex");
    const outcomes = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      outcomes.push(...await Promise.all([main.auth.allowAttempt(addressKey, accountKey), alternate.auth.allowAttempt(addressKey, accountKey)]));
    }
    assert.equal(outcomes.filter(Boolean).length, 10);
  });

  await t.test("F03.3 provisions tenants once, isolates them and recovers from database failures", async (managementTest) => {
    const config = { AUTH_ORIGIN: "https://app.example.test", AUTH_RATE_LIMIT_KEY: "ab".repeat(32) };
    // A deliberately mismapped endpoint has a healthy database with the wrong shard identity.
    const options = { DB_POOL_MAX: "5", [primaryRef[0]]: url(shardB, roles[3]) };
    const first = router(options);
    const second = router(options);
    const base = await listen(managementTest, createServer(createApp(first.management.check, { config, store: first.auth }, first.management)));
    const portProbe = createServer().listen(0, "127.0.0.1");
    await once(portProbe, "listening");
    const { port } = portProbe.address();
    await new Promise((resolve) => portProbe.close(resolve));
    const processBase = "http://127.0.0.1:" + port;
    const api = spawn(process.execPath, [fileURLToPath(new URL("../../apps/api/dist/index.js", import.meta.url))], {
      env: { ...process.env, ...env, ...options, ...config, PORT: String(port) }, stdio: "ignore",
    });
    const stopped = once(api, "close");
    managementTest.after(async () => {
      api.kill();
      await stopped;
    });
    for (let attempt = 0; attempt < 40; attempt++) {
      if ((await fetch(processBase + "/health/live").catch(() => null))?.ok) break;
      await setTimeout(100);
    }
    assert.equal((await fetch(processBase + "/health/ready")).status, 200);
    const servers = [base, processBase];
    async function newActorSession() {
      const { rows: [{ id }] } = await control.query("insert into control.actors default values returning id");
      const session = newSessionToken();
      await control.query("insert into control.auth_sessions values ($1, $2, now() + interval '10 minutes', now() + interval '1 hour')",
        [session.digest, id]);
      return { id, ...session };
    }
    const [owner, other, viewer] = [await newActorSession(), await newActorSession(), await newActorSession()];
    const organizations = "/v1/organizations";
    async function call(path, { actor = owner, method = "GET", body, key, server = 0 } = {}) {
      const headers = { Cookie: `${sessionCookie}=${actor.token}`, Origin: config.AUTH_ORIGIN, "X-CSRF-Protection": "1" };
      if (body) headers["Content-Type"] = "application/json";
      if (key) headers["Idempotency-Key"] = key;
      const response = await fetch(servers[server] + path, { method, headers, body: body && JSON.stringify(body) });
      return { status: response.status, body: response.status === 204 ? null : await response.json(),
        requestId: response.headers.get("X-Request-Id") };
    }
    const create = (path, key, name, extras) => call(path, { method: "POST", body: { name }, key, ...extras });
    const rename = (path, name, actor) => call(path, { method: "PATCH", body: { name }, actor });
    const setRole = (orgPath, id, role, actor, server) => call(orgPath + "/memberships/" + id,
      { method: "PATCH", body: { role }, actor, server });

    // Verify the other shard is skipped even though its endpoint responds.
    await control.query("update control.shards set lifecycle = 'draining' where id = $1", [shardIds[1]]);
    try {
      assert.equal((await create(organizations, randomUUID(), "No healthy active shard")).status, 503);
    } finally {
      await control.query("update control.shards set lifecycle = 'active' where id = $1", [shardIds[1]]);
    }

    const orgKey = randomUUID();
    // A control-side owner write failure must roll back the organization and its routing reservation.
    await control.query(`create function control.fail_fixture_owner() returns trigger language plpgsql as $$
      begin raise sqlstate '08006' using message = 'simulated control failure'; end $$;
      create trigger fixture_owner_failure before insert on control.organization_memberships
      for each row execute function control.fail_fixture_owner()`);
    try {
      assert.equal((await create(organizations, orgKey, "Agency")).status, 503);
      assert.equal((await control.query("select id from control.organizations where creation_key = $1", [orgKey])).rowCount, 0);
    } finally {
      await control.query("drop trigger fixture_owner_failure on control.organization_memberships; drop function control.fail_fixture_owner()");
    }

    // A shard write failure leaves a durable, hidden reservation and its owner on the control primary.
    await ownerB.query(`create function tenant.fail_fixture_route() returns trigger language plpgsql as $$
      begin raise sqlstate '08006' using message = 'simulated shard failure'; end $$;
      create trigger fixture_route_failure before insert on tenant.organization_routes
      for each row execute function tenant.fail_fixture_route()`);
    let org;
    try {
      const failed = await create(organizations, orgKey, "Agency");
      assert.equal(failed.status, 503);
      assert.equal(failed.body.error.code, "PROVISIONING_UNAVAILABLE");
      const { rows: [entry] } = await control.query(`select o.id, o.provisioning_state, m.role, a.status, a.shard_id
        from control.organizations o join control.organization_memberships m on m.organization_id = o.id
        join control.organization_shards a on a.organization_id = o.id where o.creation_key = $1`, [orgKey]);
      org = entry.id;
      assert.deepEqual(entry, { id: org, provisioning_state: "failed", role: "owner", status: "paused", shard_id: shardIds[1] });
      assert.equal((await ownerB.query("select 1 from tenant.organization_routes where organization_id = $1", [org])).rowCount, 0);
      assert.equal((await call(organizations + "/" + org)).status, 404);
      assert.deepEqual((await call(organizations)).body, { items: [], nextCursor: null });
    } finally {
      await ownerB.query("drop trigger fixture_route_failure on tenant.organization_routes; drop function tenant.fail_fixture_route()");
    }
    const duplicates = await Promise.all([0, 1].map((server) => create(organizations, orgKey, "Agency", { server })));
    for (const result of duplicates) {
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.deepEqual(result.body, { id: org, name: "Agency", role: "owner" });
    }
    const orgPath = organizations + "/" + org;
    const workspaces = orgPath + "/workspaces";
    assert.equal((await create(organizations, orgKey, "Different")).body.error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal((await call(orgPath, { actor: other })).status, 404);
    assert.equal((await rename(orgPath, "Other", other)).status, 404);
    assert.deepEqual((await rename(orgPath, "Renamed Agency")).body, { id: org, name: "Renamed Agency", role: "owner" });
    assert.equal((await create(organizations, orgKey, "Agency")).body.name, "Renamed Agency");
    assert.deepEqual((await ownerB.query("select routing_version, enabled from tenant.organization_routes where organization_id = $1", [org])).rows,
      [{ routing_version: 2, enabled: true }]);

    // Interrupt publication after the shard commits. Existing tenant entry points must reject the pending workspace.
    const workspaceKey = randomUUID();
    await control.query(`create function control.fail_fixture_publish() returns trigger language plpgsql as $$
      begin raise sqlstate '08006' using message = 'simulated publish failure'; end $$;
      create trigger fixture_publish_failure before update of provisioning_state on control.workspaces
      for each row when (new.provisioning_state = 'ready') execute function control.fail_fixture_publish()`);
    let workspace;
    try {
      assert.equal((await create(workspaces, workspaceKey, "Studio")).status, 503);
      const { rows: [entry] } = await control.query("select id, provisioning_state from control.workspaces where creation_key = $1", [workspaceKey]);
      assert.equal(entry.provisioning_state, "pending");
      workspace = entry.id;
      const workspacePath = workspaces + "/" + workspace;
      assert.equal((await call(workspacePath)).status, 404);
      assert.equal((await call(workspacePath + "/switch", { method: "POST" })).status, 404);
      assert.deepEqual((await call(workspaces)).body, { items: [], nextCursor: null });
      const scope = { organizationId: org, workspaceId: workspace };
      await assert.rejects(first.transactionForSession(owner.digest, scope, AccessMode.CONSISTENT_READ, get), { category: "permission" });
      await assert.rejects(first.transaction(context(org, workspace), AccessMode.CONSISTENT_READ, get), { category: "permission" });
      const shard = await connect(url(shardB, roles[3]));
      await shard.query("BEGIN");
      try {
        await shard.query("select set_config('app.organization_id', $1, true), set_config('app.workspace_id', $2, true)", [org, workspace]);
        assert.equal((await shard.query("select id from tenant.workspaces")).rows[0]?.id, workspace);
      } finally {
        await shard.query("ROLLBACK");
      }
    } finally {
      await control.query("drop trigger fixture_publish_failure on control.workspaces; drop function control.fail_fixture_publish()");
    }
    const workspaceDuplicates = await Promise.all([0, 1].map((server) => create(workspaces, workspaceKey, "Studio", { server })));
    assert.deepEqual(workspaceDuplicates.map(({ status, body }) => ({ status, body })),
      [0, 1].map(() => ({ status: 201, body: { id: workspace, organizationId: org, name: "Studio" } })));
    assert.equal((await create(workspaces, workspaceKey, "Different")).body.error.code, "IDEMPOTENCY_CONFLICT");
    const sibling = (await create(workspaces, randomUUID(), "Sibling")).body.id;
    const workspacePath = workspaces + "/" + workspace;
    const siblingPath = workspaces + "/" + sibling;
    const scope = { organizationId: org, workspaceId: workspace };
    await control.query("insert into control.organization_memberships (organization_id, actor_id, role) values ($1,$2,'admin'), ($1,$3,'member')",
      [org, other.id, viewer.id]);
    await control.query("insert into control.workspace_memberships (organization_id, workspace_id, actor_id, role) values ($1,$2,$3,'viewer')",
      [org, workspace, viewer.id]);
    const outsiderKey = randomUUID();
    const outsiderDuplicates = await Promise.all([0, 1].map((server) => create(organizations, outsiderKey, "Unrelated", { actor: other, server })));
    assert.deepEqual(outsiderDuplicates.map(({ status }) => status), [201, 201]);
    assert.deepEqual(outsiderDuplicates[0].body, outsiderDuplicates[1].body);
    const outsider = outsiderDuplicates[0].body.id;
    assert.equal((await call(organizations + "/" + outsider)).status, 404);
    assert.equal((await call(organizations + "/" + outsider + "/workspaces/" + workspace, { actor: other })).status, 404);
    assert.equal((await call(siblingPath, { actor: viewer })).status, 404);
    assert.equal((await call(workspaces, { actor: viewer })).body.items.length, 1);
    assert.equal((await create(workspaces, randomUUID(), "Unauthorized", { actor: viewer })).status, 403);
    assert.equal((await rename(workspacePath, "Unauthorized", viewer)).status, 403);
    assert.equal((await rename(workspacePath, "Renamed Studio", other)).status, 200);
    assert.equal((await call(workspacePath + "/switch", { method: "POST", actor: viewer })).status, 200);
    assert.equal((await call("/v1/workspace-context", { actor: viewer, server: 1 })).body.workspace.id, workspace);
    assert.equal((await call("/v1/workspace-context")).body.workspace, null);
    await first.transactionForSession(owner.digest, scope, AccessMode.WRITE, ({ settings }) => settings.replace({ marker: true }));
    assert.deepEqual(await second.transactionForSession(viewer.digest, scope, AccessMode.CONSISTENT_READ, get), { marker: true });
    await assert.rejects(first.transactionForSession(viewer.digest, scope, AccessMode.WRITE, get), { category: "permission" });
    await assert.rejects(first.transactionForSession(viewer.digest, { ...scope, workspaceId: sibling }, AccessMode.CONSISTENT_READ, get),
      { category: "permission" });

    assert.equal((await setRole(orgPath, other.id, "owner", other)).status, 403);
    assert.equal((await setRole(orgPath, owner.id, null, owner)).body.error.code, "LAST_OWNER");
    await assert.rejects(control.query("delete from control.organization_memberships where organization_id = $1 and actor_id = $2", [org, owner.id]),
      { code: "P0305" });
    assert.equal((await setRole(orgPath, viewer.id, null, owner)).status, 204);
    assert.equal((await call("/v1/workspace-context", { actor: viewer })).body.workspace, null);
    assert.equal((await call(workspacePath + "/switch", { method: "POST", actor: viewer })).status, 404);
    assert.equal((await setRole(orgPath, other.id, "owner", owner)).status, 204);
    const demotions = await Promise.all([
      setRole(orgPath, owner.id, "member", owner, 0),
      setRole(orgPath, other.id, "member", other, 1),
    ]);
    assert.deepEqual(demotions.map(({ status }) => status).sort(), [204, 409]);
    assert.equal((await control.query(`select 1 from control.organization_memberships
      where organization_id = $1 and role = 'owner' and revoked_at is null`, [org])).rowCount, 1);
    const audits = (await control.query(`select event, count(*)::int as count from control.tenant_audit_events
      where organization_id = $1 group by event`, [org])).rows;
    assert.deepEqual(Object.fromEntries(audits.map(({ event, count }) => [event, count])), {
      organization_reserved: 1, provision_failed: 1, provision_ready: 3, workspace_reserved: 2,
      organization_updated: 1, workspace_updated: 1, workspace_switched: 1, membership_updated: 3,
    });
    const controlRuntime = await connect(url(controlDb, roles[1]));
    for (const table of ["organizations", "workspaces", "tenant_audit_events"]) {
      await assert.rejects(controlRuntime.query(`select * from control.${table}`), { code: "42501" });
    }
    const reader = await connect(url(shardB, "shard_reader"));
    await assert.rejects(reader.query("select tenant.provision_scope($1, $2, null, 2)", [shardIds[1], org]), { code: "42501" });
    await control.query("delete from control.auth_sessions where token_digest = $1", [viewer.digest]);
    assert.equal((await call(orgPath, { actor: viewer })).status, 401);
  });

  await t.test("F03.4 accepts verified invitations once and enforces current membership on the control primary", async (inviteTest) => {
    const config = { AUTH_ORIGIN: "https://app.example.test", AUTH_RATE_LIMIT_KEY: "bc".repeat(32) };
    const alternate = router();
    const local = createLocalEmailDelivery();
    const servers = await Promise.all([main, alternate].map((instance) =>
      listen(inviteTest, createServer(createApp(instance.management.check,
        { config, store: instance.auth }, instance.management, local.delivery)))));
    const actorFixture = async (email) => {
      const { rows: [{ id }] } = await control.query("insert into control.actors default values returning id");
      if (email) await control.query("insert into control.auth_credentials (actor_id, email, password_hash, verified_email) values ($1,$2,'fixture',$2)", [id, email]);
      const session = newSessionToken();
      await control.query("insert into control.auth_sessions values ($1,$2,now()+interval '10 minutes',now()+interval '1 hour')",
        [session.digest, id]);
      return { id, cookie: `${sessionCookie}=${session.token}` };
    };
    const owner = await actorFixture();
    const outsider = await actorFixture("outsider@invite.example.test");
    const adminActor = await actorFixture("admin@invite.example.test");
    const call = async (path, { actor = owner, method = "GET", body, server = 0, key } = {}) => {
      const headers = { Origin: config.AUTH_ORIGIN, "X-CSRF-Protection": "1" };
      if (actor.cookie) headers.Cookie = actor.cookie;
      if (body) headers["Content-Type"] = "application/json";
      if (key) headers["Idempotency-Key"] = key;
      const response = await fetch(servers[server] + "/v1" + path, { method, headers, body: body && JSON.stringify(body) });
      return { status: response.status, cookie: response.headers.get("set-cookie")?.split(";")[0],
        body: response.status === 204 ? null : await response.json(), request: response.headers.get("x-request-id") };
    };
    const create = async (path, name, actor) => {
      const result = await call(path, { actor, method: "POST", body: { name }, key: randomUUID() });
      assert.equal(result.status, 201);
      return result.body.id;
    };
    const org = await create("/organizations", "Invitation fixtures");
    const orgPath = "/organizations/" + org;
    const workspace = await create(orgPath + "/workspaces", "Shared workspace");
    const workspacePath = orgPath + "/workspaces/" + workspace;
    const otherWorkspace = await create(orgPath + "/workspaces", "Sibling workspace");
    const otherOrg = await create("/organizations", "Unrelated organization", outsider);
    const invitePath = (path) => path + "/invitations";
    const send = (path, email, role, actor) => call(invitePath(path), { method: "POST", body: { email, role }, actor });
    const sendAndTake = async (path, email, role, actor) => {
      assert.equal((await send(path, email, role, actor)).status, 202);
      assert.equal((await call(invitePath(path), { actor })).status, 200);
      const [message] = local.take();
      assert.ok(message);
      return message;
    };
    const manage = (path, entry, action, actor) =>
      call(invitePath(path) + "/" + entry.id + "/" + action, { actor, method: "POST" });
    const accept = (entry, actor, server) => call("/invitations/accept",
      { actor, server, method: "POST", body: { token: entry.token } });
    const change = (path, actorId, role, actor, server) =>
      call(path + "/memberships/" + actorId, { actor, server, method: "PATCH", body: { role } });
    const unavailable = async (entry, actor) => {
      const refused = await accept(entry, actor);
      assert.equal(refused.status, 404);
      assert.equal(refused.body.error.message, "Invitation unavailable.");
    };

    const email = "new@invite.example.test";
    const workspaceInvite = await sendAndTake(workspacePath, email, "viewer");
    const digest = newSessionToken();
    const invitation = (await control.query("select token_digest from control.invitations where id = $1", [workspaceInvite.id])).rows[0];
    assert.match(invitation.token_digest, /^[a-f0-9]{64}$/);
    assert.notEqual(invitation.token_digest, workspaceInvite.token);
    assert.deepEqual((await send(workspacePath, email, "editor")).body, { status: "accepted" });
    assert.deepEqual(local.take(), []);
    assert.equal((await manage(workspacePath, workspaceInvite, "resend")).status, 429);
    assert.equal((await manage(orgPath + "/workspaces/" + otherWorkspace, workspaceInvite, "revoke")).status, 404);
    assert.equal((await manage("/organizations/" + otherOrg, workspaceInvite, "revoke", outsider)).status, 404);
    assert.equal((await call(invitePath(workspacePath), { actor: outsider })).status, 404);
    await unavailable(workspaceInvite, outsider);
    await unavailable(digest, outsider);

    const registration = { email, password: "local fixture passphrase" };
    assert.equal((await call("/auth/register", { actor: {}, method: "POST", body: registration })).status, 202);
    const login = await call("/auth/login", { actor: {}, method: "POST", body: registration });
    assert.equal(login.status, 204);
    const credential = (await control.query("select actor_id, verified_email from control.auth_credentials where email = $1", [email])).rows[0];
    assert.equal(credential.verified_email, null);
    const newcomer = { id: credential.actor_id, cookie: login.cookie };
    const runtime = await connect(url(controlDb, roles[1]));
    await assert.rejects(runtime.query("update control.auth_credentials set verified_email = email"), { code: "42501" });
    await assert.rejects(runtime.query("select token_digest from control.invitations"), { code: "42501" });
    await unavailable(workspaceInvite, newcomer);
    const verificationRequest = "/auth/verification/request";
    const verify = (entry, actor, server) => call("/auth/verify-email",
      { actor, server, method: "POST", body: { token: entry.token } });
    assert.equal((await call(verificationRequest, { actor: {}, method: "POST" })).status, 401);
    assert.equal((await call(verificationRequest, { actor: newcomer, method: "POST" })).status, 202);
    const [oldProof] = local.take();
    assert.equal(oldProof?.type, "verify-email");
    assert.equal(oldProof.email, email);
    assert.equal((await verify(oldProof, outsider)).status, 404);
    assert.equal((await call(verificationRequest, { actor: newcomer, method: "POST" })).status, 202);
    assert.deepEqual(local.take(), []);
    await control.query(`update control.auth_action_tokens set issued_at = now() - interval '25 hours',
      expires_at = now() - interval '1 minute' where actor_id = $1 and purpose = 'verify-email'`, [newcomer.id]);
    assert.equal((await verify(oldProof, newcomer)).status, 404);
    const requests = await Promise.all([0, 1].map((server) =>
      call(verificationRequest, { actor: newcomer, server, method: "POST" })));
    assert.deepEqual(requests.map(({ status }) => status), [202, 202]);
    const [proof, extra] = local.take();
    assert.equal(proof?.type, "verify-email");
    assert.equal(extra, undefined);
    assert.equal((await verify(oldProof, newcomer)).status, 404);
    const verifications = await Promise.all([verify(proof, newcomer, 0), verify(proof, newcomer, 1)]);
    assert.deepEqual(verifications.map(({ status }) => status).sort(), [204, 404]);
    assert.equal((await verify(proof, newcomer)).status, 404);
    assert.equal((await control.query("select verified_email from control.auth_credentials where actor_id = $1", [newcomer.id])).rows[0].verified_email, email);
    assert.equal((await control.query("select 1 from control.auth_audit_events where actor_id = $1 and event = 'email_verified'",
      [newcomer.id])).rowCount, 1);

    await control.query("alter table control.tenant_audit_events add constraint fixture_no_accept " +
      "check (event <> 'invitation_accepted') not valid");
    try {
      assert.equal((await accept(workspaceInvite, newcomer)).status, 500);
      assert.equal((await control.query("select 1 from control.organization_memberships where organization_id = $1 and actor_id = $2",
        [org, newcomer.id])).rowCount, 0);
      assert.equal((await control.query("select accepted_at from control.invitations where id = $1",
        [workspaceInvite.id])).rows[0].accepted_at, null);
    } finally {
      await control.query("alter table control.tenant_audit_events drop constraint fixture_no_accept");
    }

    const accepted = await Promise.all([accept(workspaceInvite, newcomer, 0), accept(workspaceInvite, newcomer, 1)]);
    assert.deepEqual(accepted.map(({ status }) => status), [204, 204]);
    await unavailable(workspaceInvite, outsider);
    const audit = (await control.query("select event, request_id from control.tenant_audit_events where invitation_id = $1",
      [workspaceInvite.id])).rows;
    assert.deepEqual(audit.map(({ event }) => event).sort(), ["invitation_accepted", "invitation_created"]);
    assert.ok(accepted.some(({ request }) => request === audit.find(({ event }) => event === "invitation_accepted").request_id));

    const digestFor = (actor) => readSessionDigest(actor.cookie);
    const scope = { organizationId: org, workspaceId: workspace };
    const access = (actor, target = scope, mode = AccessMode.CONSISTENT_READ) =>
      alternate.transactionForSession(digestFor(actor), target, mode, async () => true);
    assert.equal(await access(newcomer), true);
    await assert.rejects(access(newcomer, { ...scope, workspaceId: otherWorkspace }), { category: "permission" });
    await assert.rejects(access(newcomer, scope, AccessMode.WRITE), { category: "permission" });
    assert.deepEqual(new Set((await call(workspacePath + "/memberships")).body.items.map(({ role }) => role)), new Set(["owner", "viewer"]));
    assert.equal((await change(workspacePath, newcomer.id, "editor", newcomer)).status, 403);
    assert.equal((await change(orgPath, newcomer.id, "owner", newcomer)).status, 403);
    assert.equal((await change(workspacePath, newcomer.id, "editor")).status, 204);
    assert.equal(await access(newcomer, scope, AccessMode.WRITE), true);
    assert.equal((await change(workspacePath, newcomer.id, null)).status, 204);
    assert.equal((await accept(workspaceInvite, newcomer)).status, 204);
    await assert.rejects(access(newcomer), { category: "permission" });
    assert.equal((await send(workspacePath, email, "editor")).status, 202);
    assert.deepEqual(local.take(), []);
    await control.query("update control.invitations set sent_at = now() - interval '16 minutes' where id = $1", [workspaceInvite.id]);

    const adminInvite = await sendAndTake(orgPath, "admin@invite.example.test", "admin");
    assert.equal((await accept(adminInvite, adminActor)).status, 204);
    assert.equal((await send(orgPath, "blocked@invite.example.test", "admin", adminActor)).status, 403);
    assert.equal((await change(orgPath, adminActor.id, "owner", adminActor)).status, 403);
    assert.equal((await change(orgPath, owner.id, null)).status, 409);

    const expiring = await sendAndTake(workspacePath, email, "editor");
    await control.query("update control.invitations set sent_at = now() - interval '49 hours', expires_at = now() - interval '1 minute' where id = $1", [expiring.id]);
    assert.equal((await call(invitePath(workspacePath))).body.items.find(({ id }) => id === expiring.id).status, "expired");
    await unavailable(expiring, newcomer);
    assert.equal((await manage(workspacePath, expiring, "resend")).status, 202);
    const [replacement] = local.take();
    await unavailable(expiring, newcomer);
    assert.equal((await accept(replacement, newcomer)).status, 204);
    assert.equal(await access(newcomer, scope, AccessMode.WRITE), true);

    const pending = await sendAndTake(orgPath + "/workspaces/" + otherWorkspace, email, "viewer", adminActor);
    assert.equal((await change(orgPath, adminActor.id, "member")).status, 204);
    await unavailable(pending, newcomer);
    assert.equal((await manage(orgPath + "/workspaces/" + otherWorkspace, pending, "revoke")).status, 204);
    await unavailable(pending, newcomer);

    assert.equal((await change(orgPath, newcomer.id, null)).status, 204);
    await assert.rejects(access(newcomer), { category: "permission" });
    assert.equal((await accept(replacement, newcomer)).status, 204);
    await assert.rejects(access(newcomer), { category: "permission" });
    const organizationInvite = await sendAndTake(orgPath, email, "member");
    assert.equal((await accept(organizationInvite, newcomer)).status, 204);
    assert.equal((await send(orgPath, email, "member")).status, 429);
    await assert.rejects(access(newcomer), { category: "permission" });
    assert.equal((await change(orgPath, adminActor.id, "owner")).status, 204);
    const removals = await Promise.all([change(orgPath, owner.id, null, owner, 0),
      change(orgPath, adminActor.id, null, adminActor, 1)]);
    assert.deepEqual(removals.map(({ status }) => status).sort(), [204, 409]);
    assert.equal((await control.query("select 1 from control.organization_memberships where organization_id = $1 and role = 'owner' and revoked_at is null",
      [org])).rowCount, 1);
  });

  await t.test("F03.5 recovers accounts through single-use proof and revokes sessions across instances", async (recoveryTest) => {
    const config = { AUTH_ORIGIN: "https://app.example.test", AUTH_RATE_LIMIT_KEY: randomBytes(32).toString("hex") };
    const local = createLocalEmailDelivery();
    const servers = await Promise.all([main, router()].map((instance) =>
      listen(recoveryTest, createServer(createApp(instance.auth.check, { config, store: instance.auth }, undefined, local.delivery)))));
    const call = async (path, body, { cookie, server = 0, method = "POST" } = {}) => {
      const headers = { Origin: config.AUTH_ORIGIN, "X-CSRF-Protection": "1" };
      if (cookie) headers.Cookie = cookie;
      if (body) headers["Content-Type"] = "application/json";
      const response = await fetch(servers[server] + "/v1/auth/" + path, { method, headers, body: body && JSON.stringify(body) });
      return { status: response.status, cookie: response.headers.get("set-cookie")?.split(";")[0],
        body: response.status === 204 ? null : await response.json(), request: response.headers.get("x-request-id") };
    };
    const email = "recovery@example.test";
    const password = "initial synthetic passphrase";
    const credentials = { email, password };
    assert.equal((await call("register", credentials)).status, 202);
    const first = await call("login", credentials);
    const second = await call("login", credentials, { server: 1 });
    assert.deepEqual([first.status, second.status], [204, 204]);
    const actor = (await call("session", null, { cookie: first.cookie, method: "GET" })).body.actorId;

    assert.equal((await call("verification/request", null, first)).status, 202);
    const [verification] = local.take();
    const unknown = await call("forgot-password", { email: "missing-recovery@example.test" });
    const known = await call("forgot-password", { email });
    assert.deepEqual([unknown.status, unknown.body], [known.status, known.body]);
    assert.equal(known.status, 202);
    const [expired, extra] = local.take();
    assert.equal(expired?.type, "reset-password");
    assert.equal(extra, undefined);
    const stored = (await control.query("select token_digest from control.auth_action_tokens where actor_id = $1 and purpose = 'reset-password'", [actor])).rows[0];
    assert.match(stored.token_digest, /^[a-f0-9]{64}$/);
    assert.notEqual(stored.token_digest, expired.token);
    assert.equal((await call("forgot-password", { email }, { server: 1 })).status, 202);
    assert.deepEqual(local.take(), []);

    assert.equal((await call("verify-email", { token: expired.token }, first)).status, 404);
    const reset = (entry, password, server = 0) => call("reset-password", { token: entry.token, password }, { server });
    const candidate = "new synthetic passphrase one";
    assert.equal((await reset(verification, candidate)).status, 404);
    await control.query(`update control.auth_action_tokens set issued_at = now() - interval '31 minutes',
      expires_at = now() - interval '1 minute' where actor_id = $1 and purpose = 'reset-password'`, [actor]);
    assert.equal((await reset(expired, candidate)).status, 404);
    assert.equal((await call("forgot-password", { email })).status, 202);
    const [current] = local.take();
    assert.equal(current?.type, "reset-password");
    assert.equal((await reset(expired, candidate)).status, 404);

    await control.query(`alter table control.auth_audit_events add constraint fixture_no_reset
      check (event <> 'password_reset') not valid`);
    try {
      assert.equal((await reset(current, candidate)).status, 500);
      assert.equal((await call("session", null, { cookie: first.cookie, method: "GET" })).status, 200);
    } finally {
      await control.query("alter table control.auth_audit_events drop constraint fixture_no_reset");
    }

    const candidates = [candidate, "new synthetic passphrase two"];
    const attempts = await Promise.all(candidates.map((value, server) => reset(current, value, server)));
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [204, 404]);
    const winner = attempts.findIndex(({ status }) => status === 204);
    assert.equal((await reset(current, candidates[winner])).status, 404);
    for (const session of [first, second]) {
      assert.equal((await call("session", null, { cookie: session.cookie, server: 1, method: "GET" })).status, 401);
      assert.equal((await call("rotate", null, session)).status, 401);
    }
    assert.equal((await call("login", credentials)).status, 401);
    assert.equal((await call("login", { email, password: candidates[1 - winner] })).status, 401);
    const recovered = await call("login", { email, password: candidates[winner] });
    assert.equal(recovered.status, 204);
    assert.equal((await call("verify-email", { token: verification.token }, recovered)).status, 404);
    assert.equal((await control.query("select verified_email from control.auth_credentials where actor_id = $1", [actor])).rows[0].verified_email, null);
    const audit = (await control.query("select request_id from control.auth_audit_events where actor_id = $1 and event = 'password_reset'", [actor])).rows;
    assert.deepEqual(audit, [{ request_id: attempts[winner].request }]);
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

    await admin.query(`grant temp on database "${controlDb}" to control_runtime`);
    try {
      assert.equal(await main.auth.check(), false);
    } finally {
      await admin.query(`revoke temp on database "${controlDb}" from control_runtime`);
    }
    assert.equal(await main.auth.check(), true);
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
    const latest = (await loadMigrationPlan("tenant")).at(-1).version;
    await ownerA.query("update tenant_meta.migration_history set version = $1 where version = $2", [latest + 1, latest]);
    try {
      await assert.rejects(main.transaction(a, AccessMode.CONSISTENT_READ, get), { category: "schema_version" });
    } finally {
      await ownerA.query("update tenant_meta.migration_history set version = $1 where version = $2", [latest, latest + 1]);
    }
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

  await t.test("F05.2 dispatches the transactional outbox across shards and survives process termination", async (outboxTest) => {
    const scopeA = { organizationId: orgs[1], workspaceId: spaces[1], actorId: randomUUID() };
    const scopeB = { organizationId: orgs[2], workspaceId: spaces[3], actorId: randomUUID() };
    const scopeRevoked = { ...scopeB, actorId: randomUUID() };
    for (const { actorId, organizationId } of [scopeA, scopeB, scopeRevoked]) {
      await control.query("insert into control.actors (id) values ($1)", [actorId]);
      await control.query("insert into control.organization_memberships values ($1, $2, 'admin')", [organizationId, actorId]);
    }
    const workerEnv = { NODE_ENV: "test", WORKER_DIRECTORY_URL: url(controlDb, controlWorkerRole),
      DB_SHARD_ENDPOINT_REFS: primaryRef.join(","), DB_POOL_MAX: "3", DB_STATEMENT_TIMEOUT_MS: "500",
      DB_CONNECT_TIMEOUT_MS: "500", [primaryRef[0]]: url(shardA, shardWorkerRole), [primaryRef[1]]: url(shardB, shardWorkerRole) };
    await verifyOutbox(outboxTest, {
      workerEnv, ownerA, ownerB, scopeA, scopeB, scopeRevoked, shardIds, shardRefs: primaryRef, router,
      workerB: await connect(url(shardB, shardWorkerRole)), producerB: await connect(url(shardB, roles[3])),
      readerB: await connect(url(shardB, roles[4])),
      setActorDisabled: (actor, disabled) => control.query(
        "update control.actors set disabled_at = case when $2 then clock_timestamp() end where id = $1", [actor, disabled]),
    });
  });

  await t.test("F05.3 compiled API and workers ingest, fence and recover signed webhooks", async (webhookTest) => {
    const scopes = [
      { organizationId: orgs[1], workspaceId: spaces[1], actorId: randomUUID() },
      { organizationId: orgs[2], workspaceId: spaces[3], actorId: randomUUID() },
    ];
    for (const { actorId, organizationId } of scopes) {
      await control.query("insert into control.actors (id) values ($1)", [actorId]);
      await control.query("insert into control.organization_memberships values ($1, $2, 'admin')", [organizationId, actorId]);
    }
    const workerEnv = { NODE_ENV: "test", WORKER_DIRECTORY_URL: url(controlDb, controlWorkerRole),
      DB_SHARD_ENDPOINT_REFS: primaryRef.join(","), DB_POOL_MAX: "3", DB_STATEMENT_TIMEOUT_MS: "500",
      DB_CONNECT_TIMEOUT_MS: "500", WORKER_LEASE_MS: "1600", WORKER_HEARTBEAT_MS: "200",
      [primaryRef[0]]: url(shardA, shardWorkerRole), [primaryRef[1]]: url(shardB, shardWorkerRole) };
    await verifyWebhooks(webhookTest, {
      apiEnv: { ...env, DB_POOL_MAX: "5" }, workerEnv, control, ownerA, ownerB, scopes,
      controlRuntime: await connect(url(controlDb, roles[1])), directoryWorker: await connect(url(controlDb, controlWorkerRole)),
      runtime: await connect(url(shardA, roles[3])), reader: await connect(url(shardA, roles[4])),
      shardWorker: await connect(url(shardA, shardWorkerRole)),
    });
  });
  await t.test("F06.1-B trusted provider connections and cross-plane authorization", async (connectionTest) => {
    const scopes = [
      { organizationId: orgs[1], workspaceId: spaces[1], actorId: randomUUID() },
      { organizationId: orgs[2], workspaceId: spaces[3], actorId: randomUUID() },
    ];
    for (const { actorId, organizationId } of scopes) {
      await control.query("insert into control.actors (id) values ($1)", [actorId]);
      await control.query("insert into control.organization_memberships values ($1,$2,'admin')", [organizationId, actorId]);
    }
    const sibling = { ...scopes[0], workspaceId: randomUUID() };
    await control.query("insert into control.workspaces (id,organization_id,name) values ($1,$2,'Connection sibling')",
      [sibling.workspaceId, sibling.organizationId]);
    await seedWorkspace(ownerA, sibling.organizationId, sibling.workspaceId, {});
    const workerEnv = { NODE_ENV: "test", WORKER_DIRECTORY_URL: url(controlDb, controlWorkerRole),
      DB_SHARD_ENDPOINT_REFS: primaryRef.join(","), DB_POOL_MAX: "3", DB_STATEMENT_TIMEOUT_MS: "500",
      DB_CONNECT_TIMEOUT_MS: "500", [primaryRef[0]]: url(shardA, shardWorkerRole), [primaryRef[1]]: url(shardB, shardWorkerRole) };
    // Earlier replica scenarios leave a directory reference set. Configure that
    // reference so eventual reads reach the connection service's explicit denial.
    const unavailableReplica = new URL(url(shardA, roles[4]));
    unavailableReplica.port = "1";
    const connectionRouter = (overrides) => router({
      DB_SHARD_ENDPOINT_REFS: [...primaryRef, replicaRef].join(","), [replicaRef]: unavailableReplica.href, ...overrides,
    });
    await verifyConnections(connectionTest, { router: connectionRouter, control, controlPeer: await connect(url(controlDb, roles[0])),
      owner: ownerA, scopes, sibling, workerEnv,
      runtime: await connect(url(controlDb, roles[1])), reader: await connect(url(shardA, roles[4])),
      worker: await connect(url(shardA, shardWorkerRole)) });
    await verifyCredentials(connectionTest, { router: connectionRouter, control, owner: ownerA, scopes, sibling,
      env: { ...env, PROVIDER_SYNTHETIC_ENABLED: "1", DB_POOL_MAX: "3", DB_STATEMENT_TIMEOUT_MS: "5000" },
      runtime: await connect(url(shardA, roles[3])), reader: await connect(url(shardA, roles[4])),
      worker: await connect(url(shardA, shardWorkerRole)) });
  });
  await t.test("F05.4 operational security and failure isolation", async (operationsTest) => {
    const scopes = [
      { organizationId: orgs[1], workspaceId: spaces[1], actorId: randomUUID() },
      { organizationId: orgs[2], workspaceId: spaces[3], actorId: randomUUID() },
    ];
    for (const { actorId, organizationId } of scopes) {
      await control.query("insert into control.actors (id) values ($1)", [actorId]);
      await control.query("insert into control.organization_memberships values ($1,$2,'admin')", [organizationId, actorId]);
    }
    const workerEnv = { NODE_ENV: "test", WORKER_DIRECTORY_URL: url(controlDb, controlWorkerRole),
      DB_SHARD_ENDPOINT_REFS: primaryRef.join(","), DB_POOL_MAX: "3", DB_STATEMENT_TIMEOUT_MS: "500",
      DB_CONNECT_TIMEOUT_MS: "500", WORKER_LEASE_MS: "1600", WORKER_HEARTBEAT_MS: "200",
      [primaryRef[0]]: url(shardA, shardWorkerRole), [primaryRef[1]]: url(shardB, shardWorkerRole) };
    await verifyOperations(operationsTest, { apiEnv: { ...env, DB_POOL_MAX: "5" }, workerEnv, control, ownerA, ownerB, scopes, router, admin,
      runtime: await connect(url(shardB, shardWorkerRole)), controlRuntime: await connect(url(controlDb, roles[1])),
      reader: await connect(url(shardB, roles[4])) });
  });
});
