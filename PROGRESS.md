# Progress
Planning baseline created. No application code, dependencies, database migrations, live credentials, deployments or tests executed yet. Next task: F01. Record date, task, changed files, commands, actual outcomes, blockers and next step after each session.

## 2026-12-03 · F01 workspace foundation

Implemented a pnpm workspace with a Next.js App Router application, an Express API, and a standalone worker skeleton. The responsive page is the F01 foundation shell. Workspace navigation and switching remain in F04. The worker exposes loopback liveness and leaves durable jobs to F05.

The API separates liveness from PostgreSQL readiness, uses a bounded Drizzle and node-postgres pool, and returns generic readiness failures and correlated API errors. Production database configuration requires verified TLS. Environment validation reports field names without values. The web shell uses a per-request CSP nonce. CI uses a disposable PostgreSQL service and pinned GitHub Action revisions.

### Changed files

- Workspace and tooling `.gitignore`, `.node-version`, `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json`, and `eslint.config.mjs`.
- Applications `apps/web/`, `apps/api/`, and `apps/worker/`, including app-specific environment examples.
- Shared packages `packages/config/`, `packages/contracts/`, `packages/db/`, and `packages/ui/`.
- Verification and hosting `tests/`, `.github/workflows/ci.yml`, `apps/web/vercel.json`, and `render.yaml`.
- Documentation and tracking `README.md`, `TASKS.md`, and `PROGRESS.md`.

### Verified locally

Final checks ran with Node.js 24.23.0 and pnpm 11.7.0.

| Command or check | Actual result |
| --- | --- |
| `pnpm install` and `pnpm install --frozen-lockfile` | Passed. The frozen install also passed in a temporary workspace staged with all eight manifests and no existing `node_modules`. |
| `pnpm audit --audit-level high` | Passed. The registry reported no known vulnerabilities. |
| `pnpm lint` | Passed with zero warnings. |
| `pnpm typecheck` | Passed in all seven application and library workspaces. |
| `pnpm test` | Passed 3 unit tests and 4 HTTP integration tests. |
| `pnpm test:postgres` | Passed 1 readiness integration test against disposable local PostgreSQL 17.12. |
| `pnpm build` | Passed for all workspaces, including the optimized Next.js build. |
| `pnpm test:smoke` | Passed 1 production Next.js smoke test covering the shell, per-request CSP and liveness. |
| Filtered hosting builds | Passed the Vercel web build from `apps/web` and the Render API and worker builds from the workspace root. |
| Chrome checks | Passed at widths of 375px and 1280px for layout, overflow and the keyboard skip link. |

The initial verification exposed Windows filter quoting and an Express declaration type inference error. Both were fixed before rerunning the checks. The deprecated ESLint pin was replaced with ESLint 10 and compatible lint plugins.

### Blockers and next task

The workspace has no Git metadata, so `pnpm-lock.yaml` is present but could not be committed. GitHub Actions and the live Vercel, Render and Neon environments remain unverified. No cloud resources were deployed.

Next task is **F02** for the database router, control and shard migrations, tenant context, RLS and two-shard tests.


## 2026-12-03 · F02 PostgreSQL foundation

- F01 baseline verified with pinned Node.js 24.23.0 and pnpm 11.7.0. Frozen install, 3 unit tests, 4 HTTP tests, and the readiness test on disposable PostgreSQL 17.12 passed. The default Node.js 24.16.0 was replaced on PATH for verification. Git reported that this workspace has no repository metadata.
- F02.1 implemented the lazy Drizzle/node-postgres connection factories, validated endpoint references and tuning, direct migration client, timeouts, health probes, and connection shutdown. F02 verification remains pending. Next checkpoint is the control-plane schema.
- F02.2 added the control-plane directory migration, UUID-backed organizations and workspaces, shard lifecycle and endpoint references, and versioned assignments with guarded transitions. The directory's runtime role has read-only access to routing metadata. Next checkpoint is tenant routing.
- F02.3 implemented a server-only tenant context contract, fresh directory resolution and bounded connection leases. Unknown, paused and unavailable tenants fail closed. Assignment versions and shard identity are checked on the data path as part of the following isolation checkpoint.
- F02.4 added explicit write, consistent-read and eventual-read modes. Tenant transactions lease one connection, reject nested router transactions, and never replay a caller's callback. Replica fallback follows an explicit policy.
- F02.5 added workspace-scoped repositories and PostgreSQL RLS, tenant-aware foreign keys, role-separated grants, transaction-local context, and a shard identity and routing-version fence. PostgreSQL verification remains pending. Next checkpoint is the migration runner.
- F02.6 added independent control and tenant migration plans, direct connections, per-stream advisory locks, ordered checksummed history, status and guarded apply commands. The tenant migrator binds the database to its designated shard UUID. Next checkpoint is connection and failure-path verification.
- F02.7 added lazy replica health monitoring, optional PostgreSQL replay-age checks, jittered retries for directory reads, bounded pool admission and sanitized error categories. Replica fallback stops once a transaction callback starts. A disposable local streaming standby is available for verification.
- F02.8 added unit and PostgreSQL integration scenarios and a CI standby step. Local verification is in progress. The first dependency refresh hit restricted npm access while rechecking the lockfile. No PostgreSQL test outcome is recorded yet for F02.
- F02.9 added the root environment template and six database runbooks covering the single-database setup, RLS, Neon and Render configuration, shard moves, migrations and recovery. Neon pooling, role, replica and restore assumptions were checked against official docs. The first local PostgreSQL run passed all seven F02 test entries and the F01 readiness test. Final verification follows after tightening role and FORCE RLS drift checks and adding a shared-database scenario.


