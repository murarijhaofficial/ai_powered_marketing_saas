import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { DatabaseConnection } from "./connection.ts";
import { databaseError, failure } from "./errors.ts";
import { createOnboarding } from "./onboarding.ts";
import { managementVersion, requireRuntimeSchema, tenantProvisioningVersion } from "./schema-version.ts";

type WorkspaceTarget = { organizationId: string; workspaceId: string };
type Workspace = { id: string; organizationId: string; name: string };
type OrganizationRole = "owner" | "admin" | "member";
type Organization = { id: string; name: string; role: OrganizationRole };
type State = "pending" | "failed" | "ready";
type Reservation = { id: string; state: State };
type ShardCandidate = { shardId: string; reference: string };
type ProvisionTarget = ShardCandidate & { version: number; state: State };
type UsePrimary = <T>(ref: string, run: (connection: DatabaseConnection) => Promise<T>) => Promise<T>;

export function createTenantManagement(
  control: DatabaseConnection,
  usePrimary: UsePrimary,
  verifyWorkspace: (digest: string, target: WorkspaceTarget) => Promise<void>,
) {
  function run<T>(readOnly: boolean, query: SQL): Promise<T> {
    return control.transaction(readOnly, async (db) => {
      if (await requireRuntimeSchema(db, "control") < managementVersion) throw failure("schema_version");
      const { rows: [row] } = await db.execute<{ value: T }>(query);
      if (!row) throw failure("unexpected");
      return row.value;
    }).catch((error: unknown) => { throw databaseError(error); });
  }

  function organizations(digest: string, organizationId: string | null, after: string | null) {
    return run<Organization[]>(true,
      sql`select control.management_organizations(${digest}, ${organizationId}::uuid, ${after}::uuid) as value`);
  }

  function workspaces(digest: string, organizationId: string, workspaceId: string | null, after: string | null) {
    return run<Workspace[]>(true,
      sql`select control.management_workspaces(${digest}, ${organizationId}::uuid, ${workspaceId}::uuid, ${after}::uuid) as value`);
  }

  async function getOrganization(digest: string, organizationId: string) {
    const [organization] = await organizations(digest, organizationId, null);
    if (!organization) throw failure("not_found");
    return organization;
  }

  async function getWorkspace(digest: string, { organizationId, workspaceId }: WorkspaceTarget) {
    const [workspace] = await workspaces(digest, organizationId, workspaceId, null);
    if (!workspace) throw failure("not_found");
    return workspace;
  }

  async function onShard(candidate: ShardCandidate, query: SQL) {
    return usePrimary(candidate.reference, (connection) => connection.transaction(false, async (db) => {
      if (await requireRuntimeSchema(db, "tenant") < tenantProvisioningVersion) throw failure("schema_version");
      const { rows: [row] } = await db.execute<{ matches: boolean }>(query);
      if (!row?.matches) throw failure("stale_route");
    }));
  }

  async function provision(digest: string, organizationId: string, workspaceId: string | null, requestId: string) {
    const target = await run<ProvisionTarget | null>(true,
      sql`select control.provision_target(${digest}, ${organizationId}::uuid, ${workspaceId}::uuid) as value`);
    if (target?.state === "ready") return;
    const finish = (succeeded: boolean) => run<void>(false, sql`
      select control.finish_provision(${digest}, ${organizationId}::uuid, ${workspaceId}::uuid,
        ${target?.shardId ?? null}::uuid, ${target?.version ?? null}::integer, ${succeeded}, ${requestId}::uuid) as value`);

    try {
      if (!target) throw failure("unavailable");
      await onShard(target, sql`select tenant.provision_scope(${target.shardId}::uuid,
        ${organizationId}::uuid, ${workspaceId}::uuid, ${target.version}::integer) as matches`);
    } catch {
      // If recording the failure also fails, the reservation stays pending and may be replayed.
      await finish(false).catch(() => undefined);
      throw failure("provisioning_unavailable");
    }
    // A lost control commit response is ambiguous. The next request rereads the reservation.
    await finish(true);
  }

  return {
    onboarding: createOnboarding(control),
    check: () => run<boolean>(true, sql`select true as value`).catch(() => false),
    listOrganizations: (digest: string, after: string | null) => organizations(digest, null, after),
    getOrganization,
    listWorkspaces: (digest: string, organizationId: string, after: string | null) =>
      workspaces(digest, organizationId, null, after),
    getWorkspace,
    async createOrganization(digest: string, key: string, name: string, requestId: string) {
      const reserve = (candidate: string | null) => run<Reservation | null>(false, sql`
        select control.reserve_organization(${digest}, ${key}::uuid, ${name}, ${candidate}::uuid, ${requestId}::uuid) as value`);
      let reservation = await reserve(null);
      if (!reservation) {
        const candidates = await run<ShardCandidate[]>(true, sql`
          select coalesce(jsonb_agg(to_jsonb(candidate) order by candidate.load, candidate."shardId"), '[]') as value
          from (
            select s.id as "shardId", s.primary_ref as reference, count(a.organization_id) as load
            from control.shards s left join control.organization_shards a on a.shard_id = s.id
            where s.lifecycle = 'active' group by s.id
          ) candidate`);
        for (const candidate of candidates) {
          const healthy = await onShard(candidate,
            sql`select tenant.is_provisioning_target(${candidate.shardId}::uuid) as matches`)
            .then(() => true, () => false);
          if (!healthy) continue;
          reservation = await reserve(candidate.shardId);
          if (reservation) break;
        }
        // A concurrent request may have reserved a shard while this request was probing.
        reservation ??= await reserve(null);
      }
      if (!reservation) throw failure("unavailable");
      if (reservation.state !== "ready") await provision(digest, reservation.id, null, requestId);
      return getOrganization(digest, reservation.id);
    },
    async createWorkspace(digest: string, organizationId: string, key: string, name: string, requestId: string) {
      const reservation = await run<Reservation>(false, sql`
        select control.reserve_workspace(${digest}, ${organizationId}::uuid, ${key}::uuid, ${name}, ${requestId}::uuid) as value`);
      if (reservation.state !== "ready") await provision(digest, organizationId, reservation.id, requestId);
      return getWorkspace(digest, { organizationId, workspaceId: reservation.id });
    },
    async renameOrganization(digest: string, organizationId: string, name: string, requestId: string) {
      await run<void>(false, sql`
        select control.rename_tenant(${digest}, ${organizationId}::uuid, null::uuid, ${name}, ${requestId}::uuid) as value`);
      return getOrganization(digest, organizationId);
    },
    async renameWorkspace(digest: string, target: WorkspaceTarget, name: string, requestId: string) {
      await run<void>(false, sql`select control.rename_tenant(${digest}, ${target.organizationId}::uuid,
        ${target.workspaceId}::uuid, ${name}, ${requestId}::uuid) as value`);
      return getWorkspace(digest, target);
    },
    changeMembership(digest: string, organizationId: string, actorId: string, role: OrganizationRole | null, requestId: string) {
      return run<void>(false, sql`select control.change_organization_membership(${digest}, ${organizationId}::uuid,
        ${actorId}::uuid, ${role}::text, ${requestId}::uuid) as value`);
    },
    async switchWorkspace(digest: string, target: WorkspaceTarget, requestId: string) {
      // Confirm the control-primary session and workspace before checking the live tenant route and RLS.
      await getWorkspace(digest, target);
      await verifyWorkspace(digest, target);
      await run<void>(false, sql`select control.select_workspace(${digest}, ${target.organizationId}::uuid,
        ${target.workspaceId}::uuid, ${requestId}::uuid) as value`);
      return getWorkspace(digest, target);
    },
    selectedWorkspace(digest: string) {
      return run<Workspace | null>(true, sql`select control.selected_workspace(${digest}) as value`);
    },
  };
}

export type TenantManagement = ReturnType<typeof createTenantManagement>;
