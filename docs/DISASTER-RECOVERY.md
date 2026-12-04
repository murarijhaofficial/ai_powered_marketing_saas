# Disaster recovery

Agree recovery point and time objectives before launch. Inventory the control database, every tenant shard, routing versions, endpoint references and external state. Document the team members authorized to fence writes, rotate secrets and direct a recovery.

Record the actual Neon restore history for every project and rehearse recovery into an isolated branch at an approved time or LSN. Choose retention to meet the recovery objective. Keep encrypted logical backups when needed for longer or provider-independent retention. Run exports using a direct connection and an authorized backup role that can read all required data, then verify coverage and test restoration. [Neon branch management](https://neon.com/docs/manage/branches) and [Neon backups](https://neon.com/docs/postgres/backup-restore/backups).

1. Pause writes and jobs. Record the incident window, schema versions, organization assignments and last known consistent point.
2. Restore to isolated databases or branches. For independent projects, coordinate recovery points and reconcile tenant moves and routing version differences.
3. Verify migration history, shard identities, row counts, constraints, role separation, RLS and representative read and write paths. Reconcile ambiguously committed external operations.
4. After approval, update endpoint secrets, restart services to replace cached pools, verify directory and shard health, then resume traffic and jobs gradually.
5. Record measured data loss and elapsed time. Preserve the old environment according to the incident plan.

Replica computes serve eligible reads. Recovery of a writer requires an authorized incident action. F02 has no automatic promotion. Hosted backups and recovery times remain to be verified in a live drill.