### F02 changed files

- Database implementation in `packages/db/src/`, its package manifest, and the control and tenant SQL streams in `packages/db/migrations/`. Reused the pinned Drizzle and node-postgres dependencies. Added a workspace link to the existing config package in `pnpm-lock.yaml`.
- Environment validation in `packages/config/src/index.ts`, optional directory readiness and lifecycle wiring in `apps/api/src/index.ts`, and the root `.env.example`.
- Verification in `tests/unit/database.test.mjs`, `tests/postgres/database.test.mjs`, `.github/workflows/ci.yml` and the root `package.json`.
- Runbooks in `docs/DATABASE-ARCHITECTURE.md`, `docs/DATABASE-SECURITY.md`, `docs/NEON-SETUP.md`, `docs/SHARDING-STRATEGY.md`, `docs/DATABASE-MIGRATIONS.md`, and `docs/DISASTER-RECOVERY.md`. Updated `README.md`, `TASKS.md` and `PROGRESS.md`.

### F02 final local verification

| Command | Actual outcome |
| --- | --- |
| `pnpm install --lockfile-only --no-frozen-lockfile` and `pnpm install --frozen-lockfile` | Passed using pinned Node.js 24.23.0 and pnpm 11.7.0. The frozen install verified the lockfile supply-chain policies. |
| `pnpm lint` | Passed with zero warnings. |
| `pnpm typecheck` | Passed in all seven application and library workspaces. |
| `pnpm test` | Passed 8 unit tests and 4 HTTP integration tests. |
| `pnpm test:postgres` | Passed all 9 entries with zero skips on disposable PostgreSQL 17.12, two distinct shard databases and a physical streaming standby. Also exercised the control and tenant streams sharing the initial database. |
| `pnpm build` and `pnpm test:smoke` | Workspace build passed. The production Next.js smoke test passed. |
| `pnpm db:migrate plan control` and `pnpm db:migrate plan tenant` | Both offline plans passed. PostgreSQL tests also verified status, apply, lock contention, rollback of a failed migration and shard identity. |

The PostgreSQL tests verified FORCE RLS under the restricted runtime login, denial of cross-tenant SELECT, INSERT, UPDATE and DELETE, tenant-aware foreign keys, scoped workspace access and cleared context on the same reused backend. They also verified write fencing, rollback and transaction pinning, no callback replay after a failure, isolation across two shard databases, and primary reads during paused replica replay. Unit tests verified validation and sensitive error redaction.

Dependency recovery required approved access to the public npm registry for pnpm's lockfile policy validation. The first database compile found a Drizzle session type that was too specific to a pool. The adapter now exposes the typed database query interface for the pinned pool client. All applicable final checks passed.

### F02 release checks and next task

F02 is complete locally. Hosted CI, live Neon pooler and compute behavior, Render and Vercel deployment, and a hosted backup restoration drill remain unverified. All migration execution was against disposable loopback PostgreSQL. No cloud resources were provisioned or deployed. The lockfile is updated in the workspace. Git still reports no repository metadata, so no commit could be created.

Next task is **F03**. Read its backlog entry and wire authenticated membership and workspace authorization into the server-side tenant context contract before exposing tenant operations.


## 2026-12-03 · F02 local database environment handoff

Created the ignored local file `apps/api/.env` where the API start and development scripts load it. Used the existing F02 variable names and the requested five-connection pool, 5-second connection timeout, 10-second statement timeout, and primary fallback. Left URL fields and shard routing commented pending local database setup. The migration process takes direct URLs separately.

Validated the file with Node's environment parser and the application's configuration readers. `pnpm lint`, `pnpm typecheck`, `pnpm test` (8 unit and 4 HTTP), `pnpm test:postgres` (9 entries, zero skips on disposable PostgreSQL with a local standby), and `pnpm build` passed. The user will create the database and supply the URLs. F03 remains the next implementation task.
