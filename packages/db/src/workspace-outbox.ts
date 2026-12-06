import { parseEvent, workspaceSettingsRemoved } from "@marketing/contracts";
import type { RegisteredEvent } from "@marketing/contracts";
import { sql } from "drizzle-orm";
import type { DatabaseSession } from "./connection.ts";
import { failure } from "./errors.ts";
import type { WorkspaceScope } from "./tenant-context.ts";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export type EventMetadata = {
  idempotencyKey: string;
  correlationId: string;
  causationId?: string;
  availableAt?: Date;
};

export type EventInput = Extract<RegisteredEvent, { type: typeof workspaceSettingsRemoved }> & EventMetadata;
type EventReceipt = { id: string; inserted: boolean };

export function createWorkspaceOutbox(db: DatabaseSession, scope: WorkspaceScope,
  route: { shard_id: string; routing_version: number },
  execute: <T>(run: () => Promise<T>, mutation: boolean) => Promise<T>) {
  return {
    record: (event: EventInput) => execute(async () => {
      const parsed = parseEvent(event.type, event.version, event.payload);
      const { idempotencyKey, correlationId, causationId, availableAt } = event;
      if (!parsed || parsed.type !== workspaceSettingsRemoved || !uuid.test(idempotencyKey) || !uuid.test(correlationId) ||
          (causationId !== undefined && !uuid.test(causationId)) ||
          (availableAt !== undefined && (!(availableAt instanceof Date) || !Number.isFinite(availableAt.getTime())))) {
        throw failure("constraint");
      }
      const { rows: [receipt] } = await db.execute<EventReceipt>(sql`
        select * from tenant_outbox.record(${scope.actorId}::uuid, ${route.shard_id}::uuid, ${route.routing_version}::integer,
          ${parsed.type}, ${parsed.version}::integer, ${JSON.stringify(parsed.payload)}::jsonb, ${idempotencyKey}::uuid,
          ${correlationId}::uuid, ${causationId ?? null}::uuid, ${availableAt?.toISOString() ?? null}::timestamptz)`);
      if (!receipt) throw failure("unexpected");
      return receipt;
    }, true),
  };
}

export type WorkspaceOutbox = ReturnType<typeof createWorkspaceOutbox>;
