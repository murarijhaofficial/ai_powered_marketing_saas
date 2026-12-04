import { sql } from "drizzle-orm";
import type { DatabaseConnection } from "./connection.ts";
import { failure } from "./errors.ts";
import { requireRuntimeSchema, workspaceAuthorizationVersion } from "./schema-version.ts";
import type { WorkspaceScope } from "./tenant-context.ts";

export interface ShardRoute {
  shard_id: string;
  routing_version: number;
  status: "active" | "paused";
  lifecycle: "provisioning" | "active" | "draining" | "retired";
  primary_ref: string;
  replica_ref: string | null;
}

export function createShardDirectory(connection: DatabaseConnection) {
  return async (organizationId: string, access?: Pick<WorkspaceScope, "actorId" | "workspaceId"> & { writable: boolean }):
    Promise<ShardRoute> => connection.transaction(true, async (db) => {
    const version = await requireRuntimeSchema(db, "control");
    if (access) {
      if (version < workspaceAuthorizationVersion) throw failure("schema_version");
      const result = await db.execute<{ allowed: boolean }>(sql`
        select control.can_access_workspace(${access.actorId}::uuid, ${organizationId}::uuid,
          ${access.workspaceId}::uuid, ${access.writable}::boolean) as allowed`);
      if (result.rows[0]?.allowed !== true) throw failure("permission");
    }
    const result = await db.execute<ShardRoute & Record<string, unknown>>(sql`
      select a.shard_id, a.routing_version, a.status, s.lifecycle, s.primary_ref, s.replica_ref
      from control.organization_shards a join control.shards s on s.id = a.shard_id
      where a.organization_id = ${organizationId}::uuid`);
    const route = result.rows[0];
    if (!route) throw failure("unknown_tenant");
    if (route.status !== "active" || !["active", "draining"].includes(route.lifecycle)) throw failure("unavailable");
    return route;
  });
}
