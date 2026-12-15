import { sql } from "drizzle-orm";
import type { DatabaseSession } from "./connection.ts";
import { databaseRoles, shardReader } from "./database-roles.ts";
import { failure } from "./errors.ts";

export const workspaceAuthorizationVersion = 3;
export const authenticationVersion = 4;
export const managementVersion = 5;
export const onboardingVersion = 6;
export const accountActionsVersion = 7;
export const tenantProvisioningVersion = 3;
export const outboxVersion = 5;
export const webhookDirectoryVersion = 9;
export const webhookReceiptVersion = 6;
export const oauthTransactionVersion = 12;
export const metaFixtureReservationVersion = 13;
export const schemaVersion = { control: metaFixtureReservationVersion, tenant: 10 } as const;
const minimumRuntimeVersion = 2;
export type MigrationStream = keyof typeof schemaVersion;

export async function requireRestrictedRole(db: DatabaseSession, roles: readonly string[]) {
  const identity = await db.execute<{ allowed: boolean }>(sql`
    select current_user = any(${`{${roles.join(",")}}`}::text[]) and session_user = current_user
      and not rolsuper and not rolbypassrls and not rolcreaterole and not rolcreatedb and not rolreplication
      and not has_database_privilege(current_database(), 'CREATE')
      and not has_database_privilege(current_database(), 'TEMP')
      and not coalesce(has_schema_privilege(to_regnamespace('public'), 'CREATE'), false)
      and not exists (select 1 from pg_roles parent where parent.oid <> r.oid
        and pg_has_role(r.oid, parent.oid, 'MEMBER')) as allowed
    from pg_roles r where rolname = current_user`);
  if (!identity.rows[0]?.allowed) throw failure("permission");
}

export async function requireRuntimeSchema(db: DatabaseSession, stream: MigrationStream, replica = false) {
  const { legacy, restricted } = databaseRoles[stream];
  const reader = stream === "tenant" && replica ? shardReader : restricted.runtime;
  await requireRestrictedRole(db, [legacy.runtime, restricted.runtime, reader]);

  const history = stream === "control"
    ? sql`select max(version) as version from control_meta.migration_history`
    : sql`select max(version) as version from tenant_meta.migration_history`;
  const result = await db.execute<{ version: number | null }>(history);
  const version = result.rows[0]?.version;
  if (version == null || version < minimumRuntimeVersion || version > schemaVersion[stream]) throw failure("schema_version");
  if (stream === "tenant") {
    const policy = await db.execute<{ enforced: boolean }>(sql`
      select count(*) = 2 and bool_and(relrowsecurity and relforcerowsecurity
        and pg_get_userbyid(relowner) = case when current_user = ${legacy.runtime} then ${legacy.migrator} else ${restricted.migrator} end
        and not pg_has_role(current_user, relowner, 'MEMBER')) as enforced
      from pg_class
      where oid in ('tenant.workspaces'::regclass, 'tenant.workspace_settings'::regclass)`);
    if (!policy.rows[0]?.enforced) throw failure("permission");
    if (version >= 8) {
      const connections = await db.execute<{ enforced: boolean }>(sql`
        select count(*) = ${version >= 9 ? 2 : 1} and coalesce(bool_and(relrowsecurity and relforcerowsecurity
          and pg_get_userbyid(relowner) = case when current_user = ${legacy.runtime} then ${legacy.migrator} else ${restricted.migrator} end
          and not pg_has_role(current_user, relowner, 'MEMBER')), false) as enforced
        from pg_class where oid = to_regclass('tenant.provider_connections')
          or (${version >= 9} and oid = to_regclass('tenant.provider_credentials'))`);
      if (!connections.rows[0]?.enforced) throw failure("permission");
    }
  }
  return version;
}
