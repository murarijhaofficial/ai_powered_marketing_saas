import { parseEvent, webhookReceived } from "@marketing/contracts";
import { databaseError } from "@marketing/db";
import type { EventDecision, JobShard, JobWorkerStore, PendingEvent } from "@marketing/db";

const batchSize = 10;
const transientCategories = ["connection", "timeout", "conflict", "unavailable"];

export async function dispatchOutbox(store: JobWorkerStore, shard: JobShard, signal: AbortSignal,
  base: number, cap: number, log: (event: string, data: Record<string, unknown>) => void) {
  async function decide(event: PendingEvent): Promise<EventDecision> {
    if (!parseEvent(event.type, event.version, event.payload)) return "invalid";
    try {
      const access = await store.authorize(shard, event);
      return access === "allowed" ? "dispatch" : access;
    } catch (cause) {
      const { category } = databaseError(cause);
      if (!transientCategories.includes(category)) throw cause;
      log("outbox_authorization_error", { shardId: shard.id, category });
      return "retry";
    }
  }

  for (const event of await store.outbox.due(shard, batchSize)) {
    if (signal.aborted) return;
    try {
      const decision = await decide(event);
      if (signal.aborted) return;
      let result;
      try {
        result = await store.outbox.resolve(shard, event, decision, base, cap);
      } catch (cause) {
        const { category } = databaseError(cause);
        if (signal.aborted || !transientCategories.includes(category)) throw cause;
        // An ambiguous commit makes the original revision stale, so this cannot undo a dispatch.
        log("outbox_dispatch_error", { shardId: shard.id, category });
        result = await store.outbox.resolve(shard, event, "retry", base, cap);
      }
      log(event.type === webhookReceived ? "webhook_dispatch" : "outbox_resolution", result
        ? { shardId: shard.id, status: result.status === "pending" ? "retrying" : result.status,
          attempt: result.attempt, latencyMs: Math.round(result.latency_ms),
          ...(event.type === webhookReceived ? { receiptId: event.id } : {}) }
        : { shardId: shard.id, status: "skipped" });
    } catch (cause) {
      log("outbox_dispatch_error", { shardId: shard.id, category: databaseError(cause).category });
    }
  }
}
