import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AccessMode, createJobWorkerStore, tenantContextFromAuthorization } from "../../packages/db/dist/index.js";
import { waitFor } from "./outbox.mjs";

export async function verifyConnections(t, { router, control, controlPeer, owner, scopes, sibling, workerEnv, runtime, reader, worker }) {
  const [scope, other] = scopes;
  const enabled = router({ PROVIDER_SYNTHETIC_ENABLED: "1", DB_POOL_MAX: "3", DB_STATEMENT_TIMEOUT_MS: "5000" });
  const disabled = router();
  const run = (fn, target = scope, mode = AccessMode.WRITE) => enabled.transactionForActor(target, mode, ({ connections }) => fn(connections));
  const create = () => run((c) => c.create("synthetic"));
  const attach = async (connection, target = scope, resource = randomUUID(), client = control) => {
    const { rows: [row] } = await client.query(`insert into webhook_directory.bindings
      (provider,account_ref,resource_ref,organization_id,workspace_id,actor_id,connection_id,connection_revision,capabilities)
      values ('synthetic','f061',$1,$2,$3,$4,$5,$6,ARRAY['webhooks']) returning id`,
    [resource, target.organizationId, target.workspaceId, target.actorId, connection.id, connection.revision + 1]);
    return { id: row.id, resource };
  };
  const activate = (connection) => run((c) => c.transition(connection.id, connection.revision, "pending", "active"));
  const authorize = (connection, capability = "webhooks") => run((c) => c.authorize(connection.id, connection.revision, capability));
  const incoming = (binding) => ({ provider: "synthetic", account: "f061", resource: binding.resource,
    eventId: randomUUID(), eventType: "synthetic.probe", version: 1, digest: "a".repeat(64),
    payload: { result: "success", delayMs: 0 } });
  const receive = (binding, target = enabled) => target.receiveWebhook(incoming(binding), randomUUID(), new AbortController().signal);
  const store = createJobWorkerStore({ ...workerEnv, PROVIDER_SYNTHETIC_ENABLED: "1" });
  const storeDisabled = createJobWorkerStore(workerEnv);
  t.after(async () => { await store.close(); await storeDisabled.close(); });
  const shards = await store.refreshShards();
  await storeDisabled.refreshShards();
  const shard = shards.find(({ reference }) => reference === workerEnv.DB_SHARD_ENDPOINT_REFS.split(",")[0]);

  async function authorizeAcrossExpiredLock(id, start) {
    let decision;
    await owner.query("begin");
    try {
      await owner.query("select set_config('app.organization_id',$1,true), set_config('app.workspace_id',$2,true)",
        [scope.organizationId, scope.workspaceId]);
      const locked = await owner.query("select id from tenant.provider_connections where id=$1 for update", [id]);
      assert.equal(locked.rowCount, 1);
      decision = start();
      decision.catch(() => {});
      await waitFor(async () => (await owner.query(`select exists(select 1 from pg_locks waiting
        join pg_locks held using (locktype, transactionid)
        where waiting.locktype = 'transactionid' and not waiting.granted and held.granted
          and held.pid = pg_backend_pid()) as waiting`)).rows[0].waiting,
      "authorization to wait on the connection row lock");
      await delay(2100);
    } finally {
      await owner.query("rollback");
      await decision?.catch(() => {});
    }
    return decision;
  }

  await t.test("connection routines retain migrator ownership, fixed search paths and narrow execution grants", async () => {
    for (const [client, signature, expectedOwner, allowed] of [
      [owner, "tenant_jobs.connection_allows(uuid,uuid,uuid,uuid,integer)", "shard_migrator", ["shard_migrator", "shard_runtime", "shard_job_worker"]],
      [control, "webhook_directory.connection_proof(uuid,uuid,uuid,uuid)", "control_migrator", ["control_migrator", "control_runtime"]],
      [control, "webhook_directory.binding_connection(uuid,uuid,uuid,uuid)", "control_migrator", ["control_migrator", "control_runtime", "control_job_worker"]],
    ]) {
      const { rows: [routine] } = await client.query(`select r.rolname as owner, r.rolsuper, r.rolbypassrls,
        p.prosecdef, p.proconfig from pg_proc p join pg_roles r on r.oid=p.proowner where p.oid=$1::regprocedure`, [signature]);
      assert.deepEqual(routine, { owner: expectedOwner, rolsuper: false, rolbypassrls: false,
        prosecdef: true, proconfig: ["search_path=pg_catalog"] });
      const { rows } = await client.query(`select coalesce(r.rolname,'PUBLIC') as grantee, a.privilege_type
        from pg_proc p cross join lateral aclexplode(p.proacl) a left join pg_roles r on r.oid=a.grantee
        where p.oid=$1::regprocedure`, [signature]);
      assert.deepEqual(rows.map(({ grantee }) => grantee).sort(), [...allowed].sort());
      assert.ok(rows.every(({ privilege_type }) => privilege_type === "EXECUTE"));
    }
    for (const role of ["shard_reader", "control_runtime", "control_job_worker"]) {
      assert.equal((await owner.query("select has_function_privilege($1,'tenant_jobs.connection_allows(uuid,uuid,uuid,uuid,integer)','EXECUTE') as allowed", [role])).rows[0].allowed, false);
    }
  });

  await t.test("trusted reservation, capability intersection, primary scope and immutable ownership", async () => {
    const pending = await create();
    await assert.rejects(activate(pending), { category: "permission" });
    const binding = await attach(pending);
    await assert.rejects(attach(await create(), other, binding.resource), { code: "23505" });
    await assert.rejects(control.query("update webhook_directory.bindings set connection_id=$2 where id=$1",
      [binding.id, randomUUID()]), { code: "23514" });
    await assert.rejects(runtime.query("update webhook_directory.bindings set capabilities=ARRAY['advertising'] where id=$1", [binding.id]),
      { code: "42501" });
    const active = await activate(pending);
    assert.equal(active.revision, 2);
    assert.deepEqual(await authorize(active), { id: active.id, revision: 2, capability: "webhooks" });
    const fence = (org, workspace, connection, reservation, revision) => worker.query(
      "select tenant_jobs.connection_allows($1,$2,$3,$4,$5) as allowed", [org, workspace, connection, reservation, revision]);
    assert.equal((await fence(scope.organizationId, scope.workspaceId, active.id, binding.id, 2)).rows[0].allowed, true);
    for (const args of [
      [other.organizationId, other.workspaceId, active.id, binding.id, 2],
      [scope.organizationId, scope.workspaceId, randomUUID(), binding.id, 2],
      [scope.organizationId, scope.workspaceId, active.id, randomUUID(), 2],
      [scope.organizationId, scope.workspaceId, active.id, binding.id, 1],
    ]) assert.equal((await fence(...args)).rows[0].allowed, false);
    await assert.rejects(authorize(active, "advertising"), { category: "permission" });
    await assert.rejects(authorize({ ...active, revision: 1 }), { category: "permission" });
    await assert.rejects(disabled.transactionForActor(scope, AccessMode.WRITE, ({ connections }) =>
      connections.authorize(active.id, active.revision, "webhooks")), { category: "permission" });
    assert.equal(await run((c) => c.get(active.id), other), null);
    assert.equal(await run((c) => c.get(active.id), sibling), null);
    await assert.rejects(run((c) => c.authorize(active.id, 2, "webhooks"), sibling), { category: "permission" });
    await assert.rejects(run((c) => c.authorize(active.id, 2, "webhooks"), other), { category: "permission" });
    await assert.rejects(run((c) => c.get(active.id), scope, AccessMode.EVENTUAL_READ), { category: "permission" });
    await assert.rejects(enabled.transaction(tenantContextFromAuthorization(scope), AccessMode.WRITE,
      ({ connections }) => connections.get(active.id)), { category: "permission" });
    await assert.rejects(enabled.transactionForSession("0".repeat(64), scope, AccessMode.WRITE,
      ({ connections }) => connections.get(active.id)), { category: "permission" });
    await assert.rejects(run((c) => c.create("synthetic"), scope, AccessMode.CONSISTENT_READ), { category: "read_only" });
    let escaped;
    await run(async (c) => { escaped = c; });
    await assert.rejects(escaped.get(active.id), { category: "tenant_context" });
    const real = await run((c) => c.create("facebook"));
    await assert.rejects(activate(real), { category: "permission" });
    await assert.rejects(authorize(real), { category: "permission" });
    const mismatched = await create();
    await attach(mismatched, other);
    await assert.rejects(activate(mismatched), { category: "permission" });
    await assert.rejects(reader.query("select * from tenant.provider_connections"), { code: "42501" });
    await assert.rejects(worker.query("select * from tenant.provider_connections"), { code: "42501" });
    await assert.rejects(reader.query("select tenant_jobs.connection_allows($1,$2,$3,$4,2)",
      [scope.organizationId, scope.workspaceId, active.id, binding.id]), { code: "42501" });
    assert.equal((await worker.query("select has_schema_privilege(current_user,'tenant','USAGE') as allowed"))
      .rows[0].allowed, false);

    const viewer = randomUUID();
    await control.query("insert into control.actors(id) values ($1)", [viewer]);
    await control.query("insert into control.organization_memberships values ($1,$2,'member')", [scope.organizationId, viewer]);
    await control.query("insert into control.workspace_memberships values ($1,$2,$3,'viewer')",
      [scope.organizationId, scope.workspaceId, viewer]);
    await assert.rejects(run((c) => c.create("synthetic"), { ...scope, actorId: viewer }), { category: "permission" });
    await control.query("update control.actors set disabled_at=clock_timestamp() where id=$1", [scope.actorId]);
    try { await assert.rejects(authorize(active), { category: "permission" }); }
    finally { await control.query("update control.actors set disabled_at=null where id=$1", [scope.actorId]); }
    await control.query("update control.organizations set suspended_at=clock_timestamp() where id=$1", [scope.organizationId]);
    try { await assert.rejects(authorize(active), { category: "permission" }); }
    finally { await control.query("update control.organizations set suspended_at=null where id=$1", [scope.organizationId]); }

    await control.query("update webhook_directory.bindings set revoked_at=clock_timestamp() where id=$1", [binding.id]);
    await assert.rejects(authorize(active), { category: "permission" });
    assert.equal(await receive(binding), "unmapped");
    await assert.rejects(control.query("update webhook_directory.bindings set revoked_at=null where id=$1", [binding.id]), { code: "23514" });
    await assert.rejects(attach(await create(), other, binding.resource), { code: "23505" });
  });

  await t.test("partial attachment, stale proof, concurrent transition and deadline rollback fail closed", async () => {
    const pending = await create();
    const binding = await attach(pending);
    await assert.rejects(receive(binding), { category: "permission" });
    const changed = await run((c) => c.transition(pending.id, 1, "pending", "error"));
    const retried = await run((c) => c.transition(pending.id, changed.revision, "error", "pending"));
    await assert.rejects(activate(retried), { category: "permission" });
    const pending2 = await create();
    await attach(pending2);
    const results = await Promise.allSettled([activate(pending2), activate(pending2)]);
    assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(results.find(({ status }) => status === "rejected").reason.category, "conflict");
    await assert.rejects(run(async (c) => {
      await c.transition(pending2.id, 2, "active", "revoked");
      await new Promise((resolve) => setTimeout(resolve, 2100));
    }), { category: "permission" });
    assert.equal((await run((c) => c.get(pending2.id))).status, "active");
    // No external effects occur in this capability check; the row lock fences a
    // concurrent lifecycle change until the authorized transaction completes.
    let release;
    let locked;
    const ready = new Promise((resolve) => { locked = resolve; });
    const held = run(async (c) => {
      await c.authorize(pending2.id, 2, "webhooks");
      locked();
      await new Promise((resolve) => { release = resolve; });
    });
    await ready;
    let completed = false;
    const revocation = run((c) => c.transition(pending2.id, 2, "active", "revoked")).then((r) => { completed = true; return r; });
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(completed, false);
    release();
    await held;
    await revocation;
    await assert.rejects(authorize({ id: pending2.id, revision: 2 }), { category: "permission" });
  });

  await t.test("capability checks reject expired decisions without requiring a subsequent mutation", async () => {
    const pending = await create();
    await attach(pending);
    const active = await activate(pending);
    await assert.rejects(run(async (c) => {
      await new Promise((resolve) => setTimeout(resolve, 2100));
      await c.authorize(active.id, active.revision, "webhooks");
    }), { category: "permission" });
  });

  await t.test("workspace capability authorization expires while waiting for a connection row lock", async () => {
    const pending = await create();
    await attach(pending);
    const active = await activate(pending);
    await assert.rejects(authorizeAcrossExpiredLock(active.id, () => authorize(active)), { category: "permission" });
    assert.deepEqual(await authorize(active), { id: active.id, revision: active.revision, capability: "webhooks" });
  });

  await t.test("independent concurrent ownership claims reserve exactly one original workspace", async () => {
    const first = await create();
    const second = await run((c) => c.create("synthetic"), other);
    const resource = randomUUID();
    const results = await Promise.allSettled([
      attach(first, scope, resource, control), attach(second, other, resource, controlPeer),
    ]);
    assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(results.find(({ status }) => status === "rejected").reason.code, "23505");
    const winner = results.findIndex(({ status }) => status === "fulfilled");
    const { rows: [reservation] } = await control.query(
      "select organization_id,workspace_id,connection_id from webhook_directory.bindings where provider='synthetic' and account_ref='f061' and resource_ref=$1", [resource]);
    assert.deepEqual(reservation, { organization_id: [scope, other][winner].organizationId,
      workspace_id: [scope, other][winner].workspaceId, connection_id: [first, second][winner].id });
  });

  await t.test("expired and error states deny retained capabilities and stale reactivation", async () => {
    for (const state of ["expired", "error"]) {
      const pending = await create();
      const binding = await attach(pending);
      const active = await activate(pending);
      const inactive = await run((c) => c.transition(active.id, active.revision, "active", state));
      await assert.rejects(authorize(active), { category: "permission" });
      await assert.rejects(authorize(inactive), { category: "permission" });
      await assert.rejects(receive(binding), { category: "permission" });
      const retried = await run((c) => c.transition(inactive.id, inactive.revision, state, "pending"));
      await assert.rejects(activate(retried), { category: "permission" });
    }
  });

  await t.test("worker execution authorization expires while waiting for a connection row lock", async () => {
    const pending = await create();
    const binding = await attach(pending);
    const active = await activate(pending);
    await receive(binding);
    const event = (await store.outbox.due(shard, 100)).find(({ payload }) => payload.bindingId === binding.id);
    assert.ok(event);
    const waitingStore = createJobWorkerStore({ ...workerEnv, PROVIDER_SYNTHETIC_ENABLED: "1", DB_STATEMENT_TIMEOUT_MS: "5000" });
    try {
      await waitingStore.refreshShards();
      assert.equal(await authorizeAcrossExpiredLock(active.id, () => waitingStore.authorize(shard, event)), "denied");
      assert.equal(await waitingStore.authorize(shard, event), "allowed");
    } finally {
      await waitingStore.close();
      await run((c) => c.transition(active.id, active.revision, "active", "revoked"));
      await store.outbox.resolve(shard, event, "dispatch", 100, 100);
    }
  });

  await t.test("linked webhook ingress, dispatch, renewal and settlement consult tenant connection", async () => {
    const pending = await create();
    const binding = await attach(pending);
    const active = await activate(pending);
    await assert.rejects(receive(binding, disabled), { category: "permission" });
    assert.equal(await receive(binding), "accepted");
    const event = (await store.outbox.due(shard, 100)).find(({ payload }) => payload.bindingId === binding.id);
    assert.ok(event);
    assert.equal(await storeDisabled.authorize(shard, event), "denied");
    assert.equal(await store.authorize(shard, event), "allowed");
    assert.equal((await store.outbox.resolve(shard, event, "dispatch", 100, 100)).status, "dispatched");
    const job = await store.claim(shard, "connection_fixture", 5000, 1000);
    assert.equal(job.payload.bindingId, binding.id);
    assert.equal(await store.renew(shard, job, "connection_fixture", 5000), true);
    await run((c) => c.transition(active.id, 2, "active", "revoked"));
    await assert.rejects(receive(binding), { category: "permission" });
    assert.equal(await store.authorize(shard, job), "denied");
    assert.equal(await store.renew(shard, job, "connection_fixture", 5000), false);
    assert.equal(await store.finish(shard, job, "connection_fixture", { outcome: "success" }, 100, 100), "failed");
    const persisted = (await owner.query("select status,failure_code from tenant_jobs.jobs where id=$1", [job.id])).rows[0];
    assert.deepEqual(persisted, { status: "failed", failure_code: "permission_revoked" });

    const next = await create();
    const nextBinding = await attach(next);
    await activate(next);
    assert.equal(await receive(nextBinding), "accepted");
    const queued = (await store.outbox.due(shard, 100)).find(({ payload }) => payload.bindingId === nextBinding.id);
    await run((c) => c.transition(next.id, 2, "active", "disconnected"));
    assert.equal((await store.outbox.resolve(shard, queued, "dispatch", 100, 100)).status, "failed");
    await assert.rejects(run((c) => c.transition(next.id, 3, "disconnected", "pending")), { category: "constraint" });
  });
}
