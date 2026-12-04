# Database architecture

The Neon development branch has one primary compute serving separate control and tenant databases. The `control` schema holds global organization and workspace IDs, the shard directory, lifecycle and versioned tenant assignments. The `tenant` schema holds workspace data. The streams have independent migration ledgers. Each additional writable shard has a stable UUID and a primary that can reside on a separate Neon project.

A server-side service supplies an authorized context to `createTenantRouter`. Each transaction consults the control primary, checks shard identity, assignment version and workspace registration, and exposes repositories scoped to that workspace. F02 adds no tenant HTTP route.

| Access mode | Endpoint | Examples |
| --- | --- | --- |
| `WRITE` | Shard primary | Approvals, OAuth credential changes, jobs and domain mutations |
| `CONSISTENT_READ` | Shard primary in a read-only transaction | Authentication, authorization, membership and immediate read-after-write |
| `EVENTUAL_READ` | Healthy read-only replica, or primary according to policy | Reports that tolerate staleness |

Callbacks are pinned to one connection. Nested router transactions are rejected. Use a reconciled workflow for cross-plane changes. Future durable jobs and outbox events are covered by F05.

Each process has one directory pool and at most `DB_SHARD_POOL_CACHE_MAX` shard endpoint pools. Each pool has at most `DB_POOL_MAX` connections and a bound on queued checkouts. Budget `(1 + DB_SHARD_POOL_CACHE_MAX) × DB_POOL_MAX` client connections per process, multiplied by peak instances, and reserve room for rolling deploys and operations. Each used replica can consume a cache slot.

Replica probes run on demand and cache health briefly. `DB_REPLICA_MAX_REPLAY_AGE_MS` uses PostgreSQL's last replayed transaction timestamp where available. A quiet primary can make that age grow. A missing signal disqualifies the replica when the limit is enabled. Neon replicas use shared storage and are eventually consistent. Leave the replay-age limit unset until validated for the endpoint. [Neon read replicas](https://neon.com/docs/introduction/read-replicas)

Safe setup reads have bounded jittered retries. A callback is called once, so a failed or ambiguous write must be reconciled at the service layer. Pool failures emit sanitized categories. API readiness checks the directory and its schema version when F02 configuration is enabled. Shard and replica dependencies are checked on use. The API drains HTTP before closing its router. When the worker gains a database consumer, drain jobs before closing its router. Before live rollout, monitor database latency, timeouts, saturation, fallback rates and migration status.
