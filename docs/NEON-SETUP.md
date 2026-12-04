# Neon setup

The F02 Neon development setup uses the `marketing-saas` project's `development` branch in AWS `us-east-2`, with the control plane in `marketing_control` and the first tenant shard in `marketing_shard_01`. Both databases use the branch's primary compute. Keep environments and credentials separate.

## Create roles

The restricted logins are `control_migrator`, `control_runtime`, `shard_migrator`, `shard_runtime`, and `shard_reader`. The database owner manages the database-level grants. SQL-created Neon logins can be restricted without assigning them the default administrative membership given to console-created roles. [Neon role management](https://neon.com/docs/manage/roles)

```sql
GRANT CREATE ON DATABASE marketing_control TO control_migrator;
GRANT CREATE ON DATABASE marketing_shard_01 TO shard_migrator;
GRANT CONNECT ON DATABASE marketing_control TO control_migrator, control_runtime;
GRANT CONNECT ON DATABASE marketing_shard_01 TO shard_migrator, shard_runtime, shard_reader;
```

Keep `PUBLIC` and opposite-plane roles from getting `CONNECT` on either database. The runtime logins and reader must lack database `CREATE`, `TEMP`, and `CREATE` on the public schema. Confirm that `rolsuper` and `rolbypassrls` are false and that the logins have no administrative or owner-role memberships.

## Set environment variables

- Render API uses a pooled directory runtime URL in `DATABASE_URL`, a pooled tenant runtime URL in `DB_SHARD_1_PRIMARY_URL`, and the explicit allowlist `DB_SHARD_ENDPOINT_REFS=DB_SHARD_1_PRIMARY_URL`. Enable F02 readiness through the allowlist. Set `NODE_ENV=production`. Use DNS hosts with `sslmode=verify-full` or `sslmode=require`. The driver verifies TLS with either option. [Render secrets](https://render.com/docs/configure-environment-variables)
- The worker currently serves liveness. Supply its own runtime configuration and pool budget when it starts tenant jobs. Keep database URLs out of the Vercel environment.
- Put the direct `DB_CONTROL_DIRECT_URL` and `DB_TENANT_DIRECT_URL` in the migration process's secret store or the ignored local `.env.migrations` file. Verify the direct hostname against the development branch in the Neon Console and set `DB_NEON_DEVELOPMENT_HOST` there. [Neon pooling](https://neon.com/docs/connect/connection-pooling)
- If a replica is configured later, set the pooled `shard_reader` URL in `DB_SHARD_1_REPLICA_URL`, allowlist that key, and put the key in the directory's `replica_ref`. [Neon read replicas](https://neon.com/docs/introduction/read-replicas)

Use the development initializer to apply both migration streams and activate the first shard. To provision an organization, create its global organization and workspace rows. Insert a local organization route at version 1. Set both context variables locally to insert its workspace rows under FORCE RLS. Enable the local route and publish the control assignment at version 1 after preparing the workspace. [Migration commands](DATABASE-MIGRATIONS.md) and [shard operations](SHARDING-STRATEGY.md).
