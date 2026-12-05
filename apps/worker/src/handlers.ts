import { setTimeout } from "node:timers/promises";
import { probeJobType } from "@marketing/contracts";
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

const handlers: { [T in JobType]: (context: JobExecution, payload: JobPayloads[T]) => Promise<JobResult> } = {
  async [probeJobType]({ signal }, payload) {
    if (payload.delayMs) await setTimeout(payload.delayMs, undefined, { signal });
    signal.throwIfAborted();
    return payload.result === "success" ? { outcome: "success" } : { outcome: payload.result, reason: "handler_failed" };
  },
};

export function executeJob(job: RegisteredJob, context: JobExecution): Promise<JobResult> {
  return handlers[job.type](context, job.payload);
}
