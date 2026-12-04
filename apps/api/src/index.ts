import { createServer } from "node:http";
import { readApiEnv, readDatabaseTuning } from "@marketing/config";
import { createDatabase, createTenantRouter } from "@marketing/db";
import { createApp } from "./app.ts";

function start() {
  const env = readApiEnv(process.env);
  const database = process.env.DB_SHARD_ENDPOINT_REFS !== undefined
    ? createTenantRouter(process.env)
    : env.DATABASE_URL && createDatabase(env.DATABASE_URL, readDatabaseTuning(process.env));
  let draining = false;
  const server = createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000 },
    createApp(async () => !draining && (await database?.check() ?? false) && !draining),
  );
  const host = env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1";

  server.once("error", () => {
    console.error(JSON.stringify({ service: "api", event: "server_error" }));
    process.exitCode = 1;
    shutdown();
  });
  server.listen(env.PORT, host, () => {
    console.info(JSON.stringify({ service: "api", event: "listening", port: env.PORT }));
  });

  function shutdown() {
    if (draining) return;
    draining = true;

    const deadline = setTimeout(() => {
      console.error(JSON.stringify({ service: "api", event: "shutdown_timeout" }));
      process.exit(1);
    }, 10_000);
    deadline.unref();

    server.close(() => {
      void database?.close().catch(() => {
        console.error(JSON.stringify({ service: "api", event: "database_close_error" }));
        process.exitCode = 1;
      });
    });
  }

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

try {
  start();
} catch (error) {
  const message = error instanceof Error && error.message.startsWith("Invalid environment variables: ")
    ? error.message
    : "Startup failed.";
  console.error(JSON.stringify({ service: "api", event: "startup_error", message }));
  process.exitCode = 1;
}
