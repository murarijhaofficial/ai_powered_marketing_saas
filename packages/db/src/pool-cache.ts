import type { DatabaseConnection } from "./connection.ts";
import { failure } from "./errors.ts";

export function createPoolCache(capacity: number) {
  const pools = new Map<string, { connection: DatabaseConnection; users: number }>();
  let eviction: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  async function acquire(key: string, create: () => DatabaseConnection): Promise<{
    connection: DatabaseConnection; release(): void;
  }> {
    if (closing) throw failure("unavailable");
    if (eviction) {
      await eviction;
      return acquire(key, create);
    }
    let entry = pools.get(key);
    if (!entry && pools.size === capacity) {
      const idle = [...pools].find(([, value]) => value.users === 0);
      if (!idle) throw failure("unavailable");
      const [idleKey, idleEntry] = idle;
      pools.delete(idleKey);
      eviction = idleEntry.connection.close().finally(() => { eviction = undefined; });
      await eviction;
      return acquire(key, create);
    }
    entry ??= { connection: create(), users: 0 };
    pools.delete(key);
    pools.set(key, entry);
    entry.users++;
    const leased = entry;
    return {
      connection: leased.connection,
      release() { leased.users--; },
    };
  }

  return {
    stats() {
      const entries = [...pools.values()];
      return { pools: entries.length, users: entries.reduce((total, entry) => total + entry.users, 0),
        connections: entries.reduce((total, entry) => total + entry.connection.stats().total, 0),
        waiting: entries.reduce((total, entry) => total + entry.connection.stats().waiting, 0) };
    },
    async use<T>(key: string, create: () => DatabaseConnection, run: (connection: DatabaseConnection) => Promise<T>) {
      const lease = await acquire(key, create);
      try {
        return await run(lease.connection);
      } finally {
        lease.release();
      }
    },
    close() {
      closing ??= Promise.all([
        eviction,
        ...[...pools.values()].map(({ connection }) => connection.close()),
      ]).then(() => { pools.clear(); });
      return closing;
    },
  };
}
