# Background worker operations

## Database setup

Use separate login credentials for `control_job_worker` on the control database and `shard_job_worker` on each assigned tenant primary. Grant CONNECT only to the intended databases and revoke PUBLIC CONNECT and TEMP where required by the existing database setup. Both logins require no role memberships, database CREATE, TEMP, schema creation, superuser, replication or BYPASSRLS. Keep API runtime, reader and migration credentials out of the worker environment.

Create the logins before the controlled migration run. Apply control version 8, then tenant version 4 to each assigned shard with its recorded UUID. The new migrations grant only queue routine execution, schema usage and SELECT on the ledger's `version` column. If a login was absent when the version applied, use the exact GRANT statements in the corresponding migration as the schema owner and verify them with the worker login. Reapplying the migration runner checks the ledger and performs no SQL for an applied version. Use separate injected migration credentials and the existing [migration procedure](DATABASE-MIGRATIONS.md).

## Run and monitor

Build with `pnpm --filter @marketing/worker... build` and run with `pnpm --filter @marketing/worker start`. Use the [worker environment template](../apps/worker/.env.example). `WORKER_DIRECTORY_URL` points to the control primary. List only tenant primary reference names in `DB_SHARD_ENDPOINT_REFS` and inject worker-role URLs under those names. Match the reference names to the control registry. Production requires queue settings. A development worker with no endpoints serves liveness only. Leave health bound to loopback unless the health checker requires another interface.

`GET /health/live` checks the HTTP process. `GET /health/ready` reports whether the worker has recently polled the directory and passed its assigned shard checks. Monitor readiness together with queue snapshots and poll, heartbeat and settlement errors. Snapshots include shard ID, pending count, oldest pending age, dead-letter count and pruned count. A future schedule can contribute to pending age. Heartbeats query both the control primary and the tenant primary. Keep connection, pool wait and statement timeouts comfortably inside the lease budget and size both pools for concurrent claims, heartbeats and settlements. Allow the configured shutdown grace period plus one second before terminating the process.

## Job lifecycle

In an authorized workspace write transaction, pass a registered type and version, validated payload, stable idempotency key and correlation ID to `jobs.enqueue`. An identical retry by the original actor returns the same job ID, even after completion while the row is retained. Payload, schedule, priority and maximum attempts are part of the idempotency comparison. The first stored correlation ID is retained. A workspace editor with write access can request cancellation with `jobs.cancel`. Queued and retrying jobs cancel immediately. A running job observes cancellation on its next renewal or settlement, and an expired cancelled lease recovers as cancelled.

Claims prefer higher priority among due jobs, then earlier run time. Each claim consumes an attempt, including claims lost to a crash. Transient failure and expired leases reschedule with bounded, jittered exponential backoff. Exhaustion produces a dead-lettered row. Permanent failures become failed immediately. The worker stops claiming when it receives a shutdown signal and keeps renewing active work while it drains. On the grace deadline it aborts cooperative handlers and leaves unsettled leases to expire.

Use a schema-owner session for authorized investigation. Inspect the job ID, status, attempt count, failure code and timestamps before deciding whether to submit a new job. Dead letters retain metadata and payload for 30 days. Other terminal rows are eligible for removal after seven days. Retention runs in bounded batches, and pruning also ends the idempotency window. A new submission after pruning can execute again.

Handlers must respect their abort signal and treat execution as at least once. Build downstream idempotency around the durable job ID or domain operation key before introducing external side effects. Before a shard move, pause enqueueing and drain or reconcile the queue. Jobs are pinned to their original routing epoch, with no automatic cross-shard transfer. This foundation includes the internal probe only. Outbox publishing and webhook ingress are outside F05.1.
