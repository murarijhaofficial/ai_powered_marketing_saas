import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { readWorkerQueueEnv } from "@marketing/config";
import { parseJob, webhookJobType } from "@marketing/contracts";
import { databaseError } from "@marketing/db";
import type { ClaimedJob, JobResult, JobShard, JobWorkerStore } from "@marketing/db";
import { dispatchOutbox } from "./dispatcher.ts";
import { executeJob } from "./handlers.ts";

type Options = ReturnType<typeof readWorkerQueueEnv>;
type Logger = (event: string, data: Record<string, unknown>) => void;
const maintenanceInterval = 60_000;
const timeoutReason = Symbol("job timeout");
const leaseReason = Symbol("lease renewal failed");
const permissionReason = Symbol("job permission revoked");
const shutdownReason = Symbol("worker shutdown");

const routeUnavailable = { outcome: "retry", reason: "route_unavailable" } satisfies JobResult;
const permissionRevoked = { outcome: "permanent", reason: "permission_revoked" } satisfies JobResult;

export function createWorkerRunner(store: JobWorkerStore, options: Options, log: Logger) {
  const worker = options.WORKER_ID ?? randomUUID();
  const poll = new AbortController();
  const active = new Map<AbortController, Promise<void>>();
  const lastMaintenance = new Map<string, number>();
  const base = options.WORKER_BACKOFF_BASE_MS;
  const cap = options.WORKER_BACKOFF_CAP_MS;
  const lease = options.WORKER_LEASE_MS;
  let readyAt = -Infinity;
  let lastShard: string | undefined;
  let nextOutboxShard = 0;
  let stopping: Promise<void> | undefined;

  function reportFailure(event: string, cause: unknown) {
    log(event, { category: databaseError(cause).category });
  }

  async function heartbeat(shard: JobShard, job: ClaimedJob, abort: AbortController, done: AbortSignal) {
    while (!done.aborted) {
      await delay(options.WORKER_HEARTBEAT_MS, undefined, { signal: done }).catch(() => {});
      if (done.aborted || abort.signal.aborted) return;
      try {
        const access = await store.authorize(shard, job);
        if (done.aborted || abort.signal.aborted) return;
        if (access === "denied") {
          abort.abort(permissionReason);
          return;
        }
        if (access === "allowed" && await store.renew(shard, job, worker, lease)) continue;
      } catch (cause) {
        reportFailure("job_heartbeat_error", cause);
      }
      abort.abort(leaseReason);
      return;
    }
  }

  async function handle(shard: JobShard, job: ClaimedJob, abort: AbortController): Promise<JobResult> {
    const registered = parseJob(job.type, job.version, job.payload);
    if (!registered) return { outcome: "permanent", reason: "invalid_job" };
    if (!job.routeEnabled) return routeUnavailable;
    const access = await store.authorize(shard, job);
    if (access === "unavailable") return routeUnavailable;
    if (access === "denied") return permissionRevoked;
    abort.signal.throwIfAborted();
    if (!await store.renew(shard, job, worker, lease)) return routeUnavailable;
    abort.signal.throwIfAborted();
    const { organizationId, workspaceId, actorId } = job;
    return executeJob(registered, {
      jobId: job.id, idempotencyKey: job.idempotencyKey, correlationId: job.correlationId,
      scope: { organizationId, workspaceId, actorId }, attempt: job.attempt, signal: abort.signal,
    });
  }

  async function run(shard: JobShard, job: ClaimedJob, abort: AbortController) {
    const start = performance.now();
    const done = new AbortController();
    const timer = setTimeout(() => abort.abort(timeoutReason), options.WORKER_JOB_TIMEOUT_MS);
    const renewal = heartbeat(shard, job, abort, done.signal);
    let result: JobResult;
    try {
      result = await handle(shard, job, abort);
    } catch {
      result = { outcome: "retry", reason: "handler_error" };
    } finally {
      clearTimeout(timer);
      done.abort();
      await renewal;
    }

    if (abort.signal.reason === shutdownReason) return;
    if (abort.signal.reason === timeoutReason) result = { outcome: "retry", reason: "timeout" };
    if (abort.signal.reason === leaseReason) result = routeUnavailable;
    if (abort.signal.reason === permissionReason) result = permissionRevoked;
    try {
      if (result.outcome === "success") {
        const access = await store.authorize(shard, job);
        if (access === "unavailable") result = routeUnavailable;
        if (access === "denied") result = permissionRevoked;
      }
      if (abort.signal.reason === shutdownReason) return;
      const status = await store.finish(shard, job, worker, result, base, cap);
      log(job.type === webhookJobType ? "webhook_job_settled" : "job_settled", {
        jobId: job.id, correlationId: job.correlationId, attempt: job.attempt,
        status: status ?? "lease_lost", durationMs: Math.round(performance.now() - start),
        ...(job.type === webhookJobType ? { receiptId: job.idempotencyKey } : {}),
        ...(job.type === webhookJobType && "reason" in result ? { reason: result.reason } : {}),
      });
    } catch (cause) {
      reportFailure("job_settlement_error", cause);
    }
  }

  function launch(shard: JobShard, job: ClaimedJob) {
    const abort = new AbortController();
    const task = run(shard, job, abort).finally(() => { active.delete(abort); });
    active.set(abort, task);
  }

  async function maintain(shard: JobShard) {
    if (performance.now() - (lastMaintenance.get(shard.id) ?? -Infinity) < maintenanceInterval) return;
    if (!await store.check(shard)) throw new Error("Queue routines unavailable");
    const counts = await store.metrics(shard);
    const pruned = await store.prune(shard);
    const outbox = await store.outbox.metrics(shard);
    const outboxPruned = await store.outbox.prune(shard);
    const webhooks = await store.maintainWebhooks(shard);
    lastMaintenance.set(shard.id, performance.now());
    log("queue_snapshot", { shardId: shard.id, ...counts, pruned });
    log("outbox_snapshot", { shardId: shard.id, ...outbox, pruned: outboxPruned });
    log("webhook_snapshot", { shardId: shard.id, ...webhooks });
  }

  async function tick() {
    const shards = await store.refreshShards();
    for (const id of lastMaintenance.keys()) {
      if (!shards.some((shard) => shard.id === id)) lastMaintenance.delete(id);
    }
    let healthy = shards.length > 0;
    // Check all assigned shards independently of claim capacity.
    for (const shard of shards) {
      if (poll.signal.aborted) return;
      try {
        await maintain(shard);
      } catch (cause) {
        healthy = false;
        reportFailure("queue_maintenance_error", cause);
      }
    }
    const visited = new Set<string>();
    const start = shards.findIndex(({ id }) => id === lastShard) + 1;
    let empty = 0;
    let claimed = 0;
    for (let index = start; empty < shards.length &&
      Math.max(claimed, active.size) < options.WORKER_CONCURRENCY; index++) {
      if (poll.signal.aborted) return;
      const shard = shards[index % shards.length]!;
      lastShard = shard.id;
      try {
        if (!visited.has(shard.id)) {
          visited.add(shard.id);
          const recovered = await store.recover(shard, base, cap);
          if (recovered.length) log("expired_leases_recovered", { outcomes: recovered });
        }
        if (poll.signal.aborted) return;
        const job = await store.claim(shard, worker, lease, options.WORKER_JOB_TIMEOUT_MS);
        if (poll.signal.aborted) return; // An in-flight claim will expire without being executed.
        if (job) {
          launch(shard, job);
          claimed++;
          empty = 0;
          continue;
        }
      } catch (cause) {
        healthy = false;
        reportFailure("queue_poll_error", cause);
      }
      empty++;
    }
    const outboxStart = nextOutboxShard;
    nextOutboxShard = shards.length ? (outboxStart + 1) % shards.length : 0;
    for (let offset = 0; offset < shards.length; offset++) {
      if (poll.signal.aborted) return;
      const shard = shards[(outboxStart + offset) % shards.length]!;
      try {
        await dispatchOutbox(store, shard, poll.signal, base, cap, log);
      } catch (cause) {
        healthy = false;
        reportFailure("outbox_poll_error", cause);
      }
    }
    readyAt = healthy ? performance.now() : -Infinity;
  }

  const loop = (async () => {
    while (!poll.signal.aborted) {
      try {
        await tick();
      } catch (cause) {
        readyAt = -Infinity;
        reportFailure("queue_directory_error", cause);
      }
      await delay(options.WORKER_POLL_MS, undefined, { signal: poll.signal }).catch(() => {});
    }
  })();

  return {
    ready: () => !poll.signal.aborted && performance.now() - readyAt < Math.max(10_000, options.WORKER_POLL_MS * 3),
    stop() {
      poll.abort();
      stopping ??= (async () => {
        const drained = loop.then(async () => { await Promise.all(active.values()); });
        const timeout = new AbortController();
        await Promise.race([
          drained,
          delay(options.WORKER_SHUTDOWN_MS, undefined, { signal: timeout.signal, ref: false }).then(() => {
            for (const abort of active.keys()) abort.abort(shutdownReason);
          }).catch(() => {}),
        ]);
        timeout.abort();
        await store.close();
        await drained;
      })();
      return stopping;
    },
  };
}
