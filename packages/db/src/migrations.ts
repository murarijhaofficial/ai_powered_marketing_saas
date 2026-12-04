import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { readDatabaseEndpoint, readDatabaseTuning } from "@marketing/config";
import type { Client } from "pg";
import { createDirectClient } from "./connection.ts";
import { databaseRoles, verifyNeonEndpoint } from "./database-roles.ts";
import { databaseError, failure } from "./errors.ts";
import { schemaVersion } from "./schema-version.ts";
import type { MigrationStream } from "./schema-version.ts";

interface Migration {
  version: number;
  name: string;
  checksum: string;
  sql: string;
}

export async function loadMigrationPlan(stream: MigrationStream, directory = new URL(`../migrations/${stream}/`, import.meta.url)) {
  const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  const migrations: Migration[] = [];
  for (const [index, name] of files.entries()) {
    const version = index + 1;
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name) || Number(name.slice(0, 4)) !== version) throw failure("schema_version");
    const sql = await readFile(new URL(name, directory), "utf8");
    if (!sql.trim()) throw failure("schema_version");
    const checksum = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
    migrations.push({ version, name, checksum, sql });
  }
  if (migrations.length !== schemaVersion[stream]) throw failure("schema_version");
  return migrations;
}

export class MigrationFailure extends Error {
  readonly version: number;
  readonly category: ReturnType<typeof databaseError>["category"];

  constructor(version: number, error: unknown) {
    const category = databaseError(error).category;
    super(`Migration ${version || "preflight"} failed (${category})`);
    this.name = "MigrationFailure";
    this.version = version;
    this.category = category;
  }
}

async function verifyShard(client: Client, shardId: string) {
  const result = await client.query<{ matches: boolean }>(
    "select shard_id = $1::uuid as matches from tenant.shard_identity where singleton", [shardId],
  );
  if (!result.rows[0]?.matches) throw failure("stale_route");
}

export async function migrate(stream: MigrationStream, action: "status" | "apply", env: NodeJS.ProcessEnv, shardId?: string) {
  if (!Object.hasOwn(schemaVersion, stream) ||
      (action !== "status" && action !== "apply") ||
      (action === "apply" && env.DB_MIGRATION_APPLY !== "1") ||
      (stream === "tenant" && (!shardId || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(shardId)
        || shardId === "00000000-0000-0000-0000-000000000000")) ||
      (stream === "control" && shardId !== undefined)) throw failure("configuration");

  let version = 0;
  let client: Client | undefined;
  try {
    const migrations = await loadMigrationPlan(stream);
    const endpoint = readDatabaseEndpoint(env, stream === "control" ? "DB_CONTROL_DIRECT_URL" : "DB_TENANT_DIRECT_URL", true);
    const target = new URL(endpoint.connectionString);
    const neon = target.hostname.endsWith(".neon.tech");
    if (neon && action === "apply" && (env.NODE_ENV !== "development" || !env.DB_NEON_DEVELOPMENT_HOST)) {
      throw failure("configuration");
    }
    verifyNeonEndpoint(endpoint, stream, "migration", env.DB_NEON_DEVELOPMENT_HOST);
    const roles = databaseRoles[stream];
    const role = decodeURIComponent(target.username);
    const profile = role === roles.restricted.migrator ? roles.restricted : roles.legacy;
    if (role !== profile.migrator) throw failure("permission");
    client = createDirectClient(endpoint, readDatabaseTuning(env));
    await client.connect();
    const metadata = stream === "control" ? "control_meta" : "tenant_meta";
    const preflight = await client.query<{ allowed: boolean; can_create: boolean }>(
      `select current_user = $1 and session_user = current_user and current_database() = $2
        and not pg_is_in_recovery() and current_setting('transaction_read_only') = 'off'
        and not (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)
        and not exists (select 1 from pg_roles parent where parent.oid <> r.oid
          and pg_has_role(r.oid, parent.oid, 'MEMBER')) as allowed,
        has_database_privilege(current_database(), 'CREATE') as can_create
        from pg_roles r where rolname = current_user`, [role, decodeURIComponent(target.pathname.slice(1))],
    );
    if (!preflight.rows[0]?.allowed || (action === "apply" && !preflight.rows[0].can_create)) throw failure("permission");
    const lock = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(1835102827, $1) as locked", [stream === "control" ? 1 : 2],
    );
    if (!lock.rows[0]?.locked) throw failure("conflict");

    const exists = await client.query<{ present: boolean }>(
      "select to_regclass($1) is not null as present", [`${metadata}.migration_history`],
    );
    const initialized = exists.rows[0]?.present ?? false;
    const applied = initialized ? (await client.query<Omit<Migration, "sql">>(
      `select version, name, checksum from ${metadata}.migration_history order by version`,
    )).rows : [];
    if (initialized && applied.length === 0) throw failure("schema_version");
    for (const [index, row] of applied.entries()) {
      const expected = migrations[index];
      if (!expected || row.version !== expected.version || row.name !== expected.name || row.checksum !== expected.checksum) {
        throw failure("schema_version");
      }
    }
    if (shardId && initialized) await verifyShard(client, shardId);

    if (action === "apply") {
      for (const migration of migrations.slice(applied.length)) {
        version = migration.version;
        await client.query("BEGIN");
        if (migration.version === 1) {
          await client.query(`create schema ${metadata};
            revoke all on schema ${metadata} from public;
            create table ${metadata}.migration_history (
              version integer primary key check (version > 0), name text not null unique,
              checksum text not null, applied_at timestamptz not null default clock_timestamp()
            )`);
        }
        // Preserve version 1 history while resolving its original GRANT recipient for the restricted logins.
        const migrationSql = migration.version === 1
          ? migration.sql.replaceAll(` TO ${roles.legacy.runtime};`, ` TO ${profile.runtime};`)
          : migration.sql;
        await client.query(migrationSql);
        if (shardId && migration.version === 1) {
          await client.query("insert into tenant.shard_identity (shard_id) values ($1::uuid)", [shardId]);
        }
        await client.query(`insert into ${metadata}.migration_history (version, name, checksum) values ($1, $2, $3)`,
          [migration.version, migration.name, migration.checksum]);
        await client.query("COMMIT");
      }
    }
    return migrations.map(({ version, name, checksum }) => ({
      version, name, checksum, status: action === "apply" || version <= applied.length ? "applied" : "pending",
    }));
  } catch (error) {
    // Session close releases the lock and rolls back any uncommitted migration.
    throw new MigrationFailure(version, error);
  } finally {
    await client?.end().catch(() => undefined);
  }
}
