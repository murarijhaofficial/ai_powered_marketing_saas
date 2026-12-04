import { loadMigrationPlan, migrate, MigrationFailure } from "./migrations.ts";
import { databaseError, failure } from "./errors.ts";
import { checkDevelopmentDatabases, initializeDevelopmentShard } from "./development-shard.ts";

try {
  const [action, stream, shardId, extra] = process.argv.slice(2);
  if (action === "verify-development" && stream === undefined) {
    console.log(JSON.stringify(await checkDevelopmentDatabases(process.env)));
  } else if (action === "initialize-development" && stream === undefined) {
    console.log(JSON.stringify(await initializeDevelopmentShard(process.env)));
  } else if (extra || (stream !== "control" && stream !== "tenant")) {
    throw failure("configuration");
  } else if (action === "plan" && shardId === undefined) {
    const plan = await loadMigrationPlan(stream);
    console.log(JSON.stringify({ stream, plan: plan.map(({ version, name, checksum }) => ({ version, name, checksum })) }));
  } else if (action === "status" || action === "apply") {
    console.log(JSON.stringify({ stream, action, migrations: await migrate(stream, action, process.env, shardId) }));
  } else {
    throw failure("configuration");
  }
} catch (error) {
  console.error(error instanceof MigrationFailure ? error.message : databaseError(error).message);
  process.exitCode = 1;
}
