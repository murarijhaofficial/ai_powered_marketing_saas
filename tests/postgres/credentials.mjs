import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AccessMode } from "../../packages/db/dist/index.js";
import { createProviderCredentialStore } from "../../packages/db/dist/router.js";
import { waitFor } from "./outbox.mjs";

export async function verifyCredentials(t, { router, control, owner, scopes, sibling, env, runtime, reader, worker }) {
  const [scope, other] = scopes;
  const key = { id: "synthetic_v1", key: randomBytes(32).toString("base64url") };
  const store = createProviderCredentialStore(env, { activeKeyId: key.id, keys: [key] });
  const enabled = router({ PROVIDER_SYNTHETIC_ENABLED: "1" });
  t.after(() => store.close());
  const metadata = (run) => enabled.transactionForActor(scope, AccessMode.WRITE, ({ connections }) => run(connections));
  const deny = { category: "permission" };
  const synthetic = Buffer.from("synthetic-provider-credential");
  const replacement = Buffer.from("replacement-synthetic-credential");
  const expires = () => Date.now() + 120_000;
  const never = () => assert.fail("Unauthorized credential reached the consumer");

  async function connection() {
    const pending = await metadata((c) => c.create("synthetic"));
    const { rows: [binding] } = await control.query(`insert into webhook_directory.bindings
      (provider, account_ref, resource_ref, organization_id, workspace_id, actor_id, connection_id, connection_revision, capabilities)
      values ('synthetic', 'f062b', $1, $2, $3, $4, $5, 2, ARRAY['webhooks']) returning id`,
    [randomUUID(), scope.organizationId, scope.workspaceId, scope.actorId, pending.id]);
    const active = await metadata((c) => c.transition(pending.id, 1, "pending", "active"));
    const target = { connectionId: active.id, connectionRevision: active.revision, credentialRevision: 0 };
    return { target, binding: binding.id };
  }

  async function scoped(client, run) {
    await client.query("begin");
    try {
      await client.query("select set_config('app.organization_id',$1,true), set_config('app.workspace_id',$2,true)",
        [scope.organizationId, scope.workspaceId]);
      const result = await run();
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  }

  async function read(target, expected = synthetic) {
    let borrowed;
    assert.equal(await store.withCredential(scope, target, (bytes) => {
      assert.deepEqual(bytes, expected);
      borrowed = bytes;
    }), undefined);
    assert.deepEqual(borrowed, Buffer.alloc(expected.length));
  }

  const stored = (target) => scoped(owner, async () => (await owner.query(
    "select key_id, envelope, revision from tenant.provider_credentials where connection_id=$1", [target.connectionId])).rows[0]);

  await t.test("F06.2-B persists encrypted scope-bound data and grants only narrow routines", async () => {
    const { target, binding } = await connection();
    const credentialRevision = await store.write(scope, target, expires(), synthetic);
    assert.equal(credentialRevision, 1);
    await read({ ...target, credentialRevision });
    let failedBorrow;
    await assert.rejects(store.withCredential(scope, { ...target, credentialRevision }, (bytes) => {
      failedBorrow = bytes;
      throw new Error(bytes.toString());
    }), { message: "Database operation failed (unexpected)" });
    assert.deepEqual(failedBorrow, Buffer.alloc(synthetic.length));
    const row = await stored(target);
    assert.equal(row.key_id, key.id);
    assert.equal(row.revision, 1);
    assert.equal(JSON.stringify(row).includes(synthetic.toString()), false);
    assert.equal(JSON.stringify(row).includes(key.key), false);
    assert.deepEqual((await owner.query(`select relrowsecurity, relforcerowsecurity
      from pg_class where oid='tenant.provider_credentials'::regclass`)).rows[0],
    { relrowsecurity: true, relforcerowsecurity: true });
    assert.equal((await owner.query("select revision from tenant.provider_credentials where connection_id=$1",
      [target.connectionId])).rowCount, 0);
    for (const client of [runtime, reader, worker]) {
      await assert.rejects(client.query("select envelope from tenant.provider_credentials"), { code: "42501" });
    }
    for (const signature of ["read_provider_credential(uuid,uuid,integer,integer)",
      "write_provider_credential(uuid,uuid,integer,integer,bigint,jsonb)"]) {
      const { rows } = await owner.query(`select p.prosecdef, p.proconfig, r.rolsuper, r.rolbypassrls,
        pg_get_userbyid(a.grantee) as grantee, a.privilege_type from pg_proc p join pg_roles r on r.oid=p.proowner
        cross join lateral aclexplode(p.proacl) a where p.oid=('tenant.' || $1)::regprocedure`, [signature]);
      assert.deepEqual(rows.map(({ grantee }) => grantee).sort(), ["shard_migrator", "shard_runtime"]);
      assert.ok(rows.every((grant) => grant.prosecdef && !grant.rolsuper && !grant.rolbypassrls &&
        grant.proconfig[0] === "search_path=pg_catalog, pg_temp" && grant.privilege_type === "EXECUTE"));
    }
    const directRead = "select * from tenant.read_provider_credential($1,$2,2,1)";
    for (const client of [reader, worker, runtime]) {
      await assert.rejects(client.query(directRead, [target.connectionId, binding]), { code: "42501" });
    }
    await assert.rejects(scoped(runtime, () => runtime.query(directRead, [target.connectionId, binding])), { code: "42501" });
    assert.equal("withCredential" in enabled, false);
  });

  await t.test("F06.2-B denies cross-scope, non-owner, control-revoked and disconnected access", async () => {
    const { target, binding } = await connection();
    const current = { ...target, credentialRevision: await store.write(scope, target, expires(), synthetic) };
    const nonOwner = { ...scope, actorId: randomUUID() };
    await control.query("insert into control.actors (id) values ($1)", [nonOwner.actorId]);
    await control.query("insert into control.organization_memberships values ($1,$2,'admin')",
      [scope.organizationId, nonOwner.actorId]);
    assert.equal((await enabled.transactionForActor(nonOwner, AccessMode.WRITE,
      ({ connections }) => connections.get(target.connectionId))).id, target.connectionId);
    for (const unauthorized of [other, sibling, nonOwner]) {
      await assert.rejects(store.withCredential(unauthorized, current, never), deny);
      await assert.rejects(store.write(unauthorized, current, expires(), replacement), deny);
    }
    await control.query("update webhook_directory.bindings set revoked_at=clock_timestamp() where id=$1", [binding]);
    await assert.rejects(store.withCredential(scope, current, never), deny);
    await assert.rejects(store.write(scope, current, expires(), replacement), deny);
    await metadata((c) => c.transition(target.connectionId, 2, "active", "revoked"));
    await assert.rejects(store.withCredential(scope, { ...current, connectionRevision: 3 }, never), deny);
    await metadata((c) => c.transition(target.connectionId, 3, "revoked", "disconnected"));
    await assert.rejects(store.withCredential(scope, { ...current, connectionRevision: 4 }, never), deny);
    await assert.rejects(store.write(scope, { ...current, connectionRevision: 4 }, expires(), replacement), deny);
  });

  await t.test("F06.2-B rejects stale concurrent writes, tampering and same-scope replay", async () => {
    const { target } = await connection();
    const rev1 = { ...target, credentialRevision: await store.write(scope, target, expires(), synthetic) };
    const setEnvelope = (envelope) => scoped(owner, () => owner.query(
      "update tenant.provider_credentials set envelope=$2 where connection_id=$1", [target.connectionId, envelope]));
    const first = (await stored(target)).envelope;
    const writes = await Promise.allSettled([
      store.write(scope, rev1, expires(), replacement), store.write(scope, rev1, expires(), replacement),
    ]);
    assert.deepEqual(writes.filter(({ status }) => status === "fulfilled").map(({ value }) => value), [2]);
    assert.equal(writes.find(({ status }) => status === "rejected").reason.category, "conflict");
    const rev2 = { ...target, credentialRevision: 2 };
    await assert.rejects(store.withCredential(scope, rev1, never), deny);
    await read(rev2, replacement);
    const second = (await stored(target)).envelope;
    const bytes = Buffer.from(second.tag, "base64url");
    bytes[0] ^= 1;
    await setEnvelope({ ...second, tag: bytes.toString("base64url") });
    await assert.rejects(store.withCredential(scope, rev2, never), deny);
    await setEnvelope(first);
    await assert.rejects(store.withCredential(scope, rev2, never), deny);
    await setEnvelope(second);
    await scoped(owner, () => owner.query(
      "update tenant.provider_credentials set expires_at_ms=expires_at_ms+1000 where connection_id=$1", [target.connectionId]));
    await assert.rejects(store.withCredential(scope, rev2, never), deny);
  });

  await t.test("F06.2-B denies credential reads after a lock wait and rolls back expired writes at commit", async () => {
    const { target, binding } = await connection();
    const current = { ...target, credentialRevision: await store.write(scope, target, expires(), synthetic) };
    let waitingRead;
    let waitingWrite;
    await scoped(owner, async () => {
      assert.equal((await owner.query("select 1 from tenant.provider_credentials where connection_id=$1 for update",
        [target.connectionId])).rowCount, 1);
      waitingRead = store.withCredential(scope, current, never);
      waitingWrite = store.write(scope, current, expires(), replacement);
      waitingRead.catch(() => {});
      waitingWrite.catch(() => {});
      await waitFor(async () => (await owner.query(`select count(distinct waiter.pid) = 2 as waiting from pg_locks waiter
        where not waiter.granted and waiter.locktype in ('transactionid', 'tuple')
          and (pg_backend_pid() = any(pg_blocking_pids(waiter.pid)) or exists (
            select 1 from unnest(pg_blocking_pids(waiter.pid)) as blocker(pid)
            where pg_backend_pid() = any(pg_blocking_pids(blocker.pid))))`)).rows[0].waiting,
      "credential read and write authorization to block on the credential row");
      await delay(2100);
    });
    await assert.rejects(waitingRead, deny);
    await assert.rejects(waitingWrite, deny);
    await read(current);
    const { envelope } = await stored(target);
    await assert.rejects(scoped(runtime, async () => {
      await runtime.query("select set_config('app.authorization_expires_at',(transaction_timestamp()+interval '2 seconds')::text,true)");
      const result = await runtime.query("select tenant.write_provider_credential($1,$2,2,1,$3,$4) as revision",
        [target.connectionId, binding, expires(), envelope]);
      assert.equal(result.rows[0].revision, 2);
      await delay(2100);
    }), { code: "42501" });
    await read(current);
    const { rows: [clock] } = await owner.query("select floor(extract(epoch from clock_timestamp()) * 1000)::text as now");
    await assert.rejects(store.write(scope, current, Number(clock.now), replacement), deny);
    await scoped(owner, () => owner.query(
      "update tenant.provider_credentials set expires_at_ms=$2 where connection_id=$1", [target.connectionId, clock.now]));
    await assert.rejects(store.withCredential(scope, current, never), deny);
  });
}
