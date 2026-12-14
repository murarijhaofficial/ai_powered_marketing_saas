import { readDatabaseEndpoint, readDatabaseTuning, readShardEndpoints } from "@marketing/config";
import type { DatabaseEndpoint } from "@marketing/config";
import { parseWebhookWork, webhookJobType, webhookReceived } from "@marketing/contracts";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { createPrimaryConnection } from "./connection.ts";
import type { DatabaseSession } from "./connection.ts";
import { jobDatabaseRoles, verifyNeonEndpoint } from "./database-roles.ts";
import { databaseError, failure } from "./errors.ts";
import { createPoolCache } from "./pool-cache.ts";
import { requireRestrictedRole, schemaVersion } from "./schema-version.ts";
import type { MigrationStream } from "./schema-version.ts";
import { bindingConnection, connectionDecisionDeadline, connectionPolicy, fenceConnection } from "./connection-authorization.ts";
import type { BindingConnection } from "./connection-authorization.ts";

export type JobShard = { id: string; reference: string };
type JobScope = {
  organizationId: string;
  workspaceId: string;
  actorId: string;
  routingVersion: number;
};
export type ClaimedJob = JobScope & {
  id: string;
  type: string;
  version: number;
  payload: unknown;
  idempotencyKey: string;
  correlationId: string;
  leaseToken: string;
  attempt: number;
  routeEnabled: boolean;
};
export type PendingEvent = JobScope & {
  id: string;
  revision: number;
  type: string;
  version: number;
  payload: unknown;
};
export type EventDecision = "dispatch" | "invalid" | "denied" | "unavailable" | "retry";
type EventResolution = { status: "pending" | "dispatched" | "failed" | "dead_lettered"; attempt: number; latency_ms: number };

export type JobFailure = "invalid_job" | "permission_revoked" | "route_unavailable" | "handler_failed" | "handler_error" | "timeout";
export type JobResult = { outcome: "success" } | { outcome: "permanent" | "retry"; reason: JobFailure };
export type SettledJobStatus = "succeeded" | "failed" | "retrying" | "cancelled" | "dead_lettered";
type Authorization = "allowed" | "unavailable" | "denied";

function verifyWorkerEndpoint(endpoint: DatabaseEndpoint, stream: MigrationStream) {
  if (decodeURIComponent(new URL(endpoint.connectionString).username) !== jobDatabaseRoles[stream]) throw failure("configuration");
  verifyNeonEndpoint(endpoint, stream, "jobs");
}

async function requireQueueSchema(db: DatabaseSession, stream: MigrationStream) {
  await requireRestrictedRole(db, [jobDatabaseRoles[stream]]);
  const ledger = stream === "control" ? sql`control_meta.migration_history` : sql`tenant_meta.migration_history`;
  const { rows: [row] } = await db.execute<{ version: number; writable: boolean }>(sql`
    select max(version) as version, not pg_is_in_recovery() and current_setting('transaction_read_only') = 'off' as writable
    from ${ledger}`);
  if (!row?.writable) throw failure("read_only");
  if (row.version !== schemaVersion[stream]) throw failure("schema_version");
}

