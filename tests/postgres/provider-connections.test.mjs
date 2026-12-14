import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { migrate } from "../../packages/db/dist/migrations.js";

const { Client } = createRequire(new URL("../../packages/db/package.json", import.meta.url))("pg");

test("provider connection migration enforces scoped metadata and lifecycle", async (t) => {
  const endpoint = new URL(process.env.TEST_DATABASE_URL);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname), "Disposable loopback PostgreSQL required");
  const admin = new Client({ connectionString: endpoint.href });
  await admin.connect();
  const database = `f061_${randomUUID().replaceAll("-", "")}`;
  const roles = ["shard_migrator", "shard_runtime", "shard_reader", "shard_job_worker"];
  const passwords = new Map(roles.map((role) => [role, randomBytes(32).toString("hex")]));
  const createdRoles = [];
  let owner;
  let runtime;
  t.after(async () => {
    await runtime?.end();
    await owner?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    for (const role of createdRoles) await admin.query(`DROP ROLE "${role}"`);
    await admin.end();
  });
  for (const role of roles) {
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${passwords.get(role)}'`);
    createdRoles.push(role);
  }
  await admin.query(`CREATE DATABASE "${database}"`);
  await admin.query(`REVOKE CONNECT, TEMP ON DATABASE "${database}" FROM PUBLIC`);
  await admin.query(`GRANT CONNECT ON DATABASE "${database}" TO ${roles.join(", ")}`);
  await admin.query(`GRANT CREATE ON DATABASE "${database}" TO shard_migrator`);
  function url(role) {
    const result = new URL(endpoint);
    result.pathname = `/${database}`;
    result.username = role;
    result.password = passwords.get(role);
    return result.href;
  }
  const shard = randomUUID();
  const env = { NODE_ENV: "test", DB_TENANT_DIRECT_URL: url("shard_migrator"), DB_MIGRATION_APPLY: "1" };
  assert.equal((await migrate("tenant", "apply", env, shard)).length, 8);
  owner = new Client({ connectionString: url("shard_migrator") });
  runtime = new Client({ connectionString: url("shard_runtime") });
  await owner.connect();
  await runtime.connect();
  const org = randomUUID();
  const workspace = randomUUID();
  const other = randomUUID();
  await owner.query("insert into tenant.organization_routes values ($1, 1, true)", [org]);
  await owner.query("select set_config('app.organization_id',$1,false), set_config('app.workspace_id',$2,false)", [org, workspace]);
  await owner.query("insert into tenant.workspaces values ($1, $2)", [org, workspace]);
  await owner.query("select set_config('app.workspace_id',$1,false)", [other]);
  await owner.query("insert into tenant.workspaces values ($1, $2)", [org, other]);
  await runtime.query("begin");
  await runtime.query("select set_config('app.organization_id',$1,true), set_config('app.workspace_id',$2,true), set_config('app.authorization_expires_at',(transaction_timestamp() + interval '2 seconds')::text,true)", [org, workspace]);
  const inserted = await runtime.query("insert into tenant.provider_connections (organization_id,workspace_id,provider) values ($1,$2,'facebook') returning id", [org, workspace]);
  const id = inserted.rows[0].id;
  await runtime.query("commit");
  await runtime.query("begin");
  await runtime.query("select set_config('app.organization_id',$1,true), set_config('app.workspace_id',$2,true)", [org, other]);
  assert.equal((await runtime.query("select id from tenant.provider_connections where id=$1", [id])).rowCount, 0);
  await runtime.query("rollback");
  await runtime.query("begin");
  await runtime.query("select set_config('app.organization_id',$1,true), set_config('app.workspace_id',$2,true), set_config('app.authorization_expires_at',(transaction_timestamp() + interval '2 seconds')::text,true)", [org, workspace]);
  await assert.rejects(runtime.query("update tenant.provider_connections set status='active', authorization_revision=2 where id=$1", [id]), { code: "42501" });
  await runtime.query("rollback");
  await runtime.query("begin");
  await runtime.query("select set_config('app.organization_id',$1,true), set_config('app.workspace_id',$2,true), set_config('app.authorization_expires_at',(transaction_timestamp() + interval '2 seconds')::text,true)", [org, workspace]);
  await assert.rejects(runtime.query("update tenant.provider_connections set status='error' where id=$1", [id]), { code: "23514" });
  await runtime.query("rollback");
  await runtime.query("begin");
  await runtime.query("select set_config('app.organization_id',$1,true), set_config('app.workspace_id',$2,true), set_config('app.authorization_expires_at',(transaction_timestamp() + interval '2 seconds')::text,true)", [org, workspace]);
  const changed = await runtime.query("update tenant.provider_connections set status='error', authorization_revision=2 where id=$1 and authorization_revision=1 returning authorization_revision", [id]);
  assert.equal(changed.rows[0].authorization_revision, 2);
  assert.equal((await runtime.query("update tenant.provider_connections set status='pending', authorization_revision=3 where id=$1 and authorization_revision=1", [id])).rowCount, 0);
  await runtime.query("commit");
  await runtime.query("begin");
  await runtime.query("select set_config('app.organization_id',$1,true), set_config('app.workspace_id',$2,true)", [org, workspace]);
  await runtime.query("update tenant.provider_connections set status='pending', authorization_revision=3 where id=$1", [id]);
  await assert.rejects(runtime.query("commit"), { code: "42501" });
  const policy = await owner.query("select relrowsecurity, relforcerowsecurity from pg_class where oid='tenant.provider_connections'::regclass");
  assert.deepEqual(policy.rows[0], { relrowsecurity: true, relforcerowsecurity: true });
  assert.equal((await owner.query("select has_table_privilege('shard_runtime','tenant.provider_connections','DELETE') as allowed")).rows[0].allowed, false);
});
