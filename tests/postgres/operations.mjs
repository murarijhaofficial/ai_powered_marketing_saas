import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, connect as connectSocket } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AccessMode, createJobWorkerStore, createPrimaryConnection } from "../../packages/db/dist/index.js";
import { readDatabaseEndpoint, readDatabaseTuning } from "../../packages/config/dist/index.js";
import { signed } from "../webhook-fixture.mjs";
import { launch, reservePort, waitFor } from "./outbox.mjs";

async function boundedMap(values, limit, run) {
  let cursor = 0;
  const results = [];
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      results[index] = await run(values[index], index);
    }
  }));
  return results;
}

export async function verifyOperations(t, { apiEnv, workerEnv, control, ownerA, ownerB, scopes, router, admin, runtime, controlRuntime, reader }) {
  const store = createJobWorkerStore(workerEnv);
  t.after(() => store.close());
  const shards = await store.refreshShards();
  const [refA, refB] = workerEnv.DB_SHARD_ENDPOINT_REFS.split(",");
  const shardB = shards.find(({ reference }) => reference === refB);
  const [scopeA, scopeB] = scopes;
  const producer = router({ DB_POOL_MAX: "3" });
  const input = (extra = {}) => ({ type: "internal.probe", version: 1, payload: { result: "success", delayMs: 0 },
    idempotencyKey: randomUUID(), correlationId: randomUUID(), ...extra });
  const enqueue = (job = input(), scope = scopeB) => producer.transactionForActor(scope, AccessMode.WRITE, ({ jobs }) => jobs.enqueue(job));
  const record = () => producer.transactionForActor(scopeB, AccessMode.WRITE, ({ outbox }) => outbox.record({
    type: "workspace.settings.removed", version: 1, payload: {}, idempotencyKey: randomUUID(), correlationId: randomUUID(),
  }));
  const jobRow = async (id, owner = ownerB) => (await owner.query("select * from tenant_jobs.jobs where id = $1", [id])).rows[0];

  await t.test("shared verified ingress ceilings across independent API processes, source spoofing and storage expiry", async () => {
    const secret = randomBytes(32).toString("hex");
    const apis = [];
    for (let index = 0; index < 2; index++) {
      const port = await reservePort();
      const api = launch(t, [fileURLToPath(new URL("../../apps/api/dist/index.js", import.meta.url))], {
        ...apiEnv, PORT: String(port), WEBHOOK_SYNTHETIC_SECRET: secret,
      });
      const base = `http://127.0.0.1:${port}`;
      await waitFor(async () => (await fetch(base + "/health/ready").catch(() => null))?.ok, "independent API readiness");
      apis.push({ ...api, base });
    }
    // Avoid crossing a real database minute boundary during the concurrency assertion.
    const second = Number((await control.query("select extract(second from clock_timestamp()) as s")).rows[0].s);
    if (second > 52) await delay(Math.ceil((61 - second) * 1000));
    await control.query("truncate webhook_directory.rate_limits");
    const challenge = (index, valid = true) => fetch(apis[index % 2].base + "/v1/webhooks/synthetic?challenge=operations", {
      headers: { ...signed(secret, "GET", "operations"),
        ...(valid ? {} : { "X-Webhook-Signature": "0".repeat(64) }),
        "X-Forwarded-For": `198.51.100.${index + 1}`, "Forwarded": `for=198.51.100.${index + 1}` },
    });
    assert.equal((await challenge(0, false)).status, 401);
    assert.equal((await control.query("select count(*)::int as n from webhook_directory.rate_limits")).rows[0].n, 0);
    const start = performance.now();
    const responses = await boundedMap(Array.from({ length: 80 }, (_, i) => i), 4, (index) => challenge(index));
    assert.ok(responses.every(({ status }) => status === 200 || status === 429),
      JSON.stringify({ statuses: responses.map(({ status }) => status), processes: apis.flatMap(({ diagnostics }) => diagnostics()) }));
    assert.equal(responses.filter(({ status }) => status === 200).length, 60);
    assert.equal(responses.filter(({ status }) => status === 429).length, 20);
    for (const response of responses) {
      if (response.status === 429) assert.ok(Number(response.headers.get("retry-after")) >= 1 && Number(response.headers.get("retry-after")) <= 60);
      await response.arrayBuffer();
    }
    const buckets = (await control.query("select bucket, attempts from webhook_directory.rate_limits order by bucket")).rows;
    assert.equal(buckets.length, 3); // Spoofed forwarding headers did not create additional source keys.
    assert.equal(buckets.find(({ bucket }) => bucket.startsWith("synthetic:")).attempts, 61);
    t.diagnostic(JSON.stringify({ check: "two_api_shared_limit", requests: 80, admitted: 60,
      concurrency: 4, durationMs: Math.round(performance.now() - start) }));
    await control.query("truncate webhook_directory.rate_limits");
    const limits = await control.query(`select r.* from generate_series(1, 650) i
      cross join lateral webhook_directory.take_rate('synthetic', lpad(to_hex(i),64,'0')) r`);
    assert.equal(limits.rows.filter(({ allowed }) => allowed).length, 600);
    assert.equal((await control.query("select count(*)::int as n from webhook_directory.rate_limits")).rows[0].n, 602);
    await control.query("update webhook_directory.rate_limits set window_start = window_start - interval '3 minutes'");
    for (let i = 0; i < 2; i++) await store.maintainControl();
    assert.equal((await control.query("select count(*)::int as n from webhook_directory.rate_limits")).rows[0].n, 0);
    await control.query(`insert into webhook_directory.rate_limits values
      ('global', date_bin(interval '1 minute', clock_timestamp(), timestamptz '2000-01-01'),6000)`);
    assert.equal((await control.query("select * from webhook_directory.take_rate('synthetic',$1)", ["a".repeat(64)])).rows[0].allowed, false);
    await control.query("truncate webhook_directory.rate_limits");
    await control.query("revoke execute on function webhook_directory.take_rate(text,text) from control_runtime");
    try { assert.equal((await challenge(0)).status, 503); }
    finally { await control.query("grant execute on function webhook_directory.take_rate(text,text) to control_runtime"); }
    await Promise.all(apis.map(({ kill }) => kill()));
  });

  await t.test("durable boundaries reauthorize revoked actors, organization suspension and workspace grants", async () => {
    for (const change of ["actor", "organization", "membership", "grant"]) {
      if (change === "grant") {
        await control.query("update control.organization_memberships set role = 'member' where organization_id = $1 and actor_id = $2", [scopeB.organizationId, scopeB.actorId]);
        await control.query("insert into control.workspace_memberships values ($1,$2,$3,'editor',null)", [scopeB.organizationId, scopeB.workspaceId, scopeB.actorId]);
      }
      const { id } = await record();
      const event = (await store.outbox.due(shardB, 25)).find((event) => event.id === id);
      assert.equal(await store.authorize(shardB, event), "allowed");
      if (change === "actor") await control.query("update control.actors set disabled_at=clock_timestamp() where id=$1", [scopeB.actorId]);
      if (change === "organization") await control.query("select job_directory.suspend_organization($1,true,$2)", [scopeB.organizationId, randomUUID()]);
      if (change === "membership") await control.query("update control.organization_memberships set revoked_at=clock_timestamp() where organization_id=$1 and actor_id=$2", [scopeB.organizationId, scopeB.actorId]);
      if (change === "grant") await control.query("update control.workspace_memberships set revoked_at=clock_timestamp() where organization_id=$1 and actor_id=$2", [scopeB.organizationId, scopeB.actorId]);
      try {
        const result = await store.outbox.resolve(shardB, event, "dispatch", 100, 100);
        assert.equal(result.status, "failed");
        assert.equal((await ownerB.query("select failure_code from tenant_outbox.events where id=$1", [id])).rows[0].failure_code, "permission_revoked");
        await assert.rejects(enqueue(), { category: "permission" });
      } finally {
        await control.query("update control.actors set disabled_at=null where id=$1", [scopeB.actorId]);
        await control.query("select job_directory.suspend_organization($1,false,$2)", [scopeB.organizationId, randomUUID()]);
        await control.query("update control.organization_memberships set revoked_at=null, role='admin' where organization_id=$1 and actor_id=$2", [scopeB.organizationId, scopeB.actorId]);
        if (change === "grant") await control.query("delete from control.workspace_memberships where organization_id=$1 and actor_id=$2", [scopeB.organizationId, scopeB.actorId]);
      }
    }
    await assert.rejects(runtime.query("select tenant_jobs.replay(null,null)"), { code: "42501" });
    const id = await enqueue(input({ maxAttempts: 1 }));
    const job = await store.claim(shardB, "operations", 5000, 5000);
    assert.equal(job.id, id);
    const retryId = await enqueue();
    const retryJob = await store.claim(shardB, "operations", 5000, 5000);
    assert.equal(retryJob.id, retryId);
    await control.query("update control.actors set disabled_at=clock_timestamp() where id=$1", [scopeB.actorId]);
    try {
      assert.equal(await store.renew(shardB, job, "operations", 5000), false);
      assert.equal(await store.finish(shardB, job, "operations", { outcome: "success" }, 100, 100), "failed");
      assert.equal(await store.finish(shardB, retryJob, "operations", { outcome: "retry", reason: "route_unavailable" }, 100, 100), "failed");
      assert.equal((await jobRow(retryId)).failure_code, "permission_revoked");
      assert.equal((await jobRow(retryId)).attempts, 1);
    } finally { await control.query("update control.actors set disabled_at=null where id=$1", [scopeB.actorId]); }
  });

  await t.test("commit fence rejects authorization retained through a lock wait; recovery preserves logical identity", async () => {
    const { id } = await record();
    const event = (await store.outbox.due(shardB, 25)).find((event) => event.id === id);
    await runtime.query("begin");
    await ownerB.query("begin");
    try {
      await runtime.query("select set_config('app.authorization_expires_at',(clock_timestamp()+interval '200 milliseconds')::text,true)");
      await ownerB.query("select 1 from tenant.organization_routes where organization_id=$1 for update", [scopeB.organizationId]);
      const blocked = runtime.query("select * from tenant_outbox.resolve($1,$2,$3,'dispatch',100,100)", [id, event.revision, shardB.id]);
      await control.query("update control.actors set disabled_at=clock_timestamp() where id=$1", [scopeB.actorId]);
      await delay(250);
      await ownerB.query("rollback");
      await blocked;
      await assert.rejects(runtime.query("commit"), { code: "42501" });
    } finally {
      await runtime.query("rollback");
      await ownerB.query("rollback");
      await control.query("update control.actors set disabled_at=null where id=$1", [scopeB.actorId]);
    }
    assert.equal((await ownerB.query("select status from tenant_outbox.events where id=$1", [id])).rows[0].status, "pending");
    assert.equal((await ownerB.query("select count(*)::int as n from tenant_jobs.jobs where idempotency_key=$1", [id])).rows[0].n, 0);
    assert.equal((await store.outbox.resolve(shardB, event, "dispatch", 100, 100)).status, "dispatched");
    const job = await store.claim(shardB, "operations", 5000, 5000);
    assert.equal(await store.finish(shardB, job, "operations", { outcome: "success" }, 100, 100), "succeeded");
    assert.equal((await ownerB.query("select tenant_jobs.replay($1,$2) as ok", [job.id, randomUUID()])).rows[0].ok, false);
    const dead = await enqueue(input({ maxAttempts: 1 }));
    const claim = await store.claim(shardB, "operations", 5000, 5000);
    assert.equal(claim.id, dead);
    await store.finish(shardB, claim, "operations", { outcome: "retry", reason: "handler_failed" }, 100, 100);
    const key = (await jobRow(dead)).idempotency_key;
    const ticket = randomUUID();
    assert.equal((await ownerB.query("select tenant_jobs.replay($1,$2) as ok", [dead, ticket])).rows[0].ok, true);
    assert.equal((await ownerB.query("select tenant_jobs.replay($1,$2) as ok", [dead, ticket])).rows[0].ok, false);
    const replay = await store.claim(shardB, "operations", 5000, 5000);
    assert.equal(replay.id, dead);
    assert.equal(replay.idempotencyKey, key);
    assert.equal(await store.finish(shardB, claim, "operations", { outcome: "success" }, 100, 100), null);
    await store.finish(shardB, replay, "operations", { outcome: "success" }, 100, 100);
    assert.equal((await ownerB.query("select count(*)::int as n from tenant_jobs.replay_audit where job_id=$1", [dead])).rows[0].n, 1);
  });

  await t.test("bounded pools reject saturation and recover terminated connections", async () => {
    const env = { NODE_ENV: "test", TARGET: workerEnv[refB] };
    const connection = createPrimaryConnection(readDatabaseEndpoint(env, "TARGET"), readDatabaseTuning({ DB_POOL_MAX: "2", DB_CONNECT_TIMEOUT_MS: "500", DB_STATEMENT_TIMEOUT_MS: "200" }));
    try {
      const started = performance.now();
      const pids = new Set();
      const results = await Promise.allSettled(Array.from({ length: 32 }, () => connection.transaction(true, async (db) => {
        const { createRequire } = await import("node:module");
        const { sql } = createRequire(new URL("../../packages/db/package.json", import.meta.url))("drizzle-orm");
        const { rows: [row] } = await db.execute(sql`select pg_backend_pid() as pid, pg_sleep(0.05)`);
        pids.add(row.pid);
      })));
      assert.ok(results.some(({ status, reason }) => status === "rejected" && reason.category === "unavailable"));
      assert.ok(connection.stats().total <= 2);
      assert.equal(connection.stats().waiting, 0);
      assert.ok(pids.size > 0, "The pool must open a backend before recovery can be tested");
      for (const pid of pids) {
        const { rows: [row] } = await admin.query("select pg_terminate_backend($1, 2000) as terminated", [pid]);
        assert.equal(row.terminated, true);
      }
      await waitFor(async () => connection.stats().total === 0, "terminated pool clients to be removed");
      assert.equal(await connection.check(), true);
      assert.ok(connection.stats().total <= 2);
      t.diagnostic(JSON.stringify({ check: "pool_saturation", requests: 32, maxConnections: 2,
        rejected: results.filter(({ status }) => status === "rejected").length, durationMs: Math.round(performance.now() - started) }));
    } finally { await connection.close(); }
  });

  await t.test("operational grants and bounded retention preserve live work and incident evidence", async () => {
    for (const client of [runtime, reader]) {
      await assert.rejects(client.query("select tenant_jobs.replay($1,$2)", [randomUUID(), randomUUID()]), { code: "42501" });
      await assert.rejects(client.query("select tenant_outbox.replay($1,$2)", [randomUUID(), randomUUID()]), { code: "42501" });
      await assert.rejects(client.query("select * from tenant_jobs.replay_audit"), { code: "42501" });
    }
    await assert.rejects(controlRuntime.query("select job_directory.suspend_organization($1,true,$2)",
      [scopeB.organizationId, randomUUID()]), { code: "42501" });
    await assert.rejects(controlRuntime.query("select * from job_directory.maintain()"), { code: "42501" });
    await assert.rejects(controlRuntime.query("select * from webhook_directory.rate_limits"), { code: "42501" });
    await assert.rejects(controlRuntime.query("select * from webhook_directory.take_rate('unregistered',$1)",
      ["a".repeat(64)]), { code: "23514" });
    await assert.rejects(control.query("select job_directory.suspend_organization($1,true,null)",
      [scopeB.organizationId]), { code: "23514" });

    await control.query("begin");
    try {
      const actor = randomUUID();
      await control.query("insert into control.actors(id) values ($1)", [actor]);
      await control.query(`insert into control.auth_sessions(token_digest,actor_id,expires_at,absolute_expires_at)
        select repeat(replace(gen_random_uuid()::text,'-',''),2),$1,
          clock_timestamp()-interval '1 day',clock_timestamp()+interval '1 day' from generate_series(1,502)`, [actor]);
      const live = randomBytes(32).toString("hex");
      await control.query(`insert into control.auth_sessions(token_digest,actor_id,expires_at,absolute_expires_at)
        values ($1,$2,clock_timestamp()+interval '1 day',clock_timestamp()+interval '2 days')`, [live, actor]);
      await control.query(`insert into control.auth_action_tokens(actor_id,purpose,email,token_digest,issued_at,expires_at)
        values ($1,'verify-email','retention@example.test',$2,clock_timestamp()-interval '10 days',clock_timestamp()-interval '8 days'),
          ($1,'reset-password','retention@example.test',$3,clock_timestamp(),clock_timestamp()+interval '30 minutes')`,
      [actor, randomBytes(32).toString("hex"), randomBytes(32).toString("hex")]);
      assert.equal((await control.query("select * from job_directory.maintain()")).rows[0].sessions, 500);
      assert.ok((await control.query("select count(*)::int as n from control.auth_sessions where actor_id=$1", [actor])).rows[0].n >= 3);
      await control.query("select * from job_directory.maintain()");
      assert.deepEqual((await control.query("select token_digest from control.auth_sessions where actor_id=$1", [actor])).rows, [{ token_digest: live }]);
      assert.deepEqual((await control.query("select purpose from control.auth_action_tokens where actor_id=$1", [actor])).rows, [{ purpose: "reset-password" }]);
    } finally { await control.query("rollback"); }

    await ownerB.query("begin");
    try {
      const insertJobs = (status, count, age) => ownerB.query(`insert into tenant_jobs.jobs
        (organization_id,workspace_id,actor_id,routing_version,job_type,payload_version,payload,idempotency_key,
          correlation_id,priority,run_at,max_attempts,status,completed_at,created_at)
        select $1,$2,$3,1,'internal.probe',1,'{}',gen_random_uuid(),gen_random_uuid(),0,
          clock_timestamp()+interval '1 day',5,$4,
          case when $4='cancelled' then clock_timestamp()-$6::interval end,clock_timestamp()-$6::interval
        from generate_series(1,$5::integer) returning id`,
      [scopeB.organizationId, scopeB.workspaceId, scopeB.actorId, status, count, age]);
      const active = (await insertJobs("queued", 1, "100 days")).rows[0].id;
      const old = (await insertJobs("cancelled", 502, "8 days")).rows.map(({ id }) => id);
      assert.equal((await ownerB.query("select tenant_jobs.prune() as n")).rows[0].n, 500);
      assert.ok((await ownerB.query("select count(*)::int as n from tenant_jobs.jobs where id=any($1)", [old])).rows[0].n >= 2);
      await ownerB.query("select tenant_jobs.prune()");
      assert.equal((await ownerB.query("select count(*)::int as n from tenant_jobs.jobs where id=any($1)", [old])).rows[0].n, 0);
      assert.equal((await jobRow(active)).status, "queued");
      const auditJob = randomUUID();
      await ownerB.query(`insert into tenant_jobs.replay_audit(job_id,organization_id,workspace_id,operator_name,ticket_id,previous_failure,recorded_at)
        values ($1,$2,$3,current_user,$4,'handler_failed',clock_timestamp()-interval '100 days'),
          ($5,$2,$3,current_user,$6,'handler_failed',clock_timestamp()-interval '100 days')`,
      [active, scopeB.organizationId, scopeB.workspaceId, randomUUID(), auditJob, randomUUID()]);
      await ownerB.query("select tenant_jobs.prune()");
      assert.equal((await ownerB.query("select count(*)::int as n from tenant_jobs.replay_audit where job_id=$1", [active])).rows[0].n, 1);
      assert.equal((await ownerB.query("select count(*)::int as n from tenant_jobs.replay_audit where job_id=$1", [auditJob])).rows[0].n, 0);
    } finally { await ownerB.query("rollback"); }
  });

  await t.test("compiled worker progresses on a healthy shard during connection failure and schema mismatch", async () => {
    let available = true;
    let stalled = false;
    const sockets = new Set();
    const target = new URL(workerEnv[refA]);
    const primaryPort = Number(target.port || 5432);
    const proxy = createServer((socket) => {
      if (!available) { socket.destroy(); return; }
      if (stalled) {
        sockets.add(socket);
        socket.on("error", () => socket.destroy());
        socket.on("close", () => sockets.delete(socket));
        return; // Accept TCP but never complete PostgreSQL startup.
      }
      const upstream = connectSocket({ host: "127.0.0.1", port: primaryPort });
      for (const peer of [socket, upstream]) {
        sockets.add(peer);
        peer.on("error", () => { socket.destroy(); upstream.destroy(); });
        peer.on("close", () => { sockets.delete(peer); socket.destroy(); upstream.destroy(); });
      }
      socket.pipe(upstream).pipe(socket);
    }).listen(0, "127.0.0.1");
    await once(proxy, "listening");
    t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => proxy.close(resolve)); });
    target.port = String(proxy.address().port);
    const port = await reservePort();
    const worker = launch(t, [fileURLToPath(new URL("../../apps/worker/dist/index.js", import.meta.url))], {
      ...workerEnv, [refA]: target.href, WORKER_HEALTH_PORT: String(port), WORKER_CONCURRENCY: "2",
      WORKER_POLL_MS: "50", WORKER_SHARD_CONCURRENCY: "2", WORKER_ID: "operations_failure",
      WORKER_BACKOFF_BASE_MS: "100", WORKER_BACKOFF_CAP_MS: "500",
    });
    const ready = () => fetch(`http://127.0.0.1:${port}/health/ready`).catch(() => null);
    try { await waitFor(async () => (await ready())?.status === 200, "worker before outage"); }
    catch (cause) { t.diagnostic(JSON.stringify(worker.diagnostics())); throw cause; }
    available = false;
    for (const socket of sockets) socket.destroy();
    await waitFor(async () => (await ready())?.status === 503, "degraded readiness");
    let maximumRunning = 0;
    let sampling = true;
    const sample = (async () => {
      while (sampling) {
        const { rows: [row] } = await ownerB.query("select count(*)::int as n from tenant_jobs.jobs where worker_id='operations_failure' and status='running'");
        maximumRunning = Math.max(maximumRunning, row.n);
        await delay(10);
      }
    })();
    const start = performance.now();
    try {
      const backlog = await boundedMap(Array.from({ length: 16 }), 2, () => enqueue(input({ payload: { result: "success", delayMs: 50 } })));
      for (const id of backlog) await waitFor(async () => (await jobRow(id)).status === "succeeded", "healthy shard progress");
    } finally { sampling = false; await sample; }
    assert.ok(maximumRunning > 0 && maximumRunning <= 2);
    t.diagnostic(JSON.stringify({ check: "healthy_shard_backlog", jobs: 16, concurrency: 2, maximumRunning,
      durationMs: Math.round(performance.now() - start) }));
    available = true;
    await waitFor(async () => (await ready())?.status === 200, "restored shard");
    const repaired = await enqueue(input(), scopeA);
    await waitFor(async () => (await jobRow(repaired, ownerA)).status === "succeeded", "recovered shard progress");
    stalled = true;
    for (const socket of sockets) socket.destroy();
    await waitFor(async () => (await ready())?.status === 503, "stalled PostgreSQL readiness");
    const duringStall = await enqueue();
    await waitFor(async () => (await jobRow(duringStall)).status === "succeeded", "healthy shard during stalled startup");
    stalled = false;
    for (const socket of sockets) socket.destroy();
    await waitFor(async () => (await ready())?.status === 200, "startup recovery");
    const { rows: [{ version }] } = await ownerA.query("select max(version) as version from tenant_meta.migration_history");
    await ownerA.query("update tenant_meta.migration_history set version=$1 where version=$2", [version + 1, version]);
    try {
      await waitFor(async () => (await ready())?.status === 503, "schema mismatch readiness");
      const healthy = await enqueue();
      await waitFor(async () => (await jobRow(healthy)).status === "succeeded", "healthy shard during schema mismatch");
    } finally { await ownerA.query("update tenant_meta.migration_history set version=$1 where version=$2", [version, version + 1]); }
    await waitFor(async () => (await ready())?.status === 200, "schema recovery");
    await worker.kill();
  });

  await t.test("synthetic query plans use due indexes with a bounded local dataset", async () => {
    await ownerB.query("begin");
    try {
      await ownerB.query(`insert into tenant_jobs.jobs (organization_id,workspace_id,actor_id,routing_version,
        job_type,payload_version,payload,idempotency_key,correlation_id,priority,run_at,max_attempts)
        select $1,$2,$3,1,'internal.probe',1,'{"result":"success","delayMs":0}',gen_random_uuid(),gen_random_uuid(),
          i%10, clock_timestamp() - i*interval '1 second',5 from generate_series(1,3000) i`,
      [scopeB.organizationId, scopeB.workspaceId, scopeB.actorId]);
      await ownerB.query(`insert into tenant_outbox.events (organization_id,workspace_id,actor_id,routing_version,
        event_type,schema_version,aggregate_type,aggregate_id,idempotency_key,correlation_id,payload,available_at)
        select $1,$2,$3,1,'workspace.settings.removed',1,'workspace',$2,gen_random_uuid(),gen_random_uuid(),'{}',
          clock_timestamp() - i*interval '1 second' from generate_series(1,3000) i`,
      [scopeB.organizationId, scopeB.workspaceId, scopeB.actorId]);
      await ownerB.query("analyze tenant_jobs.jobs; analyze tenant_outbox.events");
      for (const [name, query, index] of [
        ["claim", "select id from tenant_jobs.jobs where status in ('queued','retrying') and run_at<=statement_timestamp() order by priority desc,run_at,id limit 1", "jobs_claim_order"],
        ["outbox", "select id from tenant_outbox.events where status='pending' and available_at<=statement_timestamp() order by available_at,created_at,id limit 10", "outbox_due"],
      ]) {
        const result = (await ownerB.query("explain (analyze,buffers,format json) " + query)).rows[0]["QUERY PLAN"][0];
        assert.ok(JSON.stringify(result.Plan).includes(index), name + " should use the matching due index");
        t.diagnostic(JSON.stringify({ check: "local_query_plan", name, syntheticRows: 3000,
          index, planningMs: result["Planning Time"], executionMs: result["Execution Time"] }));
      }
    } finally { await ownerB.query("rollback"); }
  });
}
