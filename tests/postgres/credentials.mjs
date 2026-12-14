import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AccessMode } from "../../packages/db/dist/index.js";
import { createCredentialCipher } from "../../packages/db/dist/credential-encryption.js";
import { createProviderCredentialStore } from "../../packages/db/dist/router.js";
import { waitFor } from "./outbox.mjs";

export async function verifyCredentials(t, { router, control, owner, scopes, sibling, env, runtime, reader, worker }) {
  const [scope, other] = scopes;
  const key = { id: "synthetic_v1", key: randomBytes(32).toString("base64url") };
  const store = createProviderCredentialStore(env, { activeKeyId: key.id, keys: [key] });
  const active = { id: "synthetic_v2", key: randomBytes(32).toString("base64url") };
  const rotating = createProviderCredentialStore(env, { activeKeyId: active.id, keys: [active, key] });
  const activeOnly = createProviderCredentialStore(env, { activeKeyId: active.id, keys: [active] });
  const enabled = router({ PROVIDER_SYNTHETIC_ENABLED: "1" });
  t.after(() => store.close());
  t.after(() => rotating.close());
  t.after(() => activeOnly.close());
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

  async function read(target, expected = synthetic, readerStore = store) {
    let borrowed;
    assert.equal(await readerStore.withCredential(scope, target, (bytes) => {
      assert.ok(bytes.equals(expected));
      borrowed = bytes;
    }), undefined);
    assert.ok(borrowed.equals(Buffer.alloc(expected.length)));
  }

  const stored = (target) => scoped(owner, async () => (await owner.query(
    "select key_id, envelope, revision, expires_at_ms from tenant.provider_credentials where connection_id=$1", [target.connectionId])).rows[0]);
  const rotationSql = "select tenant.rotate_provider_credential($1,$2,$3,$4,$5,$6,$7)";
  const lease = (client) => client.query(
    "select set_config('app.authorization_expires_at',(transaction_timestamp()+interval '2 seconds')::text,true)");

  async function historical() {
    const { target, binding } = await connection();
    return { binding, target: { ...target, credentialRevision: await store.write(scope, target, expires(), synthetic) } };
  }

  function candidate(target, row, revision = target.credentialRevision, secret = synthetic) {
    const cipher = createCredentialCipher({ activeKeyId: active.id, keys: [active] });
    const bytes = Buffer.alloc(16 + secret.length);
    try {
      bytes.writeUInt32BE(target.connectionRevision);
      bytes.writeUInt32BE(revision, 4);
      bytes.writeBigUInt64BE(BigInt(row.expires_at_ms), 8);
      secret.copy(bytes, 16);
      return cipher.encrypt({ organizationId: scope.organizationId, workspaceId: scope.workspaceId,
        connectionId: target.connectionId, provider: "synthetic", purpose: "access_token" }, bytes);
    } finally { bytes.fill(0); }
  }

  function blocked(label) {
    return waitFor(async () => (await owner.query(`select exists (select 1 from pg_locks l
      where not l.granted and pg_backend_pid() = any(pg_blocking_pids(l.pid))) as waiting`)).rows[0].waiting, label);
  }

  await t.test("F06.2-D credential operations require the lifecycle migration", async () => {
    const { target } = await historical();
    const { rows: [version] } = await owner.query(
      "delete from tenant_meta.migration_history where version=10 returning version, name, checksum, applied_at");
    assert.equal(version?.version, 10);
    try {
      const metadataOnly = await metadata((c) => c.get(target.connectionId));
      assert.equal(metadataOnly.id, target.connectionId);
      const missingLifecycle = { category: "schema_version" };
      await assert.rejects(store.withCredential(scope, target, never), missingLifecycle);
      await assert.rejects(store.write(scope, target, expires(), replacement), missingLifecycle);
      await assert.rejects(rotating.rotate(scope, target), missingLifecycle);
    } finally {
      await owner.query("insert into tenant_meta.migration_history (version, name, checksum, applied_at) values ($1,$2,$3,$4)",
        [version.version, version.name, version.checksum, version.applied_at]);
    }
    await read(target);
  });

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
      "write_provider_credential(uuid,uuid,integer,integer,bigint,jsonb)",
      "rotate_provider_credential(uuid,uuid,integer,integer,bigint,jsonb,jsonb)"]) {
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
      await assert.rejects(client.query(rotationSql, [target.connectionId, binding, 2, 1, expires(), null, null]), { code: "42501" });
    }
    await assert.rejects(scoped(runtime, () => runtime.query(directRead, [target.connectionId, binding])), { code: "42501" });
    assert.equal("withCredential" in enabled, false);
    assert.equal("rotate" in enabled, false);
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
    assert.equal(await stored(target), undefined);
    await assert.rejects(store.withCredential(scope, { ...current, connectionRevision: 3 }, never), deny);
    await metadata((c) => c.transition(target.connectionId, 3, "revoked", "disconnected"));
    await assert.rejects(store.withCredential(scope, { ...current, connectionRevision: 4 }, never), deny);
    await assert.rejects(store.write(scope, { ...current, connectionRevision: 4 }, expires(), replacement), deny);
  });

  await t.test("F06.2-C resumes per credential, authenticates current envelopes and preserves bindings", async () => {
    const { target } = await historical();
    const { target: next } = await historical();
    const before = await stored(target);
    const nextBefore = await stored(next);
    await assert.rejects(activeOnly.rotate(scope, target), deny);
    await assert.rejects(rotating.rotate(other, target), deny);
    const firstPass = createProviderCredentialStore(env, { activeKeyId: active.id, keys: [active, key] });
    try {
      assert.equal(await firstPass.rotate(scope, target), "rotated");
    } finally {
      await firstPass.close();
    }
    const after = await stored(target);
    assert.equal(after.revision, before.revision);
    assert.equal(after.expires_at_ms, before.expires_at_ms);
    assert.equal(after.key_id, active.id);
    assert.equal(after.envelope.nonce === before.envelope.nonce, false);
    await read(target, synthetic, activeOnly);
    assert.equal((await stored(next)).key_id, key.id);
    assert.equal(await activeOnly.rotate(scope, target), "current");
    assert.equal((await stored(target)).envelope.nonce === after.envelope.nonce, true);
    const tag = Buffer.from(nextBefore.envelope.tag, "base64url");
    tag[0] ^= 1;
    const tampered = { ...nextBefore.envelope, tag: tag.toString("base64url") };
    const setEnvelope = (id, envelope) => scoped(owner, () => owner.query(
      "update tenant.provider_credentials set envelope=$2 where connection_id=$1", [id, envelope]));
    await setEnvelope(next.connectionId, tampered);
    await assert.rejects(rotating.rotate(scope, next), deny);
    await setEnvelope(target.connectionId, { ...tampered, keyId: active.id });
    await assert.rejects(rotating.rotate(scope, target), deny);
    await setEnvelope(next.connectionId, nextBefore.envelope);
    assert.equal(await rotating.rotate(scope, next), "rotated");
    await read(next, synthetic, activeOnly);
  });

  await t.test("F06.2-C rotation cannot overwrite a concurrent update or another rotation", async () => {
    const { target, binding } = await historical();
    const row = await stored(target);
    let pending;
    await scoped(owner, async () => {
      await owner.query("select 1 from tenant.provider_credentials where connection_id=$1 for share", [target.connectionId]);
      pending = rotating.rotate(scope, target);
      pending.catch(() => {});
      await blocked("rotation write to wait on the credential row");
      await lease(owner);
      await owner.query("select tenant.write_provider_credential($1,$2,$3,$4,$5,$6)", [target.connectionId, binding,
        target.connectionRevision, target.credentialRevision, row.expires_at_ms, candidate(target, row, 2, replacement)]);
    });
    await assert.rejects(pending, { category: "conflict" });
    await read({ ...target, credentialRevision: 2 }, replacement, activeOnly);

    const { target: concurrent } = await historical();
    const results = await Promise.allSettled([rotating.rotate(scope, concurrent), rotating.rotate(scope, concurrent)]);
    assert.equal(results.filter((result) => result.status === "fulfilled" && result.value === "rotated").length, 1);
    for (const result of results) {
      if (result.status === "rejected") assert.equal(result.reason.category, "conflict");
    }
    assert.equal(await rotating.rotate(scope, concurrent), "current");
    await read(concurrent, synthetic, activeOnly);
  });

  await t.test("F06.2-C fences revocation races and rolls back disconnect with its credential", async () => {
    const { target } = await historical();
    let pending;
    await scoped(owner, async () => {
      await lease(owner);
      await owner.query(`update tenant.provider_connections set status='revoked', authorization_revision=3 where id=$1`,
        [target.connectionId]);
      pending = rotating.rotate(scope, target);
      pending.catch(() => {});
      await blocked("rotation to wait on the revoking connection");
    });
    await assert.rejects(pending, deny);
    assert.equal(await stored(target), undefined);
    await assert.rejects(rotating.write(scope, { ...target, connectionRevision: 3, credentialRevision: 0 }, expires(), synthetic), deny);

    const { target: disconnect } = await historical();
    await assert.rejects(scoped(runtime, async () => {
      await lease(runtime);
      await runtime.query(`update tenant.provider_connections set status='disconnected', authorization_revision=3 where id=$1`,
        [disconnect.connectionId]);
      await delay(2100);
    }), { code: "42501" });
    await read(disconnect);
    await metadata((c) => c.transition(disconnect.connectionId, 2, "active", "disconnected"));
    assert.equal(await stored(disconnect), undefined);
  });

  await t.test("F06.2-C rejects expired authorization after a lock wait and at commit", async () => {
    const { target, binding } = await historical();
    const row = await stored(target);
    let pending;
    await scoped(owner, async () => {
      await owner.query("select 1 from tenant.provider_credentials where connection_id=$1 for share", [target.connectionId]);
      pending = rotating.rotate(scope, target);
      pending.catch(() => {});
      await blocked("rotation write to block before authorization expires");
      await delay(2100);
    });
    await assert.rejects(pending, deny);
    await read(target);
    await assert.rejects(scoped(runtime, async () => {
      await lease(runtime);
      await runtime.query(rotationSql, [target.connectionId, binding, target.connectionRevision, target.credentialRevision,
        row.expires_at_ms, row.envelope, candidate(target, row)]);
      await delay(2100);
    }), { code: "42501" });
    await read(target);
    assert.equal(await rotating.rotate(scope, target), "rotated");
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
