# Repository instructions

## Start a session

- Check Git status, the current branch and the commit. Resume from the latest verified checkpoint in [PROGRESS.md](PROGRESS.md). Read the relevant entries in [PROJECT.md](PROJECT.md), [TASKS.md](TASKS.md), [BLOCKERS.md](BLOCKERS.md) and [DECISIONS.md](DECISIONS.md), plus the applicable [architecture](docs/ARCHITECTURE.md) and [security](docs/SECURITY.md) sections when first needed or changed.
- Work on one task at a time. Preserve existing changes and resume from the last verified checkpoint. Keep the status of unverified work open.
- ChatGPT reviews plans, changes, or evidence against a named GitHub branch and commit. Use that revision's handoff files when GitHub access is available or ask the maintainer for those files and the commit ID. ChatGPT supplies review notes and proposed updates. The person or agent working in the checkout applies and tests the changes.

## Check and hand off changes

- Keep the diff scoped to the active task. Use pnpm, strict TypeScript, Express, Next.js, Drizzle and PostgreSQL. Pin compatible dependencies and include the lockfile when dependencies change.
- At milestone acceptance run full lint, typecheck, unit and integration tests, build, smoke, and all required security and database checks. During implementation and for workflow-only changes, run checks relevant to the change. Record actual outcomes, failures, and unverified checks in `PROGRESS.md`. Never bypass failing tests or fabricate integration results.
- Give each infrastructure blocker a stable ID in `BLOCKERS.md`. Record the exact sanitized error or observed failure, the cause, the required external action, security constraints, verification steps, and status. Link the ID from the affected task and checkpoint. Close it after verifying the resolution.
- Record durable decisions in `DECISIONS.md`. After each verified checkpoint, update `PROGRESS.md` with the date, task, changed files, check results, blockers, and the exact next action. Update `TASKS.md` when task status changes. Mark a task complete only when its required outcomes are verified.
- Review the staged paths and diff after tests. Commit the tested change and its handoff updates together. Give the next reviewer the task ID, branch, commit ID and next action. Publish through the repository's normal GitHub review process as authorized.
- Keep all local `.env` files, credentials and secrets out of Git, prompts and logs. Commit placeholder-only environment templates when needed. Obtain explicit authorization before deploying, spending money or modifying production.

## Resource-Efficient AI Development Rules

- **Context management.** Read task-relevant files and security boundaries from the latest verified checkpoint. Use targeted Git diffs and source searches. Read relevant source directly for correctness and security. Avoid broad scans, rereading unchanged architecture, loading generated files, dependency trees or full logs, and lengthy progress updates.
- **Implementation efficiency.** Work on one bounded subtask with small, reviewable changes. Reuse shared modules and services. Avoid unrelated refactors, future milestone work, unnecessary parallel agents and duplicate reviews. Use deterministic scripts for repeatable work. Reserve deeper reasoning for security, concurrency, database consistency, authentication, authorization and encryption.
- **Testing efficiency.** Use focused verification during implementation and full verification at milestone acceptance or when affected security boundaries require it. Run intensive PostgreSQL suites sequentially. Keep verbose logs in persistent local storage and read counts and relevant failure sections first. Reuse evidence only when the tested source, dependencies, configuration and environment still apply. Run every required security, isolation, migration and physical standby acceptance check.
- **Recovery efficiency.** Reuse permanent pinned tools and existing dependencies. Reinstall only to resolve a demonstrated dependency problem. Preserve successful evidence, record significant checkpoints and resume at the exact unfinished action. A session restart alone does not invalidate verification.
- **Security requirements.** Preserve authentication, authorization, tenant isolation, RLS, FORCE RLS, encryption, migration integrity and least privilege. Keep assertions intact and report failures and skips. Keep credentials out of prompts, logs and Git. Obtain explicit authorization before connecting to hosted infrastructure.

Use the [Windows development workflow](docs/LOCAL-DEVELOPMENT.md) for pinned tools, focused verification, full acceptance and recovery.
