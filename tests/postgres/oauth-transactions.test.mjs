import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createPrimaryConnection } from "../../packages/db/dist/connection.js";
import { migrate } from "../../packages/db/dist/migrations.js";
import { createOAuthTransactionStore } from "../../packages/db/dist/oauth-transactions.js";

const { Client } = createRequire(new URL("../../packages/db/package.json", import.meta.url))("pg");
const hash = (value) => createHash("sha256").update(value);

test("OAuth intents on a restricted control primary", async (t) => {
  const endpoint = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(endpoint.hostname, "127.0.0.1");
  const admin = new Client({ connectionString: endpoint.href });
  await admin.connect();
  const name = `f063_${randomUUID().replaceAll("-", "")}`;
  const roles = ["control_migrator", "control_runtime", "control_job_worker", "shard_reader"];
  const installed = [];
  let created = false;
  let owner;
  let runtime;
  let control;
  t.after(async () => {
    await control?.close();
    await runtime?.end();
    await owner?.end();
    try {
      if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      for (const role of installed) await admin.query(`DROP ROLE "${role}"`);
    } finally {
      await admin.end();
    }
  });
  const passwords = new Map(roles.map((role) => [role, randomBytes(24).toString("hex")]));
  for (const role of roles) {
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${passwords.get(role)}'`);
    installed.push(role);
  }
  await admin.query(`CREATE DATABASE "${name}"`);
  created = true;
  await admin.query(`REVOKE CONNECT, TEMP ON DATABASE "${name}" FROM PUBLIC`);
  await admin.query(`GRANT CONNECT ON DATABASE "${name}" TO ${roles.join(", ")}`);
  await admin.query(`GRANT CREATE ON DATABASE "${name}" TO control_migrator`);
  function url(role) {
    const result = new URL(endpoint);
    result.pathname = `/${name}`;
    result.username = role;
    result.password = passwords.get(role);
    return result.href;
  }
  const env = { NODE_ENV: "test", DB_CONTROL_DIRECT_URL: url("control_migrator"), DB_MIGRATION_APPLY: "1" };
  const installedPlan = await migrate("control", "apply", env);
  assert.equal(installedPlan.length, 12);
  assert.ok(installedPlan.every(({ status }) => status === "applied"));
  assert.deepEqual(await migrate("control", "apply", env), installedPlan);
  owner = new Client({ connectionString: url("control_migrator") });
  runtime = new Client({ connectionString: url("control_runtime") });
  await owner.connect();
  await runtime.connect();
  control = createPrimaryConnection({ connectionString: url("control_runtime"), tls: false },
    { DB_POOL_MAX: 5, DB_CONNECT_TIMEOUT_MS: 2_000, DB_STATEMENT_TIMEOUT_MS: 5_000, DB_IDLE_TIMEOUT_MS: 30_000 });

  const [org, workspace, otherOrg, otherWorkspace, actor, outsider, peer, shard] = Array.from({ length: 8 }, () => randomUUID());
  const sessions = Array.from({ length: 4 }, () => randomBytes(32).toString("hex"));
  await owner.query("insert into control.actors (id) values ($1), ($2), ($3)", [actor, outsider, peer]);
  await owner.query("insert into control.organizations (id, name) values ($1, 'A'), ($2, 'B')", [org, otherOrg]);
  await owner.query("insert into control.workspaces (organization_id, id, name) values ($1, $2, 'A'), ($3, $4, 'B')",
    [org, workspace, otherOrg, otherWorkspace]);
  await owner.query("insert into control.shards (id, lifecycle, primary_ref) values ($1, 'active', 'DB_SHARD_TEST_URL')", [shard]);
  await owner.query("insert into control.organization_shards (organization_id, shard_id) values ($1,$3), ($2,$3)", [org, otherOrg, shard]);
  await owner.query("insert into control.organization_memberships (organization_id, actor_id, role) values ($1,$3,'admin'), ($2,$3,'admin'), ($1,$4,'admin'), ($1,$5,'member')",
    [org, otherOrg, actor, peer, outsider]);
  await owner.query("insert into control.workspace_memberships (organization_id, workspace_id, actor_id, role) values ($1,$2,$3,'viewer')",
    [org, workspace, outsider]);
  const createSession = (value, user) => owner.query(`insert into control.auth_sessions
    (token_digest, actor_id, expires_at, absolute_expires_at)
    values ($1, $2, now() + interval '30 minutes', now() + interval '12 hours')`, [value, user]);
  await createSession(sessions[0], actor);
  await createSession(sessions[1], actor);
  await createSession(sessions[2], outsider);
  await createSession(sessions[3], peer);
  const scope = { sessionDigest: sessions[0], organizationId: org, workspaceId: workspace, requestId: randomUUID() };
  const binding = { provider: "synthetic", issuer: "https://issuer.invalid", redirectUri: "https://app.invalid/callback" };
  const key = randomBytes(32);
  const store = createOAuthTransactionStore(control, binding, key);
  const proof = (started, overrides = {}) => ({ ...binding, state: started.state, ...overrides });

  await t.test("validates exact provider, issuer, redirect and trusted session and tenant bindings", async () => {
    for (const override of [{ issuer: "http://issuer.invalid" }, { issuer: "https://issuer.invalid?" },
      { redirectUri: "https://app.invalid/callback#" }, { redirectUri: "https://user@app.invalid/callback" }]) {
      assert.throws(() => createOAuthTransactionStore(control, { ...binding, ...override }, key), { category: "configuration" });
    }
    assert.equal(await store.start({ ...scope, organizationId: otherOrg }), null);
    assert.equal(await store.start({ ...scope, sessionDigest: sessions[2] }), null);
    const started = await store.start(scope);
    const callback = proof(started);
    for (const wrong of [{ provider: "other" }, { issuer: `${binding.issuer}/` },
      { redirectUri: `${binding.redirectUri}?next=elsewhere` }]) {
      assert.ok(await store.claim(scope, { ...callback, ...wrong }) === null);
      const changedConfig = createOAuthTransactionStore(control, { ...binding, ...wrong }, key);
      assert.ok(await changedConfig.claim(scope, { ...callback, ...wrong }) === null);
    }
    for (const wrong of [{ sessionDigest: sessions[1] }, { sessionDigest: sessions[2] }, { sessionDigest: sessions[3] },
      { organizationId: otherOrg, workspaceId: otherWorkspace }, { workspaceId: otherWorkspace }]) {
      assert.ok(await store.claim({ ...scope, ...wrong }, callback) === null);
    }
    const persisted = (await owner.query(`select state_digest, session_binding, verifier_envelope,
      expires_at > clock_timestamp() and expires_at <= clock_timestamp() + interval '5 minutes' as timely
      from control.oauth_transactions where id = $1`, [started.intentId])).rows[0];
    assert.ok(persisted.timely && persisted.state_digest === hash(started.state).digest("hex"));
    assert.ok(!persisted.session_binding.equals(Buffer.from(scope.sessionDigest, "hex")));
    const result = await store.claim(scope, callback);
    assert.equal(result.intentId, started.intentId);
    assert.equal(started.challengeMethod, "S256");
    assert.ok(started.challenge === hash(result.verifier).digest("base64url"));
    assert.ok(!persisted.verifier_envelope.includes(Buffer.from(result.verifier, "base64url")));
    assert.ok(await store.claim(scope, callback) === null);
    assert.equal(await store.finish({ ...scope, sessionDigest: sessions[3] }, result.intentId, "completed"), false);
    assert.equal(await store.finish(scope, result.intentId, "completed"), true);
    assert.equal(await store.finish(scope, result.intentId, "failed"), false);
  });

  await t.test("invalidates expired, cancelled, revoked and rerouted intents", async () => {
    const expired = await store.start(scope);
    await owner.query("update control.oauth_transactions set expires_at = clock_timestamp() where id = $1", [expired.intentId]);
    assert.ok(await store.claim(scope, proof(expired)) === null);
    assert.equal(await store.cancel(scope, expired.state), false);
    const cancelled = await store.start(scope);
    assert.equal(await store.cancel(scope, cancelled.state), true);
    assert.equal(await store.cancel(scope, cancelled.state), false);
    assert.ok(await store.claim(scope, proof(cancelled)) === null);
    const rerouted = await store.start(scope);
    await owner.query("update control.organization_shards set routing_version = routing_version + 1 where organization_id = $1", [org]);
    assert.ok(await store.claim(scope, proof(rerouted)) === null);
    const revoked = await store.start(scope);
    await owner.query("update control.organization_memberships set role = 'member' where organization_id = $1 and actor_id = $2", [org, actor]);
    assert.ok(await store.claim(scope, proof(revoked)) === null);
    await owner.query("update control.organization_memberships set role = 'admin' where organization_id = $1 and actor_id = $2", [org, actor]);
    const logoutScope = { ...scope, sessionDigest: sessions[1] };
    const loggedOut = await store.start(logoutScope);
    await owner.query("delete from control.auth_sessions where token_digest = $1", [sessions[1]]);
    assert.ok(await store.claim(logoutScope, proof(loggedOut)) === null);
  });

  await t.test("checks the database deadline after waiting on authorization locks", async () => {
    const started = await store.start(scope);
    await owner.query("update control.oauth_transactions set expires_at = clock_timestamp() + interval '2 seconds' where id = $1",
      [started.intentId]);
    await owner.query("begin");
    await owner.query("select id from control.actors where id = $1 for update", [actor]);
    const result = store.claim(scope, proof(started));
    try {
      let locked = false;
      for (let attempt = 0; attempt < 100 && !locked; attempt++) {
        const activity = await admin.query(`select exists (select 1 from pg_stat_activity
          where datname = $1 and usename = 'control_runtime' and wait_event_type = 'Lock'
            and query like '%from control.oauth_transition%') as locked`, [name]);
        locked = activity.rows[0].locked;
        if (!locked) await setTimeout(10);
      }
      assert.ok(locked);
      await owner.query(`select pg_sleep(greatest(0, extract(epoch from expires_at - clock_timestamp())))
        from control.oauth_transactions where id = $1`, [started.intentId]);
    } finally {
      await owner.query("rollback");
      assert.ok(await result === null);
    }
    assert.deepEqual((await owner.query("select status from control.oauth_transactions where id = $1",
      [started.intentId])).rows, [{ status: "pending" }]);
  });

  await t.test("racing claims yield one verifier and one audit event", async () => {
    const started = await store.start(scope);
    const outcomes = await Promise.all([store.claim(scope, proof(started)), store.claim(scope, proof(started))]);
    assert.equal(outcomes.filter(Boolean).length, 1);
    assert.deepEqual((await owner.query("select status, verifier_envelope from control.oauth_transactions where id = $1",
      [started.intentId])).rows, [{ status: "claimed", verifier_envelope: null }]);
    assert.equal(await store.finish(scope, started.intentId, "failed"), true);
    assert.deepEqual((await owner.query(`select transition from control.oauth_audit_events where intent_id = $1
      order by occurred_at`, [started.intentId])).rows.map(({ transition }) => transition), ["started", "claimed", "failed"]);
  });

  await t.test("a failed envelope check rolls back consumption and audit", async () => {
    const started = await store.start(scope);
    const wrongKey = createOAuthTransactionStore(control, binding, randomBytes(32));
    await assert.rejects(wrongKey.claim(scope, proof(started)), { message: "Database operation failed (unexpected)" });
    assert.deepEqual((await owner.query("select transition from control.oauth_audit_events where intent_id = $1",
      [started.intentId])).rows, [{ transition: "started" }]);
    assert.ok(await store.claim(scope, proof(started)));
  });

  await t.test("runtime can only use the scoped routines and the worker and reader grants stay closed", async () => {
    await assert.rejects(runtime.query("select * from control.oauth_transactions"), { code: "42501" });
    await assert.rejects(runtime.query("delete from control.oauth_audit_events"), { code: "42501" });
    await assert.rejects(runtime.query("select * from control.oauth_scope($1,$2,$3)", [sessions[0], org, workspace]), { code: "42501" });
    const result = await owner.query(`select relforcerowsecurity from pg_class
      where oid in ('control.oauth_transactions'::regclass, 'control.oauth_audit_events'::regclass)`);
    assert.deepEqual(result.rows.map((row) => row.relforcerowsecurity), [true, true]);
    const denied = await owner.query(`select has_function_privilege(role, proc.oid, 'EXECUTE') as allowed
      from pg_proc proc cross join unnest(array['control_job_worker','shard_reader']) as roles(role)
      where proc.pronamespace = 'control'::regnamespace and proc.proname like 'oauth_%'`);
    assert.equal(denied.rowCount, 6);
    assert.ok(denied.rows.every(({ allowed }) => !allowed));
    const audit = await owner.query(`select column_name from information_schema.columns
      where table_schema = 'control' and table_name = 'oauth_audit_events' order by ordinal_position`);
    assert.deepEqual(audit.rows.map(({ column_name }) => column_name),
      ["id", "occurred_at", "request_id", "intent_id", "actor_id", "organization_id", "workspace_id", "provider", "transition"]);
  });
});
