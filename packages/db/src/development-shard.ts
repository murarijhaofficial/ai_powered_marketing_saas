import { readDatabaseEndpoint, readDatabaseTuning, readShardEndpoints } from "@marketing/config";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { createDirectClient, createPrimaryConnection } from "./connection.ts";
import { databaseRoles, shardReader, verifyNeonEndpoint } from "./database-roles.ts";
import { databaseError, failure } from "./errors.ts";
import { migrate } from "./migrations.ts";
import { requireRuntimeSchema } from "./schema-version.ts";

const primaryRef = "DB_SHARD_1_PRIMARY_URL";

type Identity = Record<string, unknown> & {
  database: string;
  role: string;
  expected_login: boolean;
  restricted: boolean;
  create_schema: boolean;
  create_public_table: boolean;
  create_temp_table: boolean;
  cross_database: boolean;
  stream_initialized: boolean;
  writable: boolean;
};

export async function checkDevelopmentDatabases(env: NodeJS.ProcessEnv) {
  const tuning = readDatabaseTuning(env);
  const endpoints = readShardEndpoints(env);
  if (endpoints.size !== 1 || !endpoints.has(primaryRef) || tuning.DB_EVENTUAL_READ_FALLBACK !== "primary") {
    throw failure("configuration");
  }

  const targets = (["control", "tenant"] as const).map((stream) => {
    const runtime = stream === "control" ? "DATABASE_URL" : primaryRef;
    const migration = stream === "control" ? "DB_CONTROL_DIRECT_URL" : "DB_TENANT_DIRECT_URL";
    const runtimeEndpoint = readDatabaseEndpoint(env, runtime);
    const migrationEndpoint = readDatabaseEndpoint(env, migration, true);
    const role = databaseRoles[stream];
    const url = new URL(migrationEndpoint.connectionString);
    const runtimeUrl = new URL(runtimeEndpoint.connectionString);
    const database = decodeURIComponent(url.pathname.slice(1));
    const loopback = env.NODE_ENV === "test" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (loopback ? runtimeUrl.hostname !== url.hostname || runtimeUrl.port !== url.port :
      env.NODE_ENV !== "development" || !env.DB_NEON_DEVELOPMENT_HOST || database !== role.database ||
      !url.hostname.endsWith(".neon.tech") || !runtimeUrl.hostname.endsWith(".neon.tech")) {
      throw failure("configuration");
    }
    verifyNeonEndpoint(runtimeEndpoint, stream, "primary", env.DB_NEON_DEVELOPMENT_HOST);
    verifyNeonEndpoint(migrationEndpoint, stream, "migration", env.DB_NEON_DEVELOPMENT_HOST);
    if (decodeURIComponent(runtimeUrl.pathname.slice(1)) !== database ||
        decodeURIComponent(runtimeUrl.username) !== role.restricted.runtime ||
        decodeURIComponent(url.username) !== role.restricted.migrator) throw failure("configuration");
    return { stream, database, role, runtimeEndpoint, migrationEndpoint };
  });
  if (targets[0]?.database === targets[1]?.database) throw failure("configuration");

  const identities = await Promise.allSettled(targets.flatMap((target) => {
    const { stream, database, role, runtimeEndpoint, migrationEndpoint } = target;
    const other = targets.find((candidate) => candidate.stream !== stream)?.database;
    const ownRoles = stream === "control" ? [role.restricted.runtime, role.restricted.migrator]
      : [role.restricted.runtime, role.restricted.migrator, shardReader];
    const metadata = stream === "control" ? "control_meta.migration_history" : "tenant_meta.migration_history";
    const query = sql`select current_database() as database, current_user as role, current_user = session_user as expected_login,
      not (rolsuper or rolbypassrls or rolcreatedb or rolcreaterole or rolreplication)
        and not exists (select 1 from pg_roles parent where parent.oid <> r.oid
          and pg_has_role(r.oid, parent.oid, 'MEMBER')) as restricted,
      has_database_privilege(current_database(), 'CREATE') as create_schema,
      coalesce(has_schema_privilege(to_regnamespace('public'), 'CREATE'), false) as create_public_table,
      has_database_privilege(current_database(), 'TEMP') as create_temp_table,
      exists (select 1 from pg_roles other_role where other_role.rolname = any (${sql.param(ownRoles)}::text[])
        and has_database_privilege(other_role.oid, ${other}, 'CONNECT')) as cross_database,
      to_regclass(${metadata}) is not null as stream_initialized,
      not pg_is_in_recovery() as writable
      from pg_roles r where rolname = current_user`;
    const runtime = createPrimaryConnection(runtimeEndpoint, tuning);
    const migration = createDirectClient(migrationEndpoint, tuning);
    const verify = (identity: Identity | undefined, kind: "runtime" | "migrator") => {
      if (!identity || identity.database !== database || identity.role !== role.restricted[kind] ||
          !identity.expected_login || !identity.restricted || !identity.writable || identity.cross_database ||
          (kind === "runtime" && (identity.create_schema || identity.create_public_table || identity.create_temp_table))) {
        throw failure("permission");
      }
      return { stream, kind, ...identity };
    };
    return [
      runtime.transaction(true, async (db) => {
        return verify((await db.execute<Identity>(query)).rows[0], "runtime");
      }).finally(() => runtime.close()),
      (async () => {
        try {
          await migration.connect();
          const statement = new PgDialect().sqlToQuery(query);
          return verify((await migration.query<Identity>(statement.sql, statement.params)).rows[0], "migrator");
        } finally {
          await migration.end().catch(() => undefined);
        }
      })(),
    ];
  }));
  return identities.map((result) => {
    if (result.status === "rejected") throw databaseError(result.reason);
    return result.value;
  });
}

