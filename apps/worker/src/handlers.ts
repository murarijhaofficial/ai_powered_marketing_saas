import { setTimeout } from "node:timers/promises";
import { probeJobType, webhookJobType } from "@marketing/contracts";
import type { JobPayloads, JobType, RegisteredJob } from "@marketing/contracts";
import type { JobResult } from "@marketing/db";

export type JobExecution = {
  jobId: string;
  idempotencyKey: string;
  correlationId: string;
  scope: { organizationId: string; workspaceId: string; actorId: string };
  attempt: number;
  signal: AbortSignal;
};

async function probe({ signal }: JobExecution, payload: JobPayloads[typeof probeJobType]): Promise<JobResult> {
  if (payload.delayMs) await setTimeout(payload.delayMs, undefined, { signal });
  signal.throwIfAborted();
  return payload.result === "success" ? { outcome: "success" } : { outcome: payload.result, reason: "handler_failed" };
}

const handlers = {
  [probeJobType]: probe,
  [webhookJobType]: probe,
} satisfies Record<JobType, typeof probe>;

export function executeJob(job: RegisteredJob, context: JobExecution): Promise<JobResult> {
  return handlers[job.type](context, job.payload);
}
