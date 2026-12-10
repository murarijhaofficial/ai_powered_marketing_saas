import { sql } from "drizzle-orm";
import type { DatabaseConnection } from "./connection.ts";
import { failure } from "./errors.ts";
import { authenticationVersion, managementVersion, requireRuntimeSchema, workspaceAuthorizationVersion } from "./schema-version.ts";

export interface ShardRoute {
  shard_id: string;
  routing_version: number;
  status: "active" | "paused";
  lifecycle: "provisioning" | "active" | "draining" | "retired";
  primary_ref: string;
  replica_ref: string | null;
  authorization_expires_at: string;
}

type Access = { workspaceId: string; writable: boolean } & ({ actorId: string } | { sessionDigest: string });

export function createShardDirectory(connection: DatabaseConnection) {
  return async (organizationId: string, access: Access | undefined, workspaceId: string):
    Promise<ShardRoute & { actorId: string | undefined }> => connection.transaction(true, async (db) => {
    const version = await requireRuntimeSchema(db, "control");
    let actorId: string | undefined;
    if (access) {
      const usingSession = "sessionDigest" in access;
      if (version < (usingSession ? authenticationVersion : workspaceAuthorizationVersion)) throw failure("schema_version");
      const actor = usingSession ? sql`control.auth_session_actor(${access.sessionDigest})` : sql`${access.actorId}::uuid`;
      const { rows: [result] } = await db.execute<{ actor_id: string | null; allowed: boolean }>(sql`
        select actor.id as actor_id, control.can_access_workspace(actor.id, ${organizationId}::uuid,
          ${access.workspaceId}::uuid, ${access.writable}::boolean) as allowed
        from (select ${actor} as id) actor`);
      if (!result?.actor_id || result.allowed !== true) throw failure("permission");
      actorId = result.actor_id;
    }
    const result = await db.execute<ShardRoute & Record<string, unknown>>(sql`
      select a.shard_id, a.routing_version, a.status, s.lifecycle, s.primary_ref, s.replica_ref,
        (transaction_timestamp() + interval '2 seconds')::text as authorization_expires_at
      from control.organization_shards a join control.shards s on s.id = a.shard_id
      where a.organization_id = ${organizationId}::uuid`);
    const route = result.rows[0];
    if (!route) throw failure("unknown_tenant");
    if (route.status !== "active" || !["active", "draining"].includes(route.lifecycle)) throw failure("unavailable");
    if (!access && version >= managementVersion) {
      const { rows: [result] } = await db.execute<{ ready: boolean }>(sql`
        select control.workspace_is_ready(${organizationId}::uuid, ${workspaceId}::uuid) as ready`);
      if (!result?.ready) throw failure("permission");
    }
    return { ...route, actorId };
  });
}
