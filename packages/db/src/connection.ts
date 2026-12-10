import type { DatabaseEndpoint, readDatabaseTuning } from "@marketing/config";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Client, Pool } from "pg";
import type { ClientConfig } from "pg";
import { databaseError, failure } from "./errors.ts";

export type DatabaseTuning = ReturnType<typeof readDatabaseTuning>;
type PoolSettings = Pick<DatabaseTuning, "DB_POOL_MAX" | "DB_CONNECT_TIMEOUT_MS" |
  "DB_STATEMENT_TIMEOUT_MS" | "DB_IDLE_TIMEOUT_MS">;
const defaults: PoolSettings = {
  DB_POOL_MAX: 5, DB_CONNECT_TIMEOUT_MS: 2_000, DB_STATEMENT_TIMEOUT_MS: 2_000, DB_IDLE_TIMEOUT_MS: 30_000,
};

function driverOptions(endpoint: DatabaseEndpoint, tuning: PoolSettings): ClientConfig {
  return {
    connectionString: endpoint.connectionString,
    ssl: endpoint.tls ? { rejectUnauthorized: true } : false,
    enableChannelBinding: endpoint.enableChannelBinding,
    connectionTimeoutMillis: tuning.DB_CONNECT_TIMEOUT_MS,
    query_timeout: tuning.DB_STATEMENT_TIMEOUT_MS + 1_000,
    statement_timeout: tuning.DB_STATEMENT_TIMEOUT_MS,
  };
}

export function createDirectClient(endpoint: DatabaseEndpoint, tuning: DatabaseTuning) {
  if (new URL(endpoint.connectionString).hostname.toLowerCase().split(".")[0]?.endsWith("-pooler")) throw failure("configuration");
  const client = new Client({ ...driverOptions(endpoint, tuning), statement_timeout: tuning.DB_STATEMENT_TIMEOUT_MS });
  client.on("error", () => { /* Operations report sanitized failures to their caller. */ });
  return client;
}

function createConnection(endpoint: DatabaseEndpoint, tuning: PoolSettings, kind: "primary" | "replica") {
  let pool: Pool | undefined;
  let closing: Promise<void> | undefined;
  let pendingCheck: Promise<boolean> | undefined;
  let lastSaturationLog = -Infinity;
  let rejected = 0;
  const getPool = () => {
    if (closing) throw failure("unavailable");
    if (!pool) {
      pool = new Pool({
        ...driverOptions(endpoint, tuning),
        max: tuning.DB_POOL_MAX,
        idleTimeoutMillis: tuning.DB_IDLE_TIMEOUT_MS,
      });
      pool.on("error", (error) => {
        console.error(JSON.stringify({ event: "database_pool_error", kind, category: databaseError(error).category }));
      });
    }
    return pool;
  };

  async function transaction<T>(readOnly: boolean, run: (db: DatabaseSession) => Promise<T>): Promise<T> {
    if (kind === "replica" && !readOnly) throw failure("read_only");
    const activePool = getPool();
    if (activePool.waitingCount >= tuning.DB_POOL_MAX) {
      rejected++;
      if (performance.now() - lastSaturationLog >= 1000) {
        lastSaturationLog = performance.now();
        console.error(JSON.stringify({ event: "database_pool_saturated", kind, total: activePool.totalCount,
          idle: activePool.idleCount, waiting: activePool.waitingCount, rejected }));
      }
      throw failure("unavailable");
    }
    const client = await activePool.connect();
    let discard = false;
    let began = false;
    const onError = () => { discard = true; };
    client.on("error", onError);
    try {
      await client.query(kind === "replica" ? "BEGIN READ ONLY" : "BEGIN READ WRITE");
      began = true;
      if (readOnly && kind === "primary") await client.query("SET TRANSACTION READ ONLY");
      const db = drizzle(client);
      await db.execute(sql`select set_config('statement_timeout', ${String(tuning.DB_STATEMENT_TIMEOUT_MS)}, true),
        set_config('lock_timeout', ${String(tuning.DB_STATEMENT_TIMEOUT_MS)}, true),
        set_config('idle_in_transaction_session_timeout', ${String(tuning.DB_STATEMENT_TIMEOUT_MS * 2)}, true),
        set_config('search_path', 'pg_catalog', true)`);
      const result = await run(db);
      if ((await client.query("COMMIT")).command !== "COMMIT") throw failure("unexpected");
      return result;
    } catch (error) {
      const classified = databaseError(error);
      discard ||= !began || classified.category === "connection" || classified.category === "timeout";
      if (began && !discard) {
        try {
          await client.query("ROLLBACK");
        } catch {
          discard = true;
        }
      }
      throw error;
    } finally {
      client.removeListener("error", onError);
      client.release(discard);
    }
  }

  return {
    transaction,
    stats: () => ({ total: pool?.totalCount ?? 0, idle: pool?.idleCount ?? 0, waiting: pool?.waitingCount ?? 0, rejected }),
    async replicaHealthy(maxReplayAgeMs: number | undefined) {
      const activePool = getPool();
      if (activePool.waitingCount >= tuning.DB_POOL_MAX) return false;
      const result = await activePool.query<{ read_only: boolean; fresh: boolean }>(
        `select current_setting('transaction_read_only') = 'on' as read_only,
          case when $1::integer is null then true when pg_is_in_recovery() then
            coalesce(extract(epoch from (clock_timestamp() - pg_last_xact_replay_timestamp())) * 1000
              between 0 and $1::integer, false)
          else false end as fresh`, [maxReplayAgeMs ?? null],
      );
      return result.rows[0]?.read_only === true && result.rows[0].fresh;
    },
    check(): Promise<boolean> {
      pendingCheck ??= Promise.resolve().then(async () => {
        const activePool = getPool();
        if (activePool.waitingCount >= tuning.DB_POOL_MAX) return false;
        await drizzle(activePool).execute(sql`select 1`);
        return true;
      })
        .catch(() => false)
        .finally(() => { pendingCheck = undefined; });
      return pendingCheck;
    },
    close() {
      closing ??= pool?.end() ?? Promise.resolve();
      return closing;
    },
  };
}

export type DatabaseSession = NodePgDatabase;
export type DatabaseConnection = ReturnType<typeof createConnection>;

export function createPrimaryConnection(endpoint: DatabaseEndpoint, tuning: PoolSettings = defaults) {
  return createConnection(endpoint, tuning, "primary");
}

export function createReplicaConnection(endpoint: DatabaseEndpoint, tuning: PoolSettings = defaults) {
  return createConnection(endpoint, tuning, "replica");
}

export function createDatabase(endpoint: DatabaseEndpoint, tuning?: PoolSettings) {
  const connection = createPrimaryConnection(endpoint, tuning);
  return { check: connection.check, close: connection.close, poolMetrics: () => ({ primary: connection.stats() }) };
}
