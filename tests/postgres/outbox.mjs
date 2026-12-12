import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AccessMode, createJobWorkerStore } from "../../packages/db/dist/index.js";
import { workspaceSettingsRemoved } from "../../packages/contracts/dist/index.js";

export async function waitFor(check, label = "the outbox process") {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

const systemRoot = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};

export function launch(t, args, env, ipc = false) {
  const child = spawn(process.execPath, args, {
    env: { ...systemRoot, ...env }, stdio: ["ignore", "pipe", "pipe", ...(ipc ? ["ipc"] : [])],
  });
  const diagnostics = [];
  for (const stream of [child.stdout, child.stderr]) {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      pending = (pending + chunk).slice(-16_384);
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        try {
          const record = JSON.parse(line);
          // Keep bounded, structured operational fields; never echo raw process errors.
          diagnostics.push(Object.fromEntries(["service", "event", "category", "status", "retryMs"]
            .filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]])));
          if (diagnostics.length > 40) diagnostics.shift();
        } catch { /* Non-JSON output may contain sensitive driver details. */ }
      }
    });
  }
  const closed = once(child, "close");
  const kill = async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; };
  t.after(kill);
  return { child, kill, diagnostics: () => diagnostics };
}

async function killAtBoundary(t, url, shard, event, boundary) {
  const db = new URL("../../packages/db/package.json", import.meta.url).href;
  const script = `
    import { createRequire } from "node:module";
    const { Client } = createRequire(${JSON.stringify(db)})("pg");
    const client = new Client({ connectionString: process.env.FIXTURE_URL });
    await client.connect();
    await client.query("begin");
    await client.query("select set_config('app.authorization_expires_at', (transaction_timestamp() + interval '2 seconds')::text, true)");
    const event = (await client.query("select * from tenant_outbox.due(25) where id = $1", [process.env.FIXTURE_EVENT])).rows[0];
    if (!event) process.exit(2);
    if (process.env.FIXTURE_BOUNDARY !== "before_enqueue") {
      const { rows } = await client.query("select * from tenant_outbox.resolve($1,$2,$3,'dispatch',100,100)",
        [event.id, event.revision, process.env.FIXTURE_SHARD]);
      if (rows[0]?.status !== "dispatched") process.exit(3);
    }
    if (process.env.FIXTURE_BOUNDARY === "after_commit") await client.query("commit");
    process.send("at_boundary");
    setInterval(() => {}, 1000);
  `;
  const { child, kill } = launch(t, ["--input-type=module", "--eval", script], {
    FIXTURE_URL: url, FIXTURE_EVENT: event, FIXTURE_SHARD: shard.id, FIXTURE_BOUNDARY: boundary,
  }, true);
  const [message] = await once(child, "message", { signal: AbortSignal.timeout(8_000) });
  assert.equal(message, "at_boundary");
  await kill();
}

