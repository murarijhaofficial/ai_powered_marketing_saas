# Decisions

Record durable decisions with an ID, date, status, rationale and relevant task or reference. If a decision changes, link the new entry from the one it supersedes.

## D-001 · GitHub is the shared development record

- **Date** 2026-12-04
- **Status** Accepted

Codex and ChatGPT hand off work against a GitHub branch and commit. The six root handoff files distinguish product scope, task state, verification evidence, blockers and durable decisions. Keeping them with the code gives each reviewer a consistent view of the evidence. Use the [repository workflow](AGENTS.md) to prepare and verify a handoff.

## D-002 · Separate application and migration database access

- **Date** 2026-12-04
- **Status** Accepted
- **Task** F02

Application processes use pooled restricted runtime logins. The migration process loads direct migrator credentials from a separate ignored file and verifies the confirmed development endpoint before apply. The control database stores shard endpoint references. This keeps credentials out of the routing directory and confines schema creation to the migrators. See the [migration runbook](docs/DATABASE-MIGRATIONS.md) and [B-001](BLOCKERS.md#b-001--neon-development-migrators-lack-create).