export async function initializeDevelopmentShard(env: NodeJS.ProcessEnv) {
  if (env.DB_MIGRATION_APPLY !== "1") throw failure("configuration");
  const identities = await checkDevelopmentDatabases(env);
  if (identities.some((identity) => identity.kind === "migrator" && !identity.create_schema)) throw failure("permission");

  const tuning = readDatabaseTuning(env);
  const control = createDirectClient(readDatabaseEndpoint(env, "DB_CONTROL_DIRECT_URL", true), tuning);
  const tenant = createDirectClient(readDatabaseEndpoint(env, "DB_TENANT_DIRECT_URL", true), tuning);
  try {
    await control.connect();
    const lock = await control.query<{ locked: boolean }>("select pg_try_advisory_lock(1835102827, 3) as locked");
    if (!lock.rows[0]?.locked) throw failure("conflict");
    await tenant.connect();
    const identityTable = await tenant.query<{ initialized: boolean }>(
      "select to_regclass('tenant.shard_identity') is not null as initialized",
    );
    const boundShard = identityTable.rows[0]?.initialized ? (await tenant.query<{ shard_id: string }>(
      "select shard_id from tenant.shard_identity where singleton",
    )).rows[0]?.shard_id : undefined;
    if (identityTable.rows[0]?.initialized && !boundShard) throw failure("stale_route");
    if (boundShard) await migrate("tenant", "status", env, boundShard);

    await migrate("control", "apply", env);
    await control.query(`insert into control.shards (id, primary_ref)
      values (coalesce($1::uuid, gen_random_uuid()), $2) on conflict (primary_ref) do nothing`, [boundShard, primaryRef]);
    const { rows } = await control.query<{ id: string; lifecycle: string; replica_ref: string | null }>(
      "select id, lifecycle, replica_ref from control.shards where primary_ref = $1", [primaryRef],
    );
    const shard = rows[0];
    if (!shard || (boundShard && boundShard !== shard.id) || shard.replica_ref !== null ||
        !["active", "provisioning"].includes(shard.lifecycle)) throw failure("stale_route");

    await migrate("tenant", "apply", env, shard.id);
    for (const [stream, key] of [["control", "DATABASE_URL"], ["tenant", primaryRef]] as const) {
      const runtime = createPrimaryConnection(readDatabaseEndpoint(env, key), tuning);
      try {
        await runtime.transaction(true, (db) => requireRuntimeSchema(db, stream));
      } finally {
        await runtime.close();
      }
    }
    if (shard.lifecycle === "provisioning") {
      const activated = await control.query(`update control.shards set lifecycle = 'active'
        where id = $1 and primary_ref = $2 and lifecycle = 'provisioning' and replica_ref is null`, [shard.id, primaryRef]);
      if (activated.rowCount !== 1) throw failure("conflict");
    }
    return { shardId: shard.id, primaryRef, lifecycle: "active" };
  } catch (error) {
    throw databaseError(error);
  } finally {
    await Promise.all([control.end(), tenant.end()].map((operation) => operation.catch(() => undefined)));
  }
}
