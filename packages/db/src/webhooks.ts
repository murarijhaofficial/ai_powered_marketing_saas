import type { VerifiedWebhook, WebhookResource } from "@marketing/contracts";
import { sql } from "drizzle-orm";
import type { DatabaseConnection, DatabaseSession } from "./connection.ts";
import { failure } from "./errors.ts";
import { requireRuntimeSchema, webhookDirectoryVersion, webhookReceiptVersion } from "./schema-version.ts";

export type WebhookDisposition = "accepted" | "duplicate" | "conflict" | "unmapped";
type Binding = { id: string; organizationId: string; workspaceId: string; actorId: string };

export function resolveWebhook(connection: DatabaseConnection, { provider, account, resource }: WebhookResource) {
  return connection.transaction(true, async (db) => {
    if (await requireRuntimeSchema(db, "control") < webhookDirectoryVersion) throw failure("schema_version");
    const { rows: [binding] } = await db.execute<Binding>(
      sql`select * from webhook_directory.resolve(${provider}, ${account}, ${resource})`);
    return binding;
  });
}

export async function acceptWebhook(db: DatabaseSession, schema: number,
  route: { shard_id: string; routing_version: number }, binding: Binding, event: VerifiedWebhook, correlation: string) {
  if (schema < webhookReceiptVersion) throw failure("schema_version");
  const { rows: [row] } = await db.execute<{ result: Exclude<WebhookDisposition, "unmapped"> }>(sql`
    select tenant_webhooks.accept(${binding.actorId}::uuid, ${route.shard_id}::uuid, ${route.routing_version}::integer,
      ${binding.id}::uuid, ${event.provider}, ${event.account}, ${event.resource}, ${event.eventId}, ${event.eventType},
      ${event.version}::integer, ${event.digest}, ${JSON.stringify(event.payload)}::jsonb, ${correlation}::uuid) as result`);
  if (!row) throw failure("unexpected");
  return row.result;
}