export function createJobWorkerStore(env: NodeJS.ProcessEnv) {
  const permitsConnection = connectionPolicy(env);
  const tuning = readDatabaseTuning(env);
  const endpoint = readDatabaseEndpoint(env, "WORKER_DIRECTORY_URL");
  const endpoints = readShardEndpoints(env);
  if (!endpoints.size) throw failure("configuration");
  verifyWorkerEndpoint(endpoint, "control");
  for (const shard of endpoints.values()) verifyWorkerEndpoint(shard, "tenant");
  const directory = createPrimaryConnection(endpoint, tuning);
  const cache = createPoolCache(tuning.DB_SHARD_POOL_CACHE_MAX);
  let allowed = new Map<string, string>();
  let closing: Promise<void> | undefined;

  function control<T>(run: (db: DatabaseSession) => Promise<T>) {
    return directory.transaction(false, async (db) => {
      await requireQueueSchema(db, "control");
      return run(db);
    }).catch((cause: unknown) => { throw databaseError(cause); });
  }

  function onShard<T>(shard: JobShard, run: (db: DatabaseSession) => Promise<T>, expiresAt?: string,
    authorization?: { proof: BindingConnection; scope: JobScope }) {
    const endpoint = endpoints.get(shard.reference);
    if (!endpoint || allowed.get(shard.id) !== shard.reference) return Promise.reject(failure("configuration"));
    return cache.use(shard.reference, () => createPrimaryConnection(endpoint, tuning), (connection) =>
      connection.transaction(false, async (db) => {
        await requireQueueSchema(db, "tenant");
        const { rows: [identity] } = await db.execute<{ matches: boolean }>(
          sql`select tenant_jobs.identity_matches(${shard.id}::uuid) as matches`);
        if (!identity?.matches) throw failure("stale_route");
        if (expiresAt) await db.execute(sql`select set_config('app.authorization_expires_at', ${expiresAt}, true)`);
        if (authorization && !await fenceConnection(db, authorization.scope.organizationId, authorization.scope.workspaceId,
          authorization.proof, permitsConnection)) throw failure("permission");
        return run(db);
      })).catch((cause: unknown) => { throw databaseError(cause); });
  }

  async function value<T>(db: DatabaseSession, query: SQL) {
    const { rows: [row] } = await db.execute<{ value: T }>(query);
    if (!row) throw failure("unexpected");
    return row.value;
  }

  async function decision(shard: JobShard, scope: JobScope & { type?: string; version?: number; payload?: unknown }) {
    const args = sql`${scope.actorId}::uuid, ${scope.organizationId}::uuid, ${scope.workspaceId}::uuid,
      ${shard.id}::uuid, ${scope.routingVersion}::integer, ${shard.reference}`;
    let query = sql`job_directory.authorize(${args})`;
    if (scope.type === webhookReceived || scope.type === webhookJobType) {
      const work = parseWebhookWork(scope.version ?? 0, scope.payload);
      if (!work) return { access: "denied" as const, expiresAt: undefined, connection: undefined };
      query = sql`webhook_directory.authorize(${work.bindingId}::uuid, ${args})`;
    }
    const fresh = await control(async (db) => {
      const result = (await db.execute<{ access: Authorization; expiresAt: string }>(sql`
        select ${query} as access, (transaction_timestamp() + interval '2 seconds')::text as "expiresAt"`)).rows[0]!;
      const work = scope.type === webhookReceived || scope.type === webhookJobType
        ? parseWebhookWork(scope.version ?? 0, scope.payload) : undefined;
      const proof = work ? await bindingConnection(db, work.bindingId, scope.actorId, scope.organizationId, scope.workspaceId) : undefined;
      if (work && !proof) result.access = "denied";
      return { ...result, connection: proof?.connectionId ? { proof, scope } : undefined };
    });
    if (fresh.access === "allowed" && fresh.connection) {
      const { proof } = fresh.connection;
      const deadline = await onShard(shard, async (db) => {
        if (!await fenceConnection(db, scope.organizationId, scope.workspaceId, proof, permitsConnection)) return -Infinity;
        return connectionDecisionDeadline(db);
      }, fresh.expiresAt);
      if (deadline <= performance.now()) fresh.access = "denied";
    }
    return fresh;
  }

  return {
    poolMetrics: () => ({ control: directory.stats(), shards: cache.stats() }),
    maintainControl: () => control(async (db) => (await db.execute(sql`select * from job_directory.maintain()`)).rows[0]),
    async refreshShards() {
      const shards = await control(async (db) => (await db.execute<JobShard>(sql`select * from job_directory.shards()`)).rows);
      const assigned = shards.filter(({ reference }) => endpoints.has(reference));
      allowed = new Map(assigned.map(({ id, reference }) => [id, reference]));
      return assigned;
    },
    authorize: async (shard: JobShard, scope: JobScope & { type?: string; version?: number; payload?: unknown }) =>
      (await decision(shard, scope)).access,
    outbox: {
      due: (shard: JobShard, batch: number) => onShard(shard, async (db) =>
        (await db.execute<PendingEvent>(sql`select * from tenant_outbox.due(${batch}::integer)`)).rows),
      resolve: async (shard: JobShard, event: PendingEvent, resolution: EventDecision, base: number, cap: number) => {
        const fresh = resolution === "dispatch" ? await decision(shard, event) : undefined;
        if (fresh && fresh.access !== "allowed") resolution = fresh.access;
        return onShard(shard, async (db) => (await db.execute<EventResolution>(sql`
          select * from tenant_outbox.resolve(${event.id}::uuid, ${event.revision}::integer, ${shard.id}::uuid,
            ${resolution}, ${base}::integer, ${cap}::integer)`)).rows[0], fresh?.expiresAt,
          resolution === "dispatch" ? fresh?.connection : undefined);
      },
      metrics: (shard: JobShard) => onShard(shard, async (db) =>
        (await db.execute<{
          pending: string; oldest_pending_ms: number; dispatchable: string; dead_lettered: string; duplicates: string;
        }>(sql`select * from tenant_outbox.metrics()`)).rows[0]!),
      prune: (shard: JobShard) => onShard(shard, async (db) => (await db.execute<{ events: number; audit: number }>(
        sql`select * from tenant_outbox.prune()`)).rows[0]!),
    },
    maintainWebhooks: (shard: JobShard) => onShard(shard, async (db) =>
      (await db.execute<{ pending: string; oldest_pending_ms: number; dead_lettered: string; pruned: number }>(
        sql`select * from tenant_webhooks.maintain()`)).rows[0]),
    async check(shard: JobShard) {
      return onShard(shard, (db) => value<boolean>(db, sql`
        select has_function_privilege(current_user, 'tenant_jobs.claim(text,integer,integer)', 'EXECUTE') as value`));
    },
    claim: (shard: JobShard, worker: string, lease: number, timeout: number) =>
      onShard(shard, (db) => value<ClaimedJob | null>(db,
        sql`select tenant_jobs.claim(${worker}, ${lease}::integer, ${timeout}::integer) as value`)),
    renew: async (shard: JobShard, job: ClaimedJob, worker: string, lease: number) => {
      const fresh = await decision(shard, job);
      if (fresh.access !== "allowed") return false;
      return onShard(shard, (db) => value<boolean>(db,
        sql`select tenant_jobs.renew(${job.id}::uuid, ${job.leaseToken}::uuid, ${worker}, ${lease}::integer) as value`),
      fresh.expiresAt, fresh.connection);
    },
    finish: async (shard: JobShard, job: ClaimedJob, worker: string, result: JobResult, base: number, cap: number) => {
      // A renewal can observe revocation after the runner's heartbeat check and
      // return false. Recheck retry settlement too, so that race cannot requeue
      // work for an actor that is already denied at this durable boundary.
      const fresh = result.outcome !== "permanent" ? await decision(shard, job) : undefined;
      if (fresh?.access === "denied") result = { outcome: "permanent", reason: "permission_revoked" };
      if (fresh?.access === "unavailable") result = { outcome: "retry", reason: "route_unavailable" };
      return onShard(shard, (db) => value<SettledJobStatus | null>(db, sql`
        select tenant_jobs.finish(${job.id}::uuid, ${job.leaseToken}::uuid, ${worker}, ${result.outcome},
          ${"reason" in result ? result.reason : null}, ${base}::integer, ${cap}::integer) as value`), fresh?.expiresAt,
      result.outcome !== "permanent" && fresh?.access === "allowed" ? fresh.connection : undefined);
    },
    recover: (shard: JobShard, base: number, cap: number) =>
      onShard(shard, async (db) => (await db.execute<{ status: SettledJobStatus; total: number }>(
        sql`select * from tenant_jobs.recover(${base}::integer, ${cap}::integer)`)).rows),
    metrics: (shard: JobShard) => onShard(shard, async (db) => (await db.execute<{
      pending: number; oldest_pending_ms: number; dead_lettered: number;
    }>(sql`select * from tenant_jobs.metrics()`)).rows[0]),
    prune: (shard: JobShard) => onShard(shard, (db) => value<number>(db, sql`select tenant_jobs.prune() as value`)),
    close() {
      closing ??= Promise.all([directory.close(), cache.close()]).then(() => undefined);
      return closing;
    },
  };
}

export type JobWorkerStore = ReturnType<typeof createJobWorkerStore>;
