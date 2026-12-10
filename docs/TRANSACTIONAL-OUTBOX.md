# Transactional outbox operations

## Choose the write path

Use `jobs.enqueue` inside the workspace transaction when the application knows the one job it needs. Use `outbox.record` when the business change emits a durable domain event that has its own contract, availability and dispatch lifecycle. Both paths commit with the business transaction. The F05.2 settings demonstration calls `settings.removeWithEvent` from authorized server code. Supply a stable operation key, a correlation ID, and optional causation ID and availability date. The helper removes the settings only for a new receipt and writes an empty `workspace.settings.removed` version 1 event. Its consumer creates a side-effect-free internal probe. Ordinary settings mutations continue to use their existing paths.

Tenant events live on the tenant primary. The control primary provides trusted routing and live actor authorization. There are no control event producers in this release. Future control-plane consumers need their own persistence and recovery design where the target is on another database. All F05.2 deliveries are local to the source shard.

## Deploy and monitor

Provision the existing F05.1 worker logins before migrations. Apply tenant migration 0005 to each assigned primary in a controlled window. Pause F05.1 workers during the change because they expect tenant version 4. F05.2 workers expect tenant version 5 and control version 8. Start F05.2 workers after the assigned shards are migrated, then enable producers. Inspect grants, assigned shard identities and readiness. If the worker login was created after the migration, apply its explicit grants from the migration as the schema owner. [Migration procedure](DATABASE-MIGRATIONS.md)

From F05.3, apply control through version 9 and tenant through version 6 before starting the worker. Webhook dispatch uses the same outbox revision fence and adds a receipt and binding check. Review the webhook runbook before replaying one of its dead letters. [Webhook operations](WEBHOOKS.md#monitor-and-recover)

F05.4 supersedes those worker versions with control 10 and tenant 7, fresh store-boundary authorization, deferred commit deadlines, bounded shard lanes and dependency-aware retention. Dispatch pauses while local job slots are full. [Current rollout and operations](F05-OPERATIONS.md)

The worker polls up to 10 due events per shard per cycle and shares the F05.1 poll interval, retry settings, health endpoints and shutdown deadline. Snapshots include pending count, dispatchable count, oldest pending age, retained dead letters, retained duplicate submissions and cleanup counts. Pending age includes future-scheduled events. Use `outbox_resolution` statuses and attempt numbers for dispatches, retries, permanent failures and dead letters. The latency is measured from event creation to resolution. A skipped resolution can mean a competing dispatcher committed or holds the row lock. Poll and dispatch errors use sanitized category labels. Investigate persistently growing pending age, repeated route failures, dead letters and absent snapshots. [Worker health and configuration](BACKGROUND-WORKER.md)

## Dispatch and ordering

Dispatchers read due snapshots, authorize with the control primary, then claim an unchanged revision with a short shard row lock. The shard routine rechecks its identity and route, validates the event, creates the job and acknowledges the event in one transaction. A dispatcher that stops before commit leaves a pending event; a dispatcher that loses the commit response finds the old revision stale. There are no persisted dispatcher leases. The worker stops starting another resolution on shutdown and lets in-flight database work finish within its configured grace budget. PostgreSQL rolls back an unfinished transaction if the process dies.

Polling prefers the earliest available event, with creation time and ID as tie-breakers. Schedules, retries and concurrent dispatch can change completion order within a workspace. The settings probe has no ordering dependency. A future event that requires aggregate ordering must introduce a sequence and enforce it at its persist and consume boundaries before registration. Job execution continues to use the F05.1 at-least-once lease protocol.

## Failure, retention and replay

Transient failures use bounded jittered exponential backoff and become dead letters on the eighth recorded attempt. Bad contracts, a revoked actor and a conflicting job key fail permanently. A paused or stale route retries on the original shard while that shard remains assigned to the worker. During a move, pause producers and reconcile pending events before disabling the source route. Automatic dispatch across routing epochs or shards is unsupported. A workspace that cannot pass current write authorization results in a permanent authorization failure. Workspace rows referenced by retained events cannot be physically deleted until the references are removed under the workspace deletion procedure.

Pending events stay durable. Terminal rows are eligible for cleanup after 30 days, in batches of 500. A retained row is the enqueue and dispatch receipt even if the associated job has been pruned. A duplicate source operation within that window returns the original event, and a successfully dispatched event cannot be replayed. The target job uses the event UUID as its key within the queue's organization, workspace and job-type namespace. After event pruning, submitting the source key again can create a new operation.

Only an authorized shard migration owner may inspect rows or replay. Record the approval, operator, event ID, workspace, root cause and desired outcome in a change ticket. Check the current tenant route and actor authorization, review the sanitized failure and fix the cause before replay. Within the 30-day window, call `tenant_outbox.replay(event_uuid, ticket_uuid)` with the approved ticket UUID. This resets a dead letter with a new revision and appends an audit entry in the same transaction. Reuse the ticket UUID on retries. Check the resulting event and job state. Audit records are eligible for cleanup after 90 days. For a permanent failure that is now valid, use a separately approved and authorized producer transaction with a fresh operation key.

F05.2 records actor-initiated events only. A future system event requires an explicitly registered type, a service identity and purpose-specific write authorization. Never put credentials, proofs, provider tokens or settings values in event payloads, logs or tickets.
