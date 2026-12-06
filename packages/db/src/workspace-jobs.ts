import { parseJob, webhookJobType } from "@marketing/contracts";
import type { JobPayloads, JobType } from "@marketing/contracts";
import { sql } from "drizzle-orm";
import type { DatabaseSession } from "./connection.ts";
import { failure } from "./errors.ts";
import type { WorkspaceScope } from "./tenant-context.ts";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

type ProducerJob = Exclude<JobType, typeof webhookJobType>;
type Enqueue<T extends ProducerJob> = {
  type: T;
  version: number;
  payload: JobPayloads[T];
  idempotencyKey: string;
  correlationId: string;
  priority?: number;
  scheduledAt?: Date;
  maxAttempts?: number;
};

export function createWorkspaceJobs(db: DatabaseSession, scope: WorkspaceScope,
  route: { shard_id: string; routing_version: number }, defaultAttempts: number,
  mutate: <T>(run: () => Promise<T>, mutation: boolean) => Promise<T>) {
  return {
    enqueue: <T extends ProducerJob>(job: Enqueue<T>) => mutate(async () => {
      const parsed = parseJob(job.type, job.version, job.payload);
      const priority = job.priority ?? 0;
      const max = job.maxAttempts ?? defaultAttempts;
      if (!parsed || parsed.type === webhookJobType || !uuid.test(job.idempotencyKey) || !uuid.test(job.correlationId) ||
          !Number.isInteger(priority) || priority < 0 || priority > 9 || !Number.isInteger(max) || max < 1 || max > 20 ||
          (job.scheduledAt !== undefined && (!(job.scheduledAt instanceof Date) || !Number.isFinite(job.scheduledAt.getTime())))) {
        throw failure("constraint");
      }
      const { rows: [row] } = await db.execute<{ value: string }>(sql`
        select tenant_jobs.enqueue(${scope.actorId}::uuid, ${route.shard_id}::uuid, ${route.routing_version}::integer,
          ${parsed.type}, ${parsed.version}::integer, ${JSON.stringify(parsed.payload)}::jsonb, ${job.idempotencyKey}::uuid,
          ${job.correlationId}::uuid, ${priority}::smallint, ${job.scheduledAt?.toISOString() ?? null}::timestamptz, ${max}::integer) as value`);
      if (!row?.value) throw failure("unexpected");
      return row.value;
    }, true),
    cancel: (id: string) => mutate(async () => {
      if (!uuid.test(id)) throw failure("constraint");
      const { rows: [row] } = await db.execute<{ value: boolean }>(sql`
        select tenant_jobs.cancel(${id}::uuid, ${route.shard_id}::uuid, ${route.routing_version}::integer) as value`);
      return row?.value === true;
    }, true),
  };
}

export type WorkspaceJobs = ReturnType<typeof createWorkspaceJobs>;
