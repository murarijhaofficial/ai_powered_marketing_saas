# Infrastructure blockers

Keep one entry per blocker. Use a stable ID and a status of Open or Resolved. Record the sanitized error exactly as observed. If a preflight stopped before an operation ran, record the observed preflight result. Keep resolved entries with their verification evidence.

F05.2 uses the verified local toolchain and disposable PostgreSQL procedure from B-004 and B-005. Hosted fixture, reader and recovery verification under B-002 and B-003, hosted email delivery, and production release readiness remain open outside F05.2.

## B-001 · Neon development migrators lack CREATE

| Field | Detail |
| --- | --- |
| Blocker ID | B-001 |
| Current task | F02 Neon development migrations, first-shard initialization, and protected-table verification |
| Exact error or observed result | `verify-development` reported `create_schema: false` and `stream_initialized: false` for both migrators. Apply was stopped at preflight. Both migration versions were reported `pending` for each stream. |
| Root cause | `control_migrator` lacked database-level `CREATE` on `marketing_control`. `shard_migrator` lacked it on `marketing_shard_01`. These privileges are required to create the migration-owned schemas. |
| Required external action | The database owner applied the two grants below on the verified Neon `development` branch. |
| Security considerations | Grant only database-level `CREATE` to the named migrator on its own development database. Preserve restricted runtime access and FORCE RLS. Keep direct credentials in the ignored migration environment. |
| Verification steps | `verify-development` confirmed `create_schema: true` for both migrators and continued runtime restrictions. Two initializer runs returned the same active shard ID and endpoint reference. Both migration ledgers reported versions 1 and 2 applied. See the [migration runbook](docs/DATABASE-MIGRATIONS.md) and [F02 progress](PROGRESS.md#2026-12-04--f02-neon-development-initialization). |
| Status | Resolved on 2026-12-04. |

```sql
GRANT CREATE ON DATABASE marketing_control TO control_migrator;
GRANT CREATE ON DATABASE marketing_shard_01 TO shard_migrator;
```

## B-002 · Hosted F02 fixture and reader verification

| Field | Detail |
| --- | --- |
| Blocker ID | B-002 |
| Current task | F02 hosted routing and isolation verification, carried forward in F03.6 |
| Exact error or observed result | The recorded Neon initialization verified unknown-tenant rejection, rollback-only write denial and catalog reader grants. Known-tenant routing, live cross-tenant row visibility and a direct `shard_reader` login have no recorded hosted result. F03.6 ran no hosted probes. |
| Root cause | The hosted checks require an approved synthetic fixture lifecycle and access to the development reader login. The branch has no configured read replica or independent hosted shard primary. |
| Required external action | Authorize the fixture lifecycle and make the restricted reader login available through the approved credential channel. Review and authorize the separate F03 development migration window if running the combined verification. |
| Security considerations | Use only the confirmed Neon development branch and synthetic data. Keep secrets out of Git and logs, preserve restricted grants and FORCE RLS, and clean up fixtures through the approved procedure. |
| Verification steps | Follow the fixture and reader checks in the [F03 development runbook](docs/NEON-F03-MIGRATION.md#verify-and-resume). Keep hosted replica and independent hosted primary verification open until those resources are available and exercised. |
| Status | Open. |

## B-004 · F05.1 pnpm registry access in the local sandbox

| Field | Detail |
| --- | --- |
| Current task | F05.1 local verification |
| Observed failure | Registry requests failed with `EACCES`. The offline frozen install reported `[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION]` because it could not fetch package metadata. |
| Cause | The sandbox blocked registry access needed by pnpm's lockfile policy check. |
| Required external action | None remaining. The approved registry-enabled frozen install ran in the temporary verification checkout. |
| Security considerations | The lockfile changes add two internal workspace links. The resolved third-party dependencies and repository dependency policies are unchanged. Only npm registry access was used for installation. |
| Verification | pnpm verified all 314 lockfile entries and reused all 270 installed packages from the cache. |
| Status | Resolved on 2026-12-05. |

## B-005 · F05.1 Windows PostgreSQL launcher

| Field | Detail |
| --- | --- |
| Current task | F05.1 disposable PostgreSQL verification |
| Observed failure | `pg_ctl: could not create restricted token: error code 87` on startup. |
| Cause | The Windows `pg_ctl start` launcher could not create a restricted process token in this session. |
| Required external action | None. The local `postgres.exe` processes ran directly with explicit loopback listeners. |
| Security considerations | Only the existing disposable test clusters were used. The standby streamed from the loopback primary. |
| Verification | PostgreSQL 17.12 accepted local connections and the standby reported streaming WAL from the primary. |
| Status | Resolved on 2026-12-05. |

## B-003 · Hosted Neon recovery readiness

| Field | Detail |
| --- | --- |
| Blocker ID | B-003 |
| Current task | Hosted F03 upgrade readiness and F12 restore verification |
| Exact error or observed result | The repository has no recorded hosted restore drill, approved recovery point, or measured recovery time. F04.2 used disposable loopback PostgreSQL. |
| Root cause | Hosted recovery access, restore history, and the isolated recovery exercise still require maintainer verification and authorization. |
| Required external action | Confirm recovery access, restore history, retention, and recovery objectives. Authorize and schedule the isolated recovery exercise separately. |
| Security considerations | Preserve role separation and FORCE RLS. Keep recovery credentials outside Git and logs. Use approved isolated resources and obtain separate authorization for spending or hosted changes. |
| Verification steps | Verify the recovery point, ledgers, shard identities, isolation, and representative read and write paths. Record measured data loss and elapsed time in the [disaster recovery runbook](docs/DISASTER-RECOVERY.md). |
| Status | Open. |
