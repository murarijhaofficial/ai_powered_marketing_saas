import type { DatabaseConnection, DatabaseTuning } from "./connection.ts";

export function createReplicaHealth(tuning: DatabaseTuning) {
  const probes = new WeakMap<DatabaseConnection, { until: number; result: Promise<boolean> }>();
  return {
    healthy(connection: DatabaseConnection) {
      const probe = probes.get(connection);
      if (probe && Date.now() < probe.until) return probe.result;
      // Keep one in-flight probe per pool. Start its cooldown when it completes.
      const entry = { until: Infinity, result: connection.replicaHealthy(tuning.DB_REPLICA_MAX_REPLAY_AGE_MS) };
      entry.result = entry.result.catch(() => false).finally(() => {
        entry.until = Date.now() + tuning.DB_REPLICA_PROBE_INTERVAL_MS;
      });
      probes.set(connection, entry);
      return entry.result;
    },
    failed(connection: DatabaseConnection) {
      probes.set(connection, {
        until: Date.now() + tuning.DB_REPLICA_PROBE_INTERVAL_MS,
        result: Promise.resolve(false),
      });
    },
  };
}
