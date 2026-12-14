import { createProviderRegistry, providerRegistry } from "@marketing/contracts";
import type { ProviderCapability } from "@marketing/contracts";
import { sql } from "drizzle-orm";
import type { DatabaseConnection, DatabaseSession } from "./connection.ts";
import { failure } from "./errors.ts";
import { requireRuntimeSchema } from "./schema-version.ts";

export type ConnectionProof = { bindingId: string; connectionId: string; revision: number;
  provider: string; capabilities: ProviderCapability[]; expiresAt: string };
export type BindingConnection = Omit<ConnectionProof, "expiresAt" | "connectionId"> & { connectionId: string | null };

/** Fixed server adapter, never an adapter or grants supplied in a request. */
export function connectionPolicy(env: NodeJS.ProcessEnv) {
  const synthetic = env.PROVIDER_SYNTHETIC_ENABLED === "1";
  if (synthetic && (env.NODE_ENV !== "test" || process.env.NODE_ENV !== "test")) throw failure("configuration");
  const registry = synthetic ? createProviderRegistry([{ id: "synthetic", displayName: "Synthetic", enabled: true,
    synthetic: true, accountTypes: ["account"], resourceTypes: ["resource"], authentication: [],
    capabilities: ["webhooks"], configuration: [], adapterVersion: 1 }], "test") : providerRegistry;
  return (provider: string, grants: readonly ProviderCapability[], capability: ProviderCapability) =>
    registry.supports(provider, { providerId: "synthetic", version: 1, implementedCapabilities: ["webhooks"] },
      "active", grants, capability);
}

export function connectionProof(directory: DatabaseConnection, connection: string, actor: string, org: string, workspace: string) {
  return directory.transaction(true, async (db) => {
    if (await requireRuntimeSchema(db, "control") < 11) throw failure("schema_version");
    const { rows: [proof] } = await db.execute<ConnectionProof>(sql`
      select * from webhook_directory.connection_proof(${connection}::uuid, ${actor}::uuid, ${org}::uuid, ${workspace}::uuid)`);
    if (!proof) throw failure("permission");
    return proof;
  });
}

export async function bindingConnection(db: DatabaseSession, binding: string, actor: string, org: string, workspace: string) {
  const { rows: [proof] } = await db.execute<BindingConnection>(sql`
    select * from webhook_directory.binding_connection(${binding}::uuid, ${actor}::uuid, ${org}::uuid, ${workspace}::uuid)`);
  return proof;
}

/** Use the tenant clock after lock waits and a conservative monotonic deadline for the result. */
export async function connectionDecisionDeadline(db: DatabaseSession) {
  const started = performance.now();
  const { rows: [row] } = await db.execute<{ remaining_ms: number | null }>(sql`
    select case when isfinite(deadline) and deadline <= transaction_timestamp() + interval '2 seconds'
      then (extract(epoch from deadline - clock_timestamp()) * 1000)::double precision end as remaining_ms
    from (select nullif(current_setting('app.authorization_expires_at', true), '')::timestamptz as deadline) decision`);
  // Include query and response transit in the elapsed time rather than extending the proof.
  return started + (row?.remaining_ms ?? -Infinity);
}

export async function fenceConnection(db: DatabaseSession, org: string, workspace: string, proof: BindingConnection,
  permits: ReturnType<typeof connectionPolicy>) {
  if (!proof.connectionId) return true; // F05 synthetic bindings predate connections.
  if (!permits(proof.provider, proof.capabilities, "webhooks")) return false;
  const { rows: [row] } = await db.execute<{ allowed: boolean }>(sql`
    select tenant_jobs.connection_allows(${org}::uuid, ${workspace}::uuid, ${proof.connectionId}::uuid,
      ${proof.bindingId}::uuid, ${proof.revision}::integer) as allowed`);
  return row?.allowed === true;
}
