# Webhook operations

F05.3 implements signed ingress, tenant-primary receipts and background processing through the durable outbox. The synthetic provider is available for explicitly configured tests. Its handler can succeed, retry or fail permanently without touching provider APIs or business records.

## Start a local test

1. Use disposable loopback PostgreSQL. Create the restricted control runtime, tenant runtime, directory worker and shard worker logins before migrating. Apply control through version 9 and each tenant primary through version 6. Verify the ledgers, shard identities, active assignments and login grants. [Migration procedure](DATABASE-MIGRATIONS.md) · [Worker database setup](BACKGROUND-WORKER.md#database-setup)
2. Give the API and worker their respective database URLs and shard reference allowlists. Use a synthetic workspace and a dedicated fixture actor with workspace write permission and no login credentials. As the control schema owner, insert a binding into `webhook_directory.bindings` with the provider `synthetic`, the agreed `account_ref` and `resource_ref`, and the workspace's `organization_id`, `workspace_id` and `actor_id`. Keep account and resource references unique to the fixture. Configure tenant IDs only through the binding and directory.
3. Start the compiled API with `NODE_ENV=test` and inject an ephemeral 32-byte `WEBHOOK_SYNTHETIC_SECRET` encoded as 64 lowercase hexadecimal characters. Start the compiled worker separately using its restricted logins. Check each process's `/health/ready`. The API rejects synthetic secret configuration in development and production. With the secret absent, requests to the synthetic route return `404`.
4. Send fixtures with the signing helper in `tests/webhook-fixture.mjs`. The PostgreSQL integration suite sets up and removes all fixtures and checks the compiled API and independent workers. Keep the key in process memory or the approved test credential channel.

## Request format

Send `POST /v1/webhooks/synthetic` with uncompressed UTF-8 `application/json` up to 4,096 bytes. The JSON object has exactly `account`, `resource`, `eventId`, `type`, `version`, `result` and `delayMs`. Identifiers contain 1 to 80 ASCII letters, digits, underscores or hyphens. Use `synthetic.probe`, version `1`, a result of `success`, `retry` or `permanent`, and an integer delay from 0 to 30,000 milliseconds.

Set `X-Webhook-Timestamp` to Unix time in seconds and `X-Webhook-Signature` to lowercase hex HMAC-SHA-256 using the decoded key. Sign the UTF-8 prefix `synthetic:POST:<timestamp>:` followed by the exact transmitted body. For the optional `GET ?challenge=<identifier>` check, sign `synthetic:GET:<timestamp>:` followed by the decoded challenge. A valid GET echoes the challenge as plain text and writes no receipt. Clock skew greater than five minutes in either direction is rejected.

| Status | Meaning and handling |
| --- | --- |
| `202` | A valid delivery committed, or an identical delivery already has a committed receipt. Processing continues independently. |
| `400`, `405`, `413`, `415` | Correct the schema, method, size or content headers before retrying. |
| `401` | Verify the signing input, key selection and clocks. |
| `404` | Check adapter enablement, the binding, actor permission and revocation. |
| `409` | A retained receipt has the same event ID for the bound resource and a different body digest. Preserve the original delivery and reconcile with the sender. |
| `408`, `429`, `503` | Retry with backoff and honor `Retry-After` when present. A response can be lost after commit. |

Preserve the exact body and event ID for retries. Sign with a fresh timestamp when needed. The API applies 60 requests per minute per provider and source address, 32 concurrent POST operations, and a five-second request deadline per process. The source limiter groups IPv6 by /64. When a trusted proxy is configured, accept forwarding headers only through that proxy. A future public rollout needs aggregate ingress limits and traffic monitoring.

## Monitor and recover

- Search the API's `webhook_ingress` by the response request ID. It reports the registered provider, ingress outcome and elapsed time. Watch signature failures, conflicts, unmapped events, throttled responses and service errors. Worker events `webhook_dispatch` and `webhook_job_settled` link to the durable receipt ID. `webhook_snapshot` reports unsettled receipt count, oldest age, dead letters and pruning by shard. Correlate sustained lag with worker readiness, queue and outbox snapshots and the current shard assignment. Exclude signing headers, keys, raw bodies, digests, resource identifiers and SQL parameters from routine logging.
- For unavailable ingress, check the control primary and binding first, then the workspace's assigned primary, its identity and route epoch. Resolve a temporary outage before resending the same event. Stop fixture delivery before replacing an API key. Resume with a new signature and the original event IDs and bytes. To disable a binding, set `revoked_at` once as the control schema owner. A revoked provider/account/resource tuple remains reserved. Use a new fixture resource for a new binding.
- Receipts move through pending, queued, running and retrying to succeeded, failed, cancelled or dead-lettered. Dispatch retries up to eight recorded attempts. The worker uses a five-attempt budget for webhook jobs. Expired leases are recovered by a replacement worker. Keep the route, actor and binding valid while processing outstanding work.
- Inspect a failed receipt by its internal ID using the tenant schema owner with approved access. Check status, failure code, job or outbox state and current authorization. For an outbox dead letter, repair the cause and use the existing schema-owner `tenant_outbox.replay(event_id, ticket_id)` within its 30-day retention window. Replay retains the original event ID and creates an audit row. An already dispatched event is ineligible. A job dead letter requires reconciliation and a separately authorized new operation. Resending a retained webhook preserves its original result and job identity. [Outbox replay](TRANSACTIONAL-OUTBOX.md) · [Worker failure handling](BACKGROUND-WORKER.md)
- The worker prunes terminal receipts 30 days after settlement in batches of up to 500. Receipt retention bounds ingress deduplication. An event delivered again after its receipt has been pruned can create new work. Review retention and idempotency before adding any handler with external side effects.
