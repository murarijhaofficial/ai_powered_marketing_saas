# Database migrations

The two SQL streams live under `packages/db/migrations`. The runner requires contiguous, immutable filenames, checks SHA-256 history and commits each migration with its ledger entry. A direct PostgreSQL connection holds a non-blocking advisory lock per database and stream. Tenant migrations check the target shard UUID. [Neon direct connections](https://neon.com/docs/connect/connection-pooling)

```sh
pnpm db:migrate plan control
pnpm db:migrate plan tenant
pnpm db:migrate status control
pnpm db:migrate status tenant <shard-uuid>
pnpm db:migrate apply control
pnpm db:migrate apply tenant <shard-uuid>
```

Plan reads files offline. Status reports applied and pending versions. Apply requires `DB_MIGRATION_APPLY=1` and the designated migration login. Inject `DB_CONTROL_DIRECT_URL` for the control stream and `DB_TENANT_DIRECT_URL` for each tenant target. Review project, branch, database, role and shard UUID. Apply control first and tenant streams after it. The first tenant apply atomically records the supplied shard identity. Migration runs are independent of API and worker boot.

The F02 binary requires schema version 2. Version 2 removes implicit `PUBLIC` privileges for future objects and grants the restricted shard reader scoped SELECT and route checks. Version 1 retains its original checksums. The runner maps the original version 1 grant recipients to the restricted logins when applying that version as `control_migrator` or `shard_migrator`. Existing local version 1 ledgers remain valid.

F03 adds control migration version 3 for application actors and membership-based workspace authorization. Existing F02 routing accepts control versions 2 and 3, and the new server-side authorization path requires control version 3. The tenant stream remains at version 2. Review and apply control version 3 as a separate release step when enabling the F03 authorization path on a hosted database.

F03.2 adds control version 4 for credentials, sessions, rate limits and authentication audit events. Actor-based authorization requires at least version 3. Authentication and session-based authorization require version 4. Existing actors and memberships are retained.

F03.3 adds control version 5 for tenant management and tenant version 3 for provisioning. Existing organization and workspace rows default to ready. The router accepts control versions 2 through 5 and tenant versions 2 through 3. Management requires control version 5, and provisioning checks each target primary for tenant version 3, shard identity and write availability. Apply both streams to the intended databases before enabling management. [Provisioning and recovery](SECURITY.md#organization-and-workspace-management)

F03.4 adds control version 6 for invitations, membership management and verified-email binding. The router accepts control versions 2 through 6. Invitation and membership endpoints introduced in F03.4 require version 6. The migration clears explicit workspace grants belonging to previously revoked organization memberships, so those grants cannot return on rejoin. Existing credentials start without a recorded verified address. [Invitations and onboarding](SECURITY.md#invitations-and-membership-onboarding)

F03.5 adds control version 7 for verification and password recovery tokens and audit events. The router accepts control versions 2 through 7. The email verification and recovery routes require version 7. Existing credentials, verified addresses and sessions are preserved by the migration. [Email verification and recovery](SECURITY.md#email-verification-and-account-recovery)

F03.6 uses the same control and tenant SQL streams. Use the [F03 Neon development upgrade runbook](NEON-F03-MIGRATION.md) for the existing active development shard.

For the initial Neon development shard, run the following from the repository root after building the database package. Use the direct hostname independently confirmed for the development branch. The initializer verifies all four connections and both migrators' ability to create schemas before applying either stream. It registers the shard as provisioning, applies the tenant stream with the same UUID, verifies both runtime schema checks, and activates the registry entry. Rerunning preserves the shard ID and endpoint reference.

```sh
pnpm --filter @marketing/db... build
node --env-file=apps/api/.env --env-file=.env.migrations packages/db/dist/migrate-cli.js verify-development
DB_MIGRATION_APPLY=1 node --env-file=apps/api/.env --env-file=.env.migrations packages/db/dist/migrate-cli.js initialize-development
```

In PowerShell, set `$env:DB_MIGRATION_APPLY = "1"` immediately before the initializer and run `Remove-Item Env:DB_MIGRATION_APPLY` afterward. Keep the flag and direct URLs out of the API and worker environments.

F05.1 adds control version 8 and tenant version 4. Provision the worker logins before applying these migrations, since the migrations grant worker access only to roles that already exist. The worker requires both new versions. Existing API read and write paths still accept prior supported versions. Queue production requires tenant version 4. Review the [worker grants and migration procedure](BACKGROUND-WORKER.md#database-setup) before a separately authorized rollout.

F05.2 adds tenant version 5. The 12 existing migrations retain their original checksums. Control stays at version 8. The F05.2 worker requires tenant version 5, and existing API paths continue to accept prior supported schemas. Enable the outbox producer only when its shard has version 5. Pause F05.1 workers for the migration and start F05.2 workers afterward. [Outbox rollout](TRANSACTIONAL-OUTBOX.md#deploy-and-monitor)

F05.3 adds control version 9 for provider bindings and tenant version 6 for receipts, receipt status transitions and webhook-aware dispatch. The 13 earlier migrations retain their checksums. Provision the dedicated worker roles before applying either migration. The F05.3 worker requires both new versions, and webhook ingestion checks the relevant version at each database. Follow the control-first procedure and verify every shard ledger and identity before starting the F05.3 worker. Older workers require their original schema versions. On an upgraded database, pause ingress during recovery and resume with a compatible worker after reconciling pending webhook events. [Webhook rollout and recovery](WEBHOOKS.md)

F05.4 adds control `0010_operational_security.sql` and tenant `0007_operational_security.sql`. All 15 previous checksums remain immutable. The worker requires control 10 and tenant 7; shared ingress requires control 10 and webhook receipt writes require tenant 7. Apply control first and every assigned tenant primary afterward, with incompatible workers stopped and ingress paused. Verify restricted grants, ledgers, identity, clock synchronization and readiness before resuming. The new migrations add shared rate accounting, organization suspension, commit-time authorization deadlines, retention dependencies, replay audit and due-work indexes. Review index creation and table locks against hosted data volume before authorizing a rollout. [F05 operations](F05-OPERATIONS.md#release-and-f06-interfaces)

For future changes, explicitly test and release the required runtime version range before migrating a live fleet. Expand additively, backfill in resumable batches, verify every shard, switch readers and writers, and contract after retiring the old callers and establishing a recovery point. Use separately reviewed procedures for destructive changes and statements that require a transaction break.

On failure, retain the stream, version and error category. Re-run status on a new connection before retrying since a lost commit response can leave the migration applied. Transactional failures roll back both SQL and ledger. Correct an applied migration with a new forward migration. For data loss or unsafe changes, pause writes and restore a verified recovery branch, then reconcile later operations. [Disaster recovery](DISASTER-RECOVERY.md)
