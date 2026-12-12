import type { VerifiedWebhook, WebhookResource } from "@marketing/contracts";
import { sql } from "drizzle-orm";
import type { DatabaseConnection, DatabaseSession } from "./connection.ts";
import { failure } from "./errors.ts";
import { requireRuntimeSchema, webhookDirectoryVersion, webhookReceiptVersion } from "./schema-version.ts";
import { bindingConnection } from "./connection-authorization.ts";
import type { BindingConnection } from "./connection-authorization.ts";

export type WebhookDisposition = "accepted" | "duplicate" | "conflict" | "unmapped";
type Binding = { id: string; organizationId: string; workspaceId: string; actorId: string; expiresAt: string;
  connection?: BindingConnection };

export function takeWebhookRate(connection: DatabaseConnection, provider: string, source: string) {
  return connection.transaction(false, async (db) => {
    if (await requireRuntimeSchema(db, "control") < 10) throw failure("schema_version");
    const { rows: [row] } = await db.execute<{ allowed: boolean; retry_after: number }>(
      sql`select * from webhook_directory.take_rate(${provider}, ${source})`);
    if (!row) throw failure("unexpected");
    return { allowed: row.allowed, retryAfter: row.retry_after };
  });
}

export function resolveWebhook(connection: DatabaseConnection, { provider, account, resource }: WebhookResource) {
  return connection.transaction(true, async (db) => {
    if (await requireRuntimeSchema(db, "control") < Math.max(webhookDirectoryVersion, 11)) throw failure("schema_version");
    const { rows: [binding] } = await db.execute<Binding>(
      sql`select *, (transaction_timestamp() + interval '2 seconds')::text as "expiresAt"
        from webhook_directory.resolve(${provider}, ${account}, ${resource})`);
    if (!binding) return undefined;
    const connection = await bindingConnection(db, binding.id, binding.actorId, binding.organizationId, binding.workspaceId);
    if (!connection) return undefined;
    return { ...binding, connection };
  });
}

export async function acceptWebhook(db: DatabaseSession, schema: number,
  route: { shard_id: string; routing_version: number }, binding: Binding, event: VerifiedWebhook, correlation: string) {
  if (schema < webhookReceiptVersion || schema < 7) throw failure("schema_version");
  await db.execute(sql`select set_config('app.authorization_expires_at',
    least(current_setting('app.authorization_expires_at')::timestamptz, ${binding.expiresAt}::timestamptz)::text, true)`);
  const { rows: [row] } = await db.execute<{ result: Exclude<WebhookDisposition, "unmapped"> }>(sql`
    select tenant_webhooks.accept(${binding.actorId}::uuid, ${route.shard_id}::uuid, ${route.routing_version}::integer,
      ${binding.id}::uuid, ${event.provider}, ${event.account}, ${event.resource}, ${event.eventId}, ${event.eventType},
      ${event.version}::integer, ${event.digest}, ${JSON.stringify(event.payload)}::jsonb, ${correlation}::uuid) as result`);
  if (!row) throw failure("unexpected");
  return row.result;
}
