# Architecture decisions
Modular monolith, separate worker process. apps/web, apps/api, apps/worker; packages/db, contracts, auth, policy, integrations, jobs, ai, ui. REST /v1 with OpenAPI, Zod, structured errors and request IDs. Domain services shared by REST and future MCP tools. No database access from browser. PostgreSQL persists the job queue on each tenant primary. Transactional outbox for domain events; at-least-once delivery with idempotent consumers. Persist webhook before acknowledgement; reconcile ambiguous external writes before retry. Store UTC timestamps and user timezone. Object storage via signed URLs; ephemeral Render disk only for temporary processing.

## Database
Directory-based organization sharding. Control plane stores identity, organization memberships, shard directory and billing. Tenant shard stores workspace domain data. Initially one physical Neon project with logical separation; second shard optional. Router resolves authenticated organization to an allowlisted shard configuration, never accepts arbitrary connection strings. One writer per shard; optional read-only Neon compute. Explicit consistency mode; authorization, mutations, jobs and read-after-write always use primary. Replica fallback for eligible reads only with bounded concurrency. Pooled connections for normal queries, direct for migrations and session-dependent operations. Bound total pools per process and across instances. Use tenant-scoped composite keys and foreign keys, RLS with transaction-local tenant context, non-owner runtime roles without BYPASSRLS; test pool reuse. No cross-shard foreign keys or transactions. Use sagas/outbox for cross-plane changes. Globally unique IDs. Time partition high-volume events only when measured need exists. Migrations versioned per shard, expand/contract, serialized and tested. Shard move: provision target, copy, validate counts/checksums, quiesce writes/jobs, catch up, atomically switch directory epoch, fence old writer, verify and retain rollback plan; no blind dual writes. Test with two independent local databases before claiming shard support.

## Deployment

The web shell calls the Express API directly with a credentialed browser request. Set the web server's `API_ORIGIN` to the API's exact origin and the API's `AUTH_ORIGIN` to the web server's exact origin. Use HTTPS origins on the same site for hosted sessions, and use the same loopback hostname on both ports for local testing. The shell allows the configured API origin through its Content Security Policy and restores workspace selection through `/v1/workspace-context`. Express authorizes and persists every switch on the current session.

Vercel commercial plan for production; Render always-on API and worker; Neon primary, optional replica. Separate dev/staging/prod credentials and data. Render blueprint and Vercel config only after build verified. No production migration on every instance boot. Use controlled migration job. Health/readiness endpoints, graceful shutdown, structured logs, queue lag, DB latency, replica errors, alerts, backups and restore drills.

## Background jobs

Each tenant primary holds its workspace queue. Authorized server code enqueues or cancels jobs inside the existing workspace write transaction. The independent worker reads active and draining shard references from the control primary, resolves them through its environment allowlist, and verifies each shard's identity and schema before using it. Workers claim due jobs with PostgreSQL row locks and execute the handler outside the claim transaction. Leases provide at-least-once execution. The internal and synthetic webhook handlers are side-effect-free probes. See [background worker operations](BACKGROUND-WORKER.md).

F05.2 records workspace domain events in the same tenant-primary transaction as their business changes. The worker authorizes a due event on the control primary, then uses a revision check and row lock to enqueue its job and acknowledge it in one tenant transaction. Direct transactional enqueue remains the path for write operations with a single known job. [Transactional outbox](TRANSACTIONAL-OUTBOX.md)

## Webhooks

Express verifies a provider-specific signature on the received bytes before parsing. A control-primary binding maps the verified provider account and resource to the workspace and processing actor. The tenant-primary transaction records a receipt and its outbox event together. The API sends `202` after commit. A retry uses the same provider event ID and body, while the worker uses the receipt ID as the downstream job key. Both outbox dispatch and job execution recheck the binding and route. [Webhook operations](WEBHOOKS.md)

F05.4 shares verified ingress rate accounting on the control primary. Organization suspension and fresh decisions gate tenant work; deferred tenant triggers bound decisions to two seconds through commit processing. Polling lanes, shard cooldown, finite database deadlines and bounded pool admission isolate shard failures. Retention preserves active dependencies and audited replay keeps operation identity. Control and tenant transactions remain independent, so revocation races within that short deadline are explicit. [Operational guarantees and release gates](F05-OPERATIONS.md)

## References
https://neon.com/docs/introduction/read-replicas
https://neon.com/docs/connect/connection-pooling
https://render.com/docs/free
https://render.com/docs/background-workers
https://vercel.com/docs/plans/hobby
