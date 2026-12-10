import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createJobWorkerStore } from "../../packages/db/dist/index.js";
import { listen } from "../http.mjs";
import { event, send } from "../webhook-fixture.mjs";
import { launch, reservePort, startWorker, waitFor } from "./outbox.mjs";

const apiEntry = fileURLToPath(new URL("../../apps/api/dist/index.js", import.meta.url));
const path = "/v1/webhooks/synthetic";

export async function verifyWebhooks(t, {
  apiEnv, workerEnv, control, ownerA, ownerB, scopes, controlRuntime, directoryWorker, runtime, reader, shardWorker,
}) {
  const secret = randomBytes(32).toString("hex");
  const [first, second] = scopes;
  const bind = async (resource, { organizationId, workspaceId, actorId }) => (await control.query(
    `insert into webhook_directory.bindings (provider, account_ref, resource_ref, organization_id, workspace_id, actor_id)
      values ('synthetic', 'test-account', $1, $2, $3, $4) returning id`,
    [resource, organizationId, workspaceId, actorId],
  )).rows[0].id;
  const revoke = (id) => control.query("update webhook_directory.bindings set revoked_at = clock_timestamp() where id = $1", [id]);
  const bindingA = await bind("first", first);
  await bind("second", second);
  const queuedRevocation = await bind("revoked-pending", first);
  const runningRevocation = await bind("revoked-running", second);
  await assert.rejects(bind("first", second), { code: "23505" });
  await assert.rejects(control.query("update webhook_directory.bindings set workspace_id = $2 where id = $1",
    [bindingA, second.workspaceId]), { code: "23514" });
  await assert.rejects(control.query("delete from webhook_directory.bindings where id = $1", [bindingA]), { code: "23514" });
  for (const role of [controlRuntime, directoryWorker]) {
    await assert.rejects(role.query("select * from webhook_directory.bindings"), { code: "42501" });
  }
  for (const role of [runtime, reader, shardWorker]) {
    await assert.rejects(role.query("select * from tenant_webhooks.receipts"), { code: "42501" });
  }
  await assert.rejects(runtime.query("select tenant_webhooks.maintain()"), { code: "42501" });
  await assert.rejects(shardWorker.query(`select tenant_webhooks.accept(
    null,null,null,null,null,null,null,null,null,null,null,null,null)`), { code: "42501" });
  for (const role of [runtime, shardWorker]) {
    await assert.rejects(role.query(`select tenant_jobs.enqueue_internal(
      null,null,null,null,null,null,null,null,null,null,null)`), { code: "42501" });
  }
  await assert.rejects(runtime.query(`select tenant_jobs.enqueue(
    null,null,null,'webhook.process',1,null,null,null,null,null,null)`), { code: "42501" });

  const enabled = { ...apiEnv, WEBHOOK_SYNTHETIC_SECRET: secret };
  for (const overrides of [
    { NODE_ENV: "development" },
    { NODE_ENV: "production", DATABASE_URL: "postgresql://fixture@localhost:1/fixture?sslmode=verify-full" },
    { WEBHOOK_SYNTHETIC_SECRET: "invalid" },
  ]) {
    const startup = spawnSync(process.execPath, [apiEntry], {
      env: { SystemRoot: process.env.SystemRoot, ...enabled, ...overrides }, encoding: "utf8", timeout: 5000,
    });
    assert.equal(startup.status, 1);
    assert.equal(JSON.parse(startup.stderr).message, "Invalid environment variables: WEBHOOK_SYNTHETIC_SECRET");
  }
  async function startApi(env) {
    const port = await reservePort();
    const base = `http://127.0.0.1:${port}`;
    const process = launch(t, [apiEntry], { ...env, PORT: String(port) });
    await waitFor(async () => (await fetch(base + "/health/ready").catch(() => null))?.ok, "API readiness");
    return { base, ...process };
  }
  const disabled = await startApi(apiEnv);
  assert.equal((await send(disabled.base, secret, JSON.stringify(event()))).status, 404);
  await disabled.kill();
  const { base } = await startApi(enabled);
  const delivery = (body) => send(base, secret, JSON.stringify(body));
  const receipt = async (owner, body) => (await owner.query(
    `select id, organization_id, workspace_id, status, failure_code, correlation_id, expires_at
      from tenant_webhooks.receipts where resource_ref = $1 and provider_event_id = $2`,
    [body.resource, body.eventId],
  )).rows[0];
  const events = async (owner, id) => (await owner.query("select * from tenant_outbox.events where id = $1", [id])).rows;
  const jobs = async (owner, id) => (await owner.query(
    "select * from tenant_jobs.jobs where job_type = 'webhook.process' and idempotency_key = $1", [id])).rows;

  assert.equal((await delivery(event({ resource: "unmapped" }))).status, 404);
  const concurrent = event();
  const otherShard = event({ resource: "second", eventId: concurrent.eventId });
  const responses = await Promise.all(Array.from({ length: 8 }, () => delivery(concurrent)));
  assert.ok(responses.every(({ status }) => status === 202));
  assert.equal((await delivery({ ...concurrent, result: "retry" })).status, 409);
  assert.equal((await delivery(otherShard)).status, 202);
  const a = await receipt(ownerA, concurrent);
  const b = await receipt(ownerB, otherShard);
  assert.ok(responses.some((response) => response.headers.get("X-Request-Id") === a.correlation_id));
  assert.equal(await receipt(ownerA, otherShard), undefined);
  assert.equal(await receipt(ownerB, concurrent), undefined);
  assert.equal(a.workspace_id, first.workspaceId);
  assert.equal(b.workspace_id, second.workspaceId);
  assert.equal(a.status, "pending");
  assert.equal((await events(ownerA, a.id)).length, 1);
  assert.equal((await events(ownerB, b.id)).length, 1);

  // Force a failure at transaction commit, after both inserts have run.
  await ownerA.query(`create function tenant_webhooks.fixture_fail_commit() returns trigger language plpgsql as
    $$ begin raise exception 'fixture commit rejection' using errcode = '23514'; end $$;
    create constraint trigger fixture_fail_commit after insert on tenant_outbox.events
    deferrable initially deferred for each row execute function tenant_webhooks.fixture_fail_commit()`);
  const rollback = event();
  try {
    assert.equal((await delivery(rollback)).status, 503);
    assert.equal(await receipt(ownerA, rollback), undefined);
    assert.equal((await ownerA.query("select count(*)::int as n from tenant_outbox.events where event_type = 'webhook.received'")).rows[0].n, 1);
  } finally {
    await ownerA.query("drop trigger fixture_fail_commit on tenant_outbox.events; drop function tenant_webhooks.fixture_fail_commit()");
  }
  assert.equal((await delivery(rollback)).status, 202);

  // Drop the caller's response after the compiled API has acknowledged the commit.
  let upstreamStatus;
  const relay = await listen(t, createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const upstream = await fetch(base + path, { method: "POST", headers: {
      "Content-Type": request.headers["content-type"],
      "X-Webhook-Timestamp": request.headers["x-webhook-timestamp"],
      "X-Webhook-Signature": request.headers["x-webhook-signature"],
    }, body: Buffer.concat(chunks) });
    upstreamStatus = upstream.status;
    response.destroy();
  }));
  const lost = event();
  await assert.rejects(send(relay, secret, JSON.stringify(lost)));
  assert.equal(upstreamStatus, 202);
  const committed = await receipt(ownerA, lost);
  assert.equal((await delivery(lost)).status, 202);
  assert.equal((await receipt(ownerA, lost)).id, committed.id);
  assert.equal((await events(ownerA, committed.id)).length, 1);

  const dispatchRetry = event({ resource: "second" });
  assert.equal((await delivery(dispatchRetry)).status, 202);
  const retryId = (await receipt(ownerB, dispatchRetry)).id;
  const store = createJobWorkerStore(workerEnv);
  t.after(() => store.close());
  const [, secondRef] = workerEnv.DB_SHARD_ENDPOINT_REFS.split(",");
  const shard = (await store.refreshShards()).find(({ reference }) => reference === secondRef);
  assert.ok(shard);
  for (let attempt = 1; attempt <= 8; attempt++) {
    const due = (await store.outbox.due(shard, 10)).find(({ id }) => id === retryId);
    assert.ok(due);
    const resolution = await store.outbox.resolve(shard, due, "retry", 100, 100);
    assert.equal(resolution.attempt, attempt);
    assert.equal((await receipt(ownerB, dispatchRetry)).status, attempt < 8 ? "retrying" : "dead_lettered");
    if (attempt < 8) await ownerB.query("update tenant_outbox.events set available_at = clock_timestamp() where id = $1", [retryId]);
  }
  assert.equal((await jobs(ownerB, retryId)).length, 0);
  const ticket = randomUUID();
  assert.equal((await ownerB.query("select tenant_outbox.replay($1,$2) as replayed", [retryId, ticket])).rows[0].replayed, true);
  assert.equal((await receipt(ownerB, dispatchRetry)).status, "pending");

  const revoked = event({ resource: "revoked-pending" });
  assert.equal((await delivery(revoked)).status, 202);
  await revoke(queuedRevocation);
  await assert.rejects(bind("revoked-pending", second), { code: "23505" });
  assert.equal((await delivery(revoked)).status, 404);
  const firstWorker = await startWorker(t, workerEnv, "webhook_crash");
  // Finish the earlier cases before terminating the worker on the designated crash job.
  for (const [owner, body] of [
    [ownerA, concurrent], [ownerA, rollback], [ownerA, lost], [ownerB, otherShard], [ownerB, dispatchRetry],
  ]) {
    await waitFor(async () => (await receipt(owner, body)).status === "succeeded", "earlier webhook completion");
  }
  const crashed = event({ delayMs: 2000 });
  assert.equal((await delivery(crashed)).status, 202);
  await waitFor(async () => (await receipt(ownerA, crashed)).status === "running", "webhook claim before termination");
  await firstWorker.kill();
  const replacement = await startWorker(t, workerEnv, "webhook_replacement");
  const parallel = await startWorker(t, workerEnv, "webhook_parallel");

  const inFlight = event({ resource: "revoked-running", delayMs: 2500 });
  const retry = event({ resource: "second", result: "retry" });
  const permanent = event({ resource: "second", result: "permanent" });
  for (const item of [inFlight, retry, permanent]) assert.equal((await delivery(item)).status, 202);
  await waitFor(async () => (await receipt(ownerB, inFlight)).status === "running", "webhook claim before revocation");
  await revoke(runningRevocation);

  for (const [owner, body, status, reason, attempts] of [
    [ownerA, concurrent, "succeeded", null, 1],
    [ownerB, otherShard, "succeeded", null, 1],
    [ownerA, lost, "succeeded", null, 1],
    [ownerB, dispatchRetry, "succeeded", null, 1],
    [ownerA, crashed, "succeeded", null, 2],
    [ownerA, revoked, "failed", "permission_revoked", null],
    [ownerB, inFlight, "failed", "permission_revoked", 1],
    [ownerB, permanent, "failed", "handler_failed", 1],
    [ownerB, retry, "dead_lettered", "handler_failed", 5],
  ]) {
    await waitFor(async () => (await receipt(owner, body)).status === status, `webhook outcome ${status}`);
    const row = await receipt(owner, body);
    assert.equal(row.failure_code, reason);
    assert.ok(row.expires_at instanceof Date);
    const downstream = await jobs(owner, row.id);
    assert.equal(downstream.length, attempts ? 1 : 0);
    if (attempts) assert.equal(downstream[0].attempts, attempts, `attempt count for ${body.resource} with outcome ${status}`);
  }
  assert.equal((await delivery(retry)).status, 202);
  assert.equal((await jobs(ownerB, (await receipt(ownerB, retry)).id)).length, 1);
  await Promise.all([replacement.kill(), parallel.kill()]);
  await ownerB.query("update tenant_webhooks.receipts set expires_at = clock_timestamp() - interval '1 second' where id = $1", [b.id]);
  assert.equal((await ownerB.query("select * from tenant_webhooks.maintain()")).rows[0].pruned, 0);
  await ownerB.query("update tenant_jobs.jobs set completed_at = clock_timestamp() - interval '31 days' where idempotency_key = $1", [b.id]);
  await ownerB.query("update tenant_outbox.events set completed_at = clock_timestamp() - interval '31 days' where id = $1", [b.id]);
  await ownerB.query("select tenant_jobs.prune()");
  await ownerB.query("select tenant_outbox.prune()");
  const maintenance = await ownerB.query("select * from tenant_webhooks.maintain()");
  assert.equal(maintenance.rows[0].pruned, 1);
  assert.equal(await receipt(ownerB, otherShard), undefined);
}
