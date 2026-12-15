# Infrastructure blockers

## B-013 · Interrupted F06.4-E PostgreSQL fixture

| Field | Detail |
| --- | --- |
| Task | [F06.4-E acceptance resumption](PROGRESS.md#2026-12-15--f064-e-resumed-local-acceptance) |
| Observed failure | Saved PostgreSQL TAP stops after a passing F06.2-B credential subtest and omits the closing plan and totals. The retry against the same test root exits 1 with PostgreSQL `42710`, `role "control_migrator" already exists` and `role "shard_migrator" already exists`. Retry evidence is in `U:/marketing-saas-test-env/logs/full-6755fbcf96ea4fd083ca796e21b9b4e3/postgres.log`. |
| Original interruption | At 16:51:45 IST (11:21:45 GMT in the server logs), the primary logged 60 forcibly closed client sessions and the standby logged one. Both servers subsequently received fast shutdown requests and shut down cleanly. The initiating event and original client exit status remain unknown. |
| Retry failure | Fixture roles left behind in the original disposable cluster caused the duplicate-role errors on the same-root retry. Full PostgreSQL acceptance recovered on a fresh private primary and physical standby. |
| Required external action | None. Retain the interrupted fixture and use a fresh private disposable primary and standby if the suite is interrupted again. |
| Security constraints | Use the pinned local tools, disposable loopback clusters and physical standby. Keep process exit, TAP and security assertions intact. |
| Verification | Fresh fixture passed the full sequential PostgreSQL suite **84/84** with streaming, then production build and smoke. Both servers stopped cleanly and both PID files were absent. |
| Status | Resolved for local acceptance. The original interruption trigger remains undetermined. |

## B-012 · Meta web OAuth compatibility decision

| Field | Detail |
| --- | --- |
| Task | F06.4-B |
| Observed mismatch | The accepted OAuth flow uses S256 and validates a provider-supplied callback `iss`. Meta’s selected manual web contract documents a code and state callback and an app-secret GET exchange. Support for S256 and callback `iss` is unverified. The existing pending-intent schema also requires an encrypted verifier envelope. |
| Required external action | Obtain current evidence for S256 and provider-supplied callback issuer support in the selected flow, then obtain independent live security review. Confirm current Meta policy, Dashboard requirements and applicable app approvals. |
| Security constraints | The maintainer approved isolated fixture work on 2026-12-15 under [D-029](DECISIONS.md#d-029--allow-only-an-isolated-meta-oauth-fixture). Require S256 and a matching issuer supplied by the provider. Keep live Meta authorization, exchange and activation disabled. Production configuration cannot enable fixture transport. Preserve all 22 migrations. |
| Verification | Verify local fixture isolation, production denial, issuer and S256 validation, replay and downgrade rejection. For the independent live review, use [RFC 9700 §§2.1, 2.1.1, 4.4.2 and 4.5](docs/F06.2-HANDOFF.md#f064-b-compatibility-decision). |
| Status | Open as the live compatibility gate. Fixture work may proceed. |

## B-011 · Sandbox process inspection for disposable PostgreSQL

| Field | Detail |
| --- | --- |
| Task | F06.2-D focused local verification |
| Observed failure | DEV-01 `Stop` returned `Access denied` during Windows process inspection. The escalated shell could not read the private disposable test directory marker. |
| Cause | The sandbox restricted process inspection. The alternate shell lacked access to the private fixture directory. |
| Required external action | None for this run. |
| Security constraints | Limit shutdown to the verified disposable loopback primary on port 55481. Use the private fixture secret file to verify its data directory and role before shutdown. |
| Verification | DEV-01 `database-health` verified the focused loopback primary. Pinned `pg_ctl stop -m fast -w` succeeded, `pg_ctl status` reported `no server running`, and the PID file and server log confirmed shutdown. At full acceptance both stop logs recorded success, both server logs recorded shutdown and both PID files were absent. |
| Status | Resolved for the focused and full local fixtures. Hosted verification remains tracked under B-002 and B-003. [Final checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f062-final-local-acceptance) |

F06.3-A encountered `Test-Path : Access is denied` on the existing private fixture marker and `Get-CimInstance : Access denied` (HRESULT `0x80041003`) during inspection. It reused the permanent tools with a new private disposable directory and verified the loopback server's configured directory and role with the existing database health check after validating the PID file and executable. No external action is required for that run. [F06.3-A checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f063-a-oauth-transaction-state)

F06.3-B reproduced the CIM restriction and used the same recovery with a fresh private fixture and the permanent tools. DEV-01 database health verified the primary, focused PostgreSQL tests passed and fast shutdown removed the PID file. No external action is required for this run. [F06.3-B checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f063-b-synthetic-oauth)

F06.3-D could not read the shared fixture directory (`Get-ChildItem : Access to the path 'U:\marketing-saas-test-env' is denied`) and reproduced the CIM access denial. A fresh private fixture used pinned tools copied from the existing installation. The in-memory recovery retained the PID and executable checks, and DEV-01 database health verified the loopback primary and data directory. Fast shutdown succeeded after both runs and the PID file was absent. [F06.3-D checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f063-d-security-review-and-acceptance-preparation)

F06.3 final review reproduced `Get-ChildItem : Access is denied` in the restricted shell. Read-only access in the approved shell recovered the named full-run evidence without changing fixture permissions. Both stop logs recorded success, both server logs recorded shutdown and both PID files were absent. B-011 remains resolved for local acceptance. Hosted fixture and reader verification and hosted recovery remain open under [B-002](#b-002--hosted-f02-fixture-and-reader-verification) and [B-003](#b-003--hosted-neon-recovery-readiness). [F06.3 final checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f063-final-local-acceptance)

F06.4-B reproduced `Get-CimInstance : Access denied` (HRESULT `0x80041003`). The in-memory recovery retained PID and executable checks and verified the disposable loopback primary role and data directory through DEV-01 database health. Focused PostgreSQL tests passed, fast shutdown succeeded and the PID file was absent. B-011 is resolved for this run. [F06.4-B checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-b-restricted-meta-oauth-fixture)

F06.4-C reproduced `Get-CimInstance : Access denied` (HRESULT `0x80041003`) before PostgreSQL verification. The in-memory recovery verified the disposable primary by PID, executable, role and data directory. The focused run and fast shutdown passed, and the PID file was absent. B-011 is resolved for this run. [F06.4-C checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-c-fixture-discovery)

F06.4-D reproduced `Get-CimInstance : Access denied` (HRESULT `0x80041003`). The DEV-01 recovery used the PID, executable and database health checks for the expected loopback role and data directory. Both focused PostgreSQL runs and fast shutdown passed, and the primary PID file was absent. B-011 is resolved for this run. [F06.4-D checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-d-fixture-persistence-and-activation)

F06.4-E reproduced `Access denied` during DEV-01 process inspection. The in-memory recovery retained PID and executable checks and verified the disposable loopback role and data directory. The focused PostgreSQL OAuth suite and fast shutdown passed, and both PID files were absent. B-011 is resolved for this run. [F06.4-E checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-e-security-review-and-acceptance-preparation)

## B-010 · Windows PowerShell full-run test summary decoding

| Field | Detail |
| --- | --- |
| Current task | F06.1-C local acceptance |
| Observed failure | `full-cb61655808fa4962b38a1bd23aa691d3/unit.log` recorded `Γä╣ tests 29`, `Γä╣ pass 29`, `Γä╣ fail 0`, `Γä╣ skipped 0` and `Γä╣ cancelled 0`. The full runner produced no later stage logs. |
| Cause | Windows PowerShell decoded the UTF-8 Node summary from the pnpm subprocess with the console code page. The DEV-01 summary gate recognizes `ℹ` or TAP `#`, so it did not recognize the garbled prefix. |
| Required external action | None. DEV-01.1 uses TAP and scopes UTF-8 native output decoding to the logged command. |
| Security constraints | Keep the required count and skip checks, offline build settings and disposable loopback database boundaries. Keep local fixture credentials out of evidence. |
| Verification | F06.1-C reused the original 29 passing tests after matching all 15 snapshot paths. DEV-01.1 verified the pinned unit suite 29/29, named Focused run 1/1 and all 17 reporter regression checks, including under Windows PowerShell code page 437. See the [checkpoint](F06.1-CHECKPOINT.md). |
| Status | Resolved in DEV-01.1. The workflow restores the caller's console encoding automatically. |

## B-009 · F06.1-B interrupted temporary verification tools

| Field | Detail |
| --- | --- |
| Current task | F06.1-B focused local verification |
| Observed failure | Recorded Node/pnpm/PostgreSQL executable paths were absent. `pg_ctl status` reported `no server running`; the old cluster directory lacked required subdirectories including `pg_notify`. Pnpm's default pre-run repair aborted with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`. |
| Cause | Temporary tool/cluster contents were incomplete after interruption; dependencies remained linked. Pnpm reported that the `enableGlobalVirtualStore` setting differed from the preserved workspace metadata. |
| Required external action | None. Recovered exact cached archives after SHA-512 verification; used the preserved dependencies with process-local `pnpm_config_verify_deps_before_run=warn`. Initialized a separate disposable cluster and preserved the old one. |
| Security constraints | No downloads, dependency reinstall, application environment files, hosted database, TLS/integrity changes or old-cluster deletion. Only `127.0.0.1:55479` is used. |
| Verification | Node 24.23.0, pnpm 11.7.0 and PostgreSQL 17.12 reported their pinned versions. Typecheck, lint, 29 unit and 19 HTTP integration tests passed. Fresh local database connections and the 10/7-to-11/8 migration upgrade ran successfully. Source defects found by focused tests are tracked separately in the checkpoint. |
| Status | Resolved on 2026-12-11; recurrence resolved on 2026-12-12 as below. |

2026-12-12 recurrence: recorded binaries were absent again; preserved PostgreSQL log reported `could not open directory` for its timezone/timezonesets paths and `No such file or directory`. Restricted and elevated process inventories found no remaining Node/PostgreSQL processes. Re-extracted the same three SHA-512-verified cached archives into `%TEMP%/f061-verification-20261212`; initialized a separate loopback cluster without modifying old data. Dependencies and all prior logs preserved. Sequential PostgreSQL verification passed 33 entries, zero failures, one existing standby skip. No external action required; retain the durable Documents recovery snapshot because temporary directories have disappeared twice.

2026-12-14 durable resolution under [DEV-01](PROGRESS.md#current-checkpoint--dev-01). Reused the three cached archives in `U:/marketing-saas-tools`, verified all pinned versions and 32 dependency links, and exercised startup, streaming, restart and shutdown in `U:/marketing-saas-test-env`. No external action is needed. Use the [Windows workflow](docs/LOCAL-DEVELOPMENT.md) to verify or recover the pins if their persistent installation moves.


Keep one entry per blocker. Use a stable ID and a status of Open or Resolved. Record the sanitized error exactly as observed. If a preflight stopped before an operation ran, record the observed preflight result. Keep resolved entries with their verification evidence.

F05.4 uses the recovered pinned toolchain and fresh disposable loopback PostgreSQL procedure. Recovery follows B-005, B-006 and B-007. Hosted fixture, reader and recovery verification under B-002 and B-003, hosted email delivery, and production release readiness remain open. No hosted connection is needed for F05.4 local verification.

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

## B-006 · F05.3 interrupted toolchain and dependency links

| Field | Detail |
| --- | --- |
| Current task | F05.3 local verification |
| Observed failure | The default Node was 24.16.0. npm reported `ENOTCACHED` for package metadata and `EPERM: operation not permitted, mkdtemp` for the read-only npm cache. A pnpm install attempt against a different store reported `[ERR_SQLITE_ERROR] unable to open database file`. The recovered modules tree passed an incremental install but ESLint reported `Cannot find module 'debug'`. |
| Cause | The pinned Node tarball and verified pnpm store remained available. The default cache was read-only and the interrupted Windows modules tree lacked dependency links. |
| Required external action | None. Recover Node from its integrity-checked npm cache entry and create a clean verification modules tree with the workspace's pnpm pin and the original verified store. |
| Security considerations | Preserve the frozen lockfile and package integrity, verified supply-chain policy cache and TLS settings. Use only the tracked files and scoped untracked source in the verification checkout. |
| Verification | Node 24.23.0 and pnpm 11.7.0 ran `install --offline --frozen-lockfile` against a clean temporary tree. pnpm confirmed cached policy verification and reused all 270 packages without downloading. |
| Status | Resolved on 2026-12-06. |

F05.4 recurrence on 2026-12-10: the recovered modules tree passed incremental install but compilation reported `TS2339: Property 'body' does not exist on type 'Request<...>'` and widespread missing Express types. A fresh temporary verification tree completed an offline frozen install using pnpm 11.7.0 and all 270 cached packages with zero downloads; its build passed. Source files were copied explicitly and hash-checked. The existing tree was preserved. B-006 remains resolved.

## B-007 · F05.3 interrupted PostgreSQL cluster

| Field | Detail |
| --- | --- |
| Current task | F05.3 disposable PostgreSQL verification |
| Observed failure | The interrupted cluster had no running process. Direct startup reported `FATAL:  could not open directory "pg_notify": No such file or directory`. |
| Cause | A required directory was missing in the recovered temporary cluster. |
| Required external action | None. Initialize a fresh disposable PostgreSQL 17.12 cluster and start the primary and standby directly on loopback. |
| Security considerations | Use isolated fixture databases and restricted roles on the loopback cluster. Keep application and hosted database credentials out of the test environment. |
| Verification | The new primary accepted local connections and the standby reported streaming WAL from it. |
| Status | Resolved on 2026-12-06. |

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

## B-008 · F05.4 concurrent Node test process allocation failure

| Field | Detail |
| --- | --- |
| Current task | F05.4 final local verification |
| Exact observed failure | `FATAL ERROR: Committing semi space failed. Allocation failed - JavaScript heap out of memory` in the onboarding HTTP test process. Unit tests passed 25/25; HTTP reported 18 passed and one test-file process failure, zero skips. |
| Cause | Node failed to commit young-generation heap memory while the HTTP test files ran concurrently. The log showed about 114 MB of heap capacity in the failed process; the precise Windows allocation constraint is not established. No application assertion failed in that process. |
| Required action | None remaining. The complete test command was rerun with `NODE_OPTIONS=--max-semi-space-size=4` to reduce concurrent young-generation memory demand, preserving all tests and package scripts. No external service or credential was needed. |
| Security constraints | Keep the pinned Node/pnpm versions and frozen dependency tree; do not skip tests, change assertions or load application environment files. |
| Verification | Complete unchanged `pnpm test` passed 25 unit and 19 HTTP integration tests with `NODE_OPTIONS=--max-semi-space-size=4`, zero failures and zero skips. The adjustment was limited to that command; normal Node settings resumed for PostgreSQL/build/smoke. |
| Status | Resolved on 2026-12-10. |
