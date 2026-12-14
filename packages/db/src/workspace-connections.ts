import { canTransitionConnection, providerIds } from "@marketing/contracts";
import type { ConnectionStatus, ProviderId, ProviderCapability } from "@marketing/contracts";
import { sql } from "drizzle-orm";
import type { DatabaseSession } from "./connection.ts";
import { failure } from "./errors.ts";
import type { ConnectionProof, connectionPolicy } from "./connection-authorization.ts";
import { connectionDecisionDeadline } from "./connection-authorization.ts";

type Connection = { id: string; provider: ProviderId | "synthetic"; status: ConnectionStatus; revision: number };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export async function authorizeBoundConnection(db: DatabaseSession, organizationId: string, workspaceId: string,
  id: string, revision: number, capability: ProviderCapability, proofFor: (id: string) => Promise<ConnectionProof>,
  permits: ReturnType<typeof connectionPolicy>) {
  if (!uuid.test(id) || !Number.isSafeInteger(revision) || revision < 1 || revision > 2147483647) throw failure("constraint");
  const { rows: [entry] } = await db.execute<Connection & { binding_id: string }>(sql`
    select id, provider, status, authorization_revision as revision, binding_id
    from tenant.provider_connections where id = ${id}::uuid and organization_id = ${organizationId}::uuid
      and workspace_id = ${workspaceId}::uuid for share`);
  if (!entry || entry.status !== "active" || entry.revision !== revision) throw failure("permission");
  const proof = await proofFor(entry.id);
  if (proof.connectionId !== entry.id || proof.bindingId !== entry.binding_id || proof.revision !== revision ||
      proof.provider !== entry.provider || !permits(entry.provider, proof.capabilities, capability)) throw failure("permission");
  await db.execute(sql`select set_config('app.authorization_expires_at',
    least(current_setting('app.authorization_expires_at')::timestamptz, ${proof.expiresAt}::timestamptz)::text, true)`);
  if (await connectionDecisionDeadline(db) <= performance.now()) throw failure("permission");
  return { id: entry.id, revision: entry.revision, bindingId: proof.bindingId, provider: entry.provider };
}

/** Operations execute only within the router's authenticated primary transaction. */
export function createWorkspaceConnections(db: DatabaseSession, organizationId: string, workspaceId: string,
  schema: number, authorized: boolean, execute: <T>(run: () => Promise<T>, mutation: boolean) => Promise<T>,
  proofFor: (id: string) => Promise<ConnectionProof>, permits: ReturnType<typeof connectionPolicy>) {
  function check() {
    if (!authorized) throw failure("permission");
    if (schema < 8) throw failure("schema_version");
  }
  return {
    get: (id: string) => execute(async () => {
      check();
      if (!uuid.test(id)) throw failure("constraint");
      const result = await db.execute<Connection>(sql`select id, provider, status, authorization_revision as revision
        from tenant.provider_connections where id = ${id}::uuid
          and organization_id = ${organizationId}::uuid and workspace_id = ${workspaceId}::uuid`);
      return result.rows[0] ?? null;
    }, false),
    create: (provider: ProviderId | "synthetic") => execute(async () => {
      check();
      if (!(providerIds as readonly string[]).includes(provider) &&
          !(provider === "synthetic" && permits(provider, ["webhooks"], "webhooks"))) throw failure("constraint");
      const result = await db.execute<Connection>(sql`insert into tenant.provider_connections
        (organization_id, workspace_id, provider) values (${organizationId}::uuid, ${workspaceId}::uuid, ${provider})
        returning id, provider, status, authorization_revision as revision`);
      if (!result.rows[0]) throw failure("unexpected");
      return result.rows[0];
    }, true),
    transition: (id: string, revision: number, from: ConnectionStatus, to: ConnectionStatus) => execute(async () => {
      check();
      if (!uuid.test(id) || !Number.isSafeInteger(revision) || revision < 1 ||
          !canTransitionConnection(from, to)) throw failure("constraint");
      const current = await db.execute<Connection>(sql`select id, provider, status, authorization_revision as revision
        from tenant.provider_connections where id = ${id}::uuid
          and organization_id = ${organizationId}::uuid and workspace_id = ${workspaceId}::uuid for update`);
      const entry = current.rows[0];
      if (!entry || entry.status !== from || entry.revision !== revision) throw failure("conflict");
      const proof = to === "active" ? await proofFor(id) : undefined;
      if (proof) {
        if (proof.connectionId !== id || proof.provider !== entry.provider || proof.revision !== revision + 1 ||
            !permits(entry.provider, proof.capabilities, "webhooks")) throw failure("permission");
        await db.execute(sql`select set_config('app.authorization_expires_at',
          least(current_setting('app.authorization_expires_at')::timestamptz, ${proof.expiresAt}::timestamptz)::text, true)`);
      }
      const result = await db.execute<Connection>(sql`update tenant.provider_connections
        set status = ${to}, authorization_revision = authorization_revision + 1,
          binding_id = coalesce(${proof?.bindingId ?? null}::uuid, binding_id)
        where id = ${id}::uuid and organization_id = ${organizationId}::uuid and workspace_id = ${workspaceId}::uuid
          and status = ${from} and authorization_revision = ${revision}::integer
        returning id, provider, status, authorization_revision as revision`);
      if (!result.rows[0]) throw failure("conflict");
      return result.rows[0];
    }, true),
    authorize: (id: string, revision: number, capability: ProviderCapability) => execute(async () => {
      check();
      const entry = await authorizeBoundConnection(db, organizationId, workspaceId, id, revision, capability, proofFor, permits);
      return { id: entry.id, revision: entry.revision, capability };
    }, true),
  };
}

export type WorkspaceConnections = ReturnType<typeof createWorkspaceConnections>;