export async function reservePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function startWorker(t, env, id) {
  const port = await reservePort();
  const worker = launch(t, [fileURLToPath(new URL("../../apps/worker/dist/index.js", import.meta.url))], {
    ...env, WORKER_ID: id, WORKER_HEALTH_PORT: String(port), WORKER_POLL_MS: "50",
    WORKER_BACKOFF_BASE_MS: "100", WORKER_BACKOFF_CAP_MS: "100",
  });
  try { await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/health/ready`).catch(() => null))?.ok); }
  catch (cause) { t.diagnostic(JSON.stringify(worker.diagnostics())); throw cause; }
  return worker;
}

export async function verifyOutbox(t, { workerEnv, ownerA, ownerB, scopeA, scopeB, scopeRevoked, shardIds, shardRefs, router, workerB,
  producerB, readerB, setActorDisabled }) {
  const first = createJobWorkerStore(workerEnv);
  const second = createJobWorkerStore(workerEnv);
  t.after(() => Promise.all([first.close(), second.close()]));
  const [shards] = await Promise.all([first.refreshShards(), second.refreshShards()]);
  const [shardA, shardB] = shardIds.map((id) => shards.find((shard) => shard.id === id));
  assert.ok(shardA && shardB);
  await assert.rejects(first.outbox.due({ ...shardB, reference: shardRefs[0] }, 10), { category: "configuration" });
  const wrong = createJobWorkerStore({ ...workerEnv, [shardRefs[1]]: workerEnv[shardRefs[0]] });
  t.after(() => wrong.close());
  await wrong.refreshShards();
  await assert.rejects(wrong.outbox.due(shardB, 10), { category: "stale_route" });

  for (const [client, statement] of [
    [workerB, "select * from tenant_outbox.events"],
    [workerB, "select * from tenant_outbox.replay_audit"],
    [workerB, "select * from tenant.workspace_settings"],
    [workerB, "select tenant_outbox.replay(null,null)"],
    [workerB, "select tenant_outbox.record(null,null,null,null,null,null,null,null,null,null)"],
    [producerB, "select * from tenant_outbox.events"],
    [producerB, "select * from tenant_outbox.due(10)"],
    [producerB, "select * from tenant_outbox.resolve(null,0,null,'dispatch',100,100)"],
    [readerB, "select * from tenant_outbox.due(10)"],
  ]) await assert.rejects(client.query(statement), { code: "42501" });

  const producer = router();
  const otherProducer = router();
  const metadata = () => ({ idempotencyKey: randomUUID(), correlationId: randomUUID(), causationId: randomUUID() });
  const input = (extra = {}) => ({ ...metadata(), type: workspaceSettingsRemoved, version: 1, payload: {}, ...extra });
  const write = (run, scope = scopeB) => producer.transactionForActor(scope, AccessMode.WRITE, run);
  const record = (event = input(), scope = scopeB) => write(({ outbox }) => outbox.record(event), scope);
  const get = (scope = scopeB) => producer.transactionForActor(scope, AccessMode.CONSISTENT_READ, ({ settings }) => settings.get());
  const row = async (id, owner = ownerB) => (await owner.query("select * from tenant_outbox.events where id = $1", [id])).rows[0];
  const jobs = async (id, owner = ownerB) => (await owner.query("select * from tenant_jobs.jobs where idempotency_key = $1", [id])).rows;
  const due = async (id, shard = shardB) => (await first.outbox.due(shard, 25)).find((event) => event.id === id);
  const resolve = (event, decision = "dispatch", store = first, shard = shardB) =>
    store.outbox.resolve(shard, event, decision, 100, 100);

  const original = await get();
  assert.ok(original);
  const rolledBack = metadata();
  let rolledBackId;
  await assert.rejects(write(async ({ settings }) => {
    rolledBackId = (await settings.removeWithEvent(rolledBack)).id;
    assert.equal(await settings.get(), null);
    throw new Error("rollback fixture");
  }), { category: "unexpected" });
  assert.deepEqual(await get(), original);
  assert.equal(await row(rolledBackId), undefined);

  await assert.rejects(producer.transactionForActor(scopeB, AccessMode.CONSISTENT_READ,
    ({ outbox }) => outbox.record(input())), { category: "read_only" });
  await assert.rejects(record(input(), { ...scopeB, workspaceId: scopeA.workspaceId }), { category: "permission" });
  for (const invalid of [{ type: "unknown.example" }, { version: 2 }, { payload: { marker: "x".repeat(5000) } }]) {
    await assert.rejects(record(input(invalid)), { category: "constraint" });
  }
  const operation = metadata();
  const removes = await Promise.all([
    write(({ settings }) => settings.removeWithEvent(operation)),
    otherProducer.transactionForActor(scopeB, AccessMode.WRITE, ({ settings }) => settings.removeWithEvent(operation)),
  ]);
  const id = removes[0].id;
  assert.equal(removes[1].id, id);
  assert.equal(removes.filter((receipt) => receipt.inserted).length, 1);
  assert.equal(await get(), null);
  await write(({ settings }) => settings.replace(original));
  assert.deepEqual(await write(({ settings }) => settings.removeWithEvent({ ...operation, correlationId: randomUUID() })), { id, inserted: false });
  assert.deepEqual(await get(), original);
  assert.equal((await row(id)).correlation_id, operation.correlationId);
  assert.equal((await row(id)).causation_id, operation.causationId);
  await assert.rejects(write(({ settings }) => settings.removeWithEvent({ ...operation, causationId: randomUUID() })),
    { category: "idempotency_conflict" });

  const localCopy = await record({ ...operation, type: workspaceSettingsRemoved, version: 1, payload: {} }, scopeA);
  assert.notEqual(localCopy.id, id);
  assert.equal(await row(localCopy.id), undefined);
  assert.equal(await row(id, ownerA), undefined);
  assert.equal(await first.authorize(shardA, await due(localCopy.id, shardA)), "allowed");
  const snapshot = await due(id);
  assert.equal(await first.authorize(shardB, snapshot), "allowed");
  const competing = await Promise.all([resolve(snapshot), resolve(snapshot, "dispatch", second)]);
  assert.deepEqual(competing.filter(Boolean).map(({ status }) => status), ["dispatched"]);
  assert.equal((await jobs(id)).length, 1);
  assert.equal((await row(id)).job_id, (await jobs(id))[0].id);
  assert.equal(await resolve(snapshot), undefined);
  assert.equal(await resolve(await due(localCopy.id, shardA), "dispatch", first, shardA).then(({ status }) => status), "dispatched");

  const keyed = await record();
  const existing = await write(({ jobs }) => jobs.enqueue({
    type: "internal.probe", version: 1, payload: { result: "success", delayMs: 0 }, idempotencyKey: keyed.id,
    correlationId: randomUUID(), maxAttempts: 5,
  }));
  assert.equal((await resolve(await due(keyed.id))).status, "dispatched");
  assert.deepEqual((await jobs(keyed.id)).map(({ id }) => id), [existing]);

  const collision = await record();
  await write(({ jobs }) => jobs.enqueue({
    type: "internal.probe", version: 1, payload: { result: "success", delayMs: 1 }, idempotencyKey: collision.id,
    correlationId: randomUUID(), maxAttempts: 5,
  }));
  assert.equal((await resolve(await due(collision.id))).status, "failed");
  assert.equal((await row(collision.id)).failure_code, "job_key_conflict");

  const delayed = await record(input({ availableAt: new Date(Date.now() + 3_600_000) }));
  const immediate = await record();
  assert.equal(await due(delayed.id), undefined);
  assert.equal((await resolve(await due(immediate.id))).status, "dispatched");
  assert.equal((await row(delayed.id)).status, "pending");

  const malformed = await record();
  await assert.rejects(ownerB.query("update tenant_outbox.events set payload = $2 where id = $1",
    [malformed.id, { marker: "x".repeat(5000) }]), { code: "23514" });
  await ownerB.query("update tenant_outbox.events set schema_version = 2 where id = $1", [malformed.id]);
  assert.equal((await resolve(await due(malformed.id))).status, "failed");
  assert.equal((await row(malformed.id)).failure_code, "invalid_event");

  const retried = await record();
  const beforeReplay = await due(retried.id);
  await ownerB.query("update tenant.organization_routes set enabled = false where organization_id = $1", [scopeB.organizationId]);
  try {
    assert.equal((await resolve(beforeReplay)).status, "pending");
    assert.equal((await row(retried.id)).failure_code, "route_unavailable");
  } finally {
    await ownerB.query("update tenant.organization_routes set enabled = true where organization_id = $1", [scopeB.organizationId]);
  }
  const failedAttempt = await row(retried.id);
  // Retry scheduling uses the database clock; compare on that same clock so
  // host/Node clock precision or skew cannot invalidate the 100 ms ceiling.
  assert.equal((await ownerB.query(`select available_at <= clock_timestamp() + interval '100 milliseconds' as bounded
    from tenant_outbox.events where id=$1`, [retried.id])).rows[0].bounded, true);
  assert.ok(failedAttempt.available_at > failedAttempt.created_at);
  assert.equal(await resolve(beforeReplay), undefined);
  for (let attempt = 2; attempt <= 8; attempt++) {
    await ownerB.query("update tenant_outbox.events set available_at = clock_timestamp() where id = $1", [retried.id]);
    assert.equal((await resolve(await due(retried.id), "retry")).status, attempt === 8 ? "dead_lettered" : "pending");
  }
  const ticket = randomUUID();
  const replay = (id, key) => ownerB.query("select tenant_outbox.replay($1,$2) as replayed", [id, key]).then(({ rows }) => rows[0].replayed);
  assert.equal(await replay(id, ticket), false);
  assert.equal(await replay(retried.id, ticket), true);
  assert.equal(await replay(retried.id, ticket), false);
  assert.equal(await resolve(beforeReplay), undefined);
  assert.equal((await resolve(await due(retried.id))).status, "dispatched");
  const audit = (await ownerB.query("select ticket_id, operator_name, previous_failure from tenant_outbox.replay_audit")).rows;
  assert.deepEqual(audit, [{ ticket_id: ticket, operator_name: "shard_migrator", previous_failure: "dispatch_error" }]);
  assert.ok(Number((await first.outbox.metrics(shardB)).duplicates) >= 2);

  const recovered = await record();
  const workerUrl = workerEnv[shardRefs[1]];
  await killAtBoundary(t, workerUrl, shardB, recovered.id, "before_enqueue");
  assert.equal((await row(recovered.id)).status, "pending");
  assert.deepEqual(await jobs(recovered.id), []);
  await killAtBoundary(t, workerUrl, shardB, recovered.id, "after_enqueue");
  assert.equal((await row(recovered.id)).status, "pending");
  assert.deepEqual(await jobs(recovered.id), []);
  const ambiguous = await record();
  await killAtBoundary(t, workerUrl, shardB, ambiguous.id, "after_commit");
  assert.equal((await row(ambiguous.id)).status, "dispatched");
  assert.equal((await jobs(ambiguous.id)).length, 1);
  assert.equal(await due(ambiguous.id), undefined);

  const revoked = await record(input(), scopeRevoked);
  const processOnA = await record(input(), scopeA);
  await setActorDisabled(scopeRevoked.actorId, true);
  try {
    const workers = await Promise.all([startWorker(t, workerEnv, "outbox_first"), startWorker(t, workerEnv, "outbox_second")]);
    await waitFor(async () => (await row(revoked.id)).status === "failed");
    assert.equal((await row(revoked.id)).failure_code, "permission_revoked");
    assert.deepEqual(await jobs(revoked.id), []);
    await waitFor(async () => (await jobs(processOnA.id, ownerA))[0]?.status === "succeeded");
    await waitFor(async () => (await jobs(recovered.id))[0]?.status === "succeeded");
    assert.equal((await jobs(recovered.id)).length, 1);
    await setActorDisabled(scopeRevoked.actorId, false);
    // The revoked actor's event is terminal. Reissue through a new authorized transaction.
    const processed = await record(input(), scopeRevoked);
    await waitFor(async () => (await jobs(processed.id))[0]?.status === "succeeded");
    assert.equal((await jobs(processed.id)).length, 1);
    assert.equal((await jobs(ambiguous.id)).length, 1);
    await Promise.all(workers.map(({ kill }) => kill()));
  } finally {
    await setActorDisabled(scopeRevoked.actorId, false);
  }

  // Queue pruning can happen first. The retained event remains an idempotency receipt.
  await ownerB.query("delete from tenant_jobs.jobs where idempotency_key = $1", [id]);
  assert.equal(await replay(id, randomUUID()), false);
  assert.deepEqual(await write(({ settings }) => settings.removeWithEvent(operation)), { id, inserted: false });
  assert.deepEqual(await jobs(id), []);
  const prune = () => first.outbox.prune(shardB);
  await ownerB.query("update tenant_outbox.events set completed_at = clock_timestamp() - interval '29 days' where id = $1", [id]);
  assert.deepEqual(await prune(), { events: 0, audit: 0 });
  await ownerB.query("update tenant_outbox.events set completed_at = clock_timestamp() - interval '31 days' where id = $1", [id]);
  await ownerB.query("update tenant_outbox.replay_audit set recorded_at = clock_timestamp() - interval '91 days'");
  assert.deepEqual(await prune(), { events: 1, audit: 1 });
  assert.equal(await row(id), undefined);
  assert.equal((await row(delayed.id)).status, "pending");
}
