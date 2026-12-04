# Infrastructure blockers

Keep one entry per blocker. Use a stable ID and a status of Open or Resolved. Record the sanitized error exactly as observed. If a preflight stopped before an operation ran, record the observed preflight result. Keep resolved entries with their verification evidence.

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
