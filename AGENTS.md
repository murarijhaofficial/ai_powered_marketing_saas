# Repository instructions

## Start a session

- Check Git status, the current branch and the commit. Read [PROJECT.md](PROJECT.md), [TASKS.md](TASKS.md), the latest relevant checkpoint in [PROGRESS.md](PROGRESS.md), and active entries in [BLOCKERS.md](BLOCKERS.md) and [DECISIONS.md](DECISIONS.md). Read [architecture](docs/ARCHITECTURE.md), [security](docs/SECURITY.md), and only the additional documentation and code the task needs.
- Work on one task at a time. Preserve existing changes and resume from the last verified checkpoint. Keep the status of unverified work open.
- ChatGPT reviews plans, changes, or evidence against a named GitHub branch and commit. Use that revision's handoff files when GitHub access is available or ask the maintainer for those files and the commit ID. ChatGPT supplies review notes and proposed updates. The person or agent working in the checkout applies and tests the changes.

## Check and hand off changes

- Keep the diff scoped to the active task. Use pnpm, strict TypeScript, Express, Next.js, Drizzle and PostgreSQL. Pin compatible dependencies and include the lockfile when dependencies change.
- Run lint, typecheck, unit and integration tests, and the build. Run task-specific checks such as PostgreSQL integration or migration checks when the change affects them. Record actual outcomes, failures, and any unverified checks in `PROGRESS.md`. Never bypass failing tests or fabricate integration results.
- Give each infrastructure blocker a stable ID in `BLOCKERS.md`. Record the exact sanitized error or observed failure, the cause, the required external action, security constraints, verification steps, and status. Link the ID from the affected task and checkpoint. Close it after verifying the resolution.
- Record durable decisions in `DECISIONS.md`. After each verified checkpoint, update `PROGRESS.md` with the date, task, changed files, check results, blockers, and the exact next action. Update `TASKS.md` when task status changes. Mark a task complete only when its required outcomes are verified.
- Review the staged paths and diff after tests. Commit the tested change and its handoff updates together. Give the next reviewer the task ID, branch, commit ID and next action. Publish through the repository's normal GitHub review process as authorized.
- Keep all local `.env` files, credentials and secrets out of Git, prompts and logs. Commit placeholder-only environment templates when needed. Obtain explicit authorization before deploying, spending money or modifying production.
