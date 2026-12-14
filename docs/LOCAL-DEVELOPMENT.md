# Windows development workflow

Run commands from the repository root in Windows PowerShell. Use the committed script directly where local script execution is permitted.

```powershell
$dev = '.\scripts\dev.ps1'
& $dev Init
& $dev Verify
```

On a machine using PowerShell's default `Restricted` setting, review `scripts/dev.ps1` and `scripts/dev-tools.mjs` first, then load the local PowerShell source as an interactive command. Use the same `$dev` commands below. This leaves execution policy and system PATH untouched. Follow any organization-managed script restrictions.

```powershell
$dev = [scriptblock]::Create((Get-Content -LiteralPath .\scripts\dev.ps1 -Raw))
& $dev Init
```

`Init` recovers Node.js 24.23.0, pnpm 11.7.0 and PostgreSQL 17.12 from the persistent archive cache or the local npm cache, matching pinned registry SHA-512 values before extraction. Offline provisioning uses an existing Windows Node/npm installation and the cached archives. It verifies the three executable versions and the required workspace links. `Verify` performs that preflight on subsequent days. pnpm runs offline with dependency verification in warning mode so stale metadata cannot trigger automatic repair. Investigate a missing link before reinstalling dependencies.

| Location | Contents |
| --- | --- |
| `U:\marketing-saas-tools` | `node`, `pnpm`, `postgresql` and verified archives in `cache` |
| `U:\marketing-saas-test-env` | Disposable `primary`, `standby` and `logs`, plus local-only fixture authentication |
| `U:\marketing-saas-backups` | Verified working tree and index overlays with Git baseline and file hashes |

The first setup needs write access to these directories. If `U:\` is unavailable or unwritable, create a private persistent parent outside the checkout and set `$env:MARKETING_DEV_HOME` to its absolute path, such as `$env:LOCALAPPDATA\MarketingSaas`. Run `Init` again for that parent. Tools, logs, database files and snapshots all stay outside Git. Use the existing parent for subsequent sessions.

## Daily commands

```powershell
& $dev Verify
& $dev Start                  # Primary only, 127.0.0.1:55481
& $dev Status
& $dev Stop                   # Standby first, then primary
& $dev Snapshot
```

Use `Start -Standby` when replica coverage is needed. The pinned bundle seeds the standby from a stopped primary and then streams WAL over `127.0.0.1:55482`. The servers use generated SCRAM credentials kept in the private test directory. Scripts verify the actual server directories, expected recovery roles, loopback listeners and streaming state. `Stop` preserves both clusters. If initialization or seeding is interrupted, retain the partial directory for diagnosis and choose a fresh persistent parent. If a standby can no longer catch up after WAL has aged out, use a fresh disposable environment for the next run.

## Focused verification

Choose only the affected lint paths, workspace package and test files. Use `-TestName` for a Node test-name pattern and `-Standby` for replica coverage. Test file paths are relative to the repository root.

```powershell
& $dev Focused -LintPath scripts/dev-tools.mjs -Package '@marketing/contracts' `
    -TestFile tests/unit/database.test.mjs

& $dev Start -Standby
& $dev Focused -Standby -TestFile tests/postgres/readiness.test.mjs
```

The summary gives exit codes, test counts, skips and log paths. Inspect the useful error section before expanding a log. A focused PostgreSQL run without `-Standby` may report replica coverage as skipped. The script clears inherited database settings and constructs its test endpoints from healthy disposable clusters.

Test commands explicitly use TAP. Its summary fields are ASCII, and the logger decodes native output as UTF-8 for the duration of each command before restoring the caller's console encoding. The workflow rejects incomplete or inconsistent results, nonzero exits, failed or cancelled tests, and runs with no passing test. A named run must include an actual passing test even when Node reports passing file wrappers for files with no matching tests. The existing focused PostgreSQL skip allowance applies only without `-Standby`.

To check the reporter and result gate without starting PostgreSQL, run the regression with the pinned Node executable. Pass the corresponding paths if using a different persistent toolchain parent.

```powershell
& .\tests\workflow\dev-test-output.test.ps1 `
    -Node 'U:\marketing-saas-tools\node\package\bin\node.exe' `
    -LogFolder 'U:\marketing-saas-test-env\logs\dev-01.1'
```

## Full milestone acceptance

```powershell
& $dev Start -Standby
& $dev Full -MigrationBaseline HEAD
& $dev Stop
```

Use the agreed pre-milestone commit for `-MigrationBaseline` when earlier migration history must also be checked. `Full` runs the migration checksum comparison, lint, typecheck, unit tests, HTTP integration tests, sequential PostgreSQL regression with the real standby, production build and production smoke. A failed command or test skip fails acceptance. PostgreSQL regression exercises migrations, tenant isolation and security assertions. Full mode requires a checkout without web production dotenv overrides. Use `Stop` after an acceptance failure as well. Keep the existing CI audit and any milestone-specific or separately authorized hosted and release gates in the acceptance record.

## Checkpoints and recovery

Use the following stopping points for one milestone at a time.

| Stage | Stop when |
| --- | --- |
| A. Bounded implementation | The scoped diff is ready for focused checks. |
| B. Focused verification | Relevant checks pass or the checkpoint names the first unresolved failure and its log. |
| C. Security and correctness review | Findings are fixed and rechecked or recorded as open. |
| D. Full acceptance | Every required check has applicable passing evidence, or the milestone remains open with a documented reason. |
| E. Documentation and local commit | The exact next action and evidence are recorded, and the staged diff contains only tested work. |

Update the current entry in [PROGRESS.md](../PROGRESS.md) with the milestone and subtask, branch and baseline, working tree changes, completed and remaining work, migration versions and hashes, checks and blockers, environment and log locations, snapshot and exact next action. Keep prior checkpoints as dated history. Link related entries in [TASKS.md](../TASKS.md) and [BLOCKERS.md](../BLOCKERS.md).

Before risky work, compare existing recovery evidence against the current changes. `Snapshot` records changes against the baseline commit, with separate index and working overlays, deletions and SHA-256 hashes. It verifies copied files before writing `manifest.json`. Keep the baseline commit available. To recover, review the manifest, verify overlay hashes with `Get-FileHash`, and restore only the intended paths onto the recorded baseline in a separate recovery checkout. Treat missing `manifest.json` as an incomplete snapshot. Keep local secret files and generated artifacts out of recovery overlays.
