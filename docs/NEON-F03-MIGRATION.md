# F03 Neon development upgrade

This runbook targets the existing active shard in the `marketing-saas` Neon project's `development` branch in AWS `us-east-2`. The control database is `marketing_control` and the tenant database is `marketing_shard_01`. The initialized shard is `9bad9ba0-c6cb-49c4-b451-aa85ad1e132b`, with the primary reference `DB_SHARD_1_PRIMARY_URL`. Obtain separate authorization for this hosted maintenance window and any synthetic fixture writes. Pause development API writes and jobs for the window and resume them after postchecks pass with the approved binary.

## Preflight

1. Use the reviewed F03 commit. Confirm the active branch and direct hostname independently in the Neon Console. Record the current ledger versions, active assignment, recovery point and existing Neon restore history. Confirm recovery access and agree who can pause writes or authorize a restore.
2. In a fresh PowerShell session, load the pooled development runtime URLs via the ignored `apps/api/.env`, and the direct `control_migrator` and `shard_migrator` URLs and confirmed `DB_NEON_DEVELOPMENT_HOST` via the ignored `.env.migrations`. Check that the shell has no inherited overrides for these DB settings. Keep connection values and the apply flag out of command arguments and shared logs.
3. Build and run the following commands from the repository root. Stop on a nonzero exit, endpoint mismatch, unexpected ledger state or invalid role privileges.

```powershell
pnpm.cmd --filter '@marketing/db...' build
$migrationCli = 'packages/db/dist/migrate-cli.js'
$shardId = '9bad9ba0-c6cb-49c4-b451-aa85ad1e132b'
$env:NODE_ENV = 'development'
Remove-Item Env:DB_MIGRATION_APPLY -ErrorAction SilentlyContinue
node $migrationCli plan control
node $migrationCli plan tenant
node --env-file=apps/api/.env --env-file=.env.migrations $migrationCli verify-development
node --env-file=.env.migrations $migrationCli status control
node --env-file=.env.migrations $migrationCli status tenant $shardId
```

Expect both streams initialized, all four expected role and database mappings over TLS, both migrators with schema creation privileges, and restricted runtime roles with neither cross-database CONNECT nor database CREATE, public schema CREATE or TEMP. Starting with the recorded F02 state, versions 1–2 are applied in both streams. Pending control migrations are 3 workspace authorization, 4 authentication, 5 tenant management, 6 invitations and 7 account actions. Pending tenant migration 3 adds provisioning. The runner validates applied names, checksums and the tenant shard UUID. If resuming a known interrupted upgrade, reconcile the recorded ledger and review the still-pending versions before applying.

## Apply after approval

Apply on the direct connections in control-then-tenant order. The first shard already exists and is active, so use the per-stream commands. PostgreSQL commits each migration and its ledger row together. Keep API writes paused across the two streams.

```powershell
$env:DB_MIGRATION_APPLY = '1'
try {
  node --env-file=.env.migrations $migrationCli apply control
  if ($LASTEXITCODE -ne 0) { throw 'Control migration failed. Check status before retrying.' }
  node --env-file=.env.migrations $migrationCli apply tenant $shardId
  if ($LASTEXITCODE -ne 0) { throw 'Tenant migration failed. Check both statuses before retrying.' }
} finally {
  Remove-Item Env:DB_MIGRATION_APPLY -ErrorAction SilentlyContinue
}
```

## Verify and resume

1. Rerun both status commands and `verify-development` from preflight. Expect all control versions 1–7 and tenant versions 1–3 applied, with matching checksums and unchanged shard UUID and directory reference. Check the active registry row and the tenant identity through their respective direct migrator logins. Compare the catalog owners for `control`, `control_meta`, `tenant` and `tenant_meta` against their stream migrator. Confirm `relrowsecurity` and `relforcerowsecurity` for both `tenant.workspaces` and `tenant.workspace_settings`. Confirm that runtime has no direct auth-table access, routine execution is specifically granted, and a runtime login cannot create a schema, public table or temporary table.
2. Run the reviewed API binary with the approved development runtime configuration. Require `GET /health/live` and `GET /health/ready` to return 200. An unauthenticated `GET /v1/organizations` must return 401. Keep hosted email disabled during this exercise.
3. For outstanding F02 checks, use approved disposable fixtures with two distinct organizations, one workspace and one non-sensitive settings marker per organization, and two actors with disjoint memberships. Route a consistent read through `transactionForSession` for each actor's authorized workspace and verify its marker and assignment. Attempt the other workspace with the same actor and require control-primary denial. In a separate pooled shard runtime transaction set only the first organization's and workspace's context, then run an unfiltered SELECT of `tenant.workspace_settings`. Require only the first marker. Commit, reuse the connection without context and require zero rows. Finish by recording fixture IDs and following the approved cleanup procedure.
4. Connect directly to `marketing_shard_01` as `shard_reader` on the confirmed development primary using verified TLS. With `psql -X`, supply host, database and username separately and enter the password at its prompt. Confirm `current_user = session_user = 'shard_reader'`. In an explicit transaction, set local scope to the approved first fixture and require its marker only. Verify `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` and the route check with write-lock mode each deny access. Use rollback to a savepoint between denials and roll back the transaction. Record the direct reader login separately from catalog grant evidence.
5. Record exact command outcomes, sanitized errors and completed checks in the handoff. Resume only the approved development workload. Keep F02's hosted fixture and reader checks open until their evidence exists. A standby test requires an approved hosted replica.

## Failure and recovery

Keep writes paused. Record the failed stream, reported version and error category, then open fresh connections and run status for both streams. A failed SQL transaction rolls back its ledger row. If the commit response was lost, a successful checksum-validated status can show that it committed. Retry only after correcting the cause and confirming the target and pending versions. A control success followed by a tenant failure can resume at the tenant stream after checks. Keep the prior SQL files immutable and correct any applied migration with a reviewed forward migration. If an applied change is unsafe or data is lost, use the approved recovery point to restore to an isolated branch and reconcile post-recovery work before repointing services. [Disaster recovery](DISASTER-RECOVERY.md)
