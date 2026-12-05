import { readWorkerEnv, readWorkerQueueEnv } from "@marketing/config";
import { createJobWorkerStore } from "@marketing/db";
import { createWorkerRunner } from "./runner.ts";
import { createWorkerServer } from "./server.ts";

function log(event: string, data: Record<string, unknown> = {}) {
  console.info(JSON.stringify({ service: "worker", event, ...data }));
}

function start() {
  const env = readWorkerEnv(process.env);
  const options = readWorkerQueueEnv(process.env);
  const configured = process.env.WORKER_DIRECTORY_URL !== undefined || process.env.DB_SHARD_ENDPOINT_REFS !== undefined;
  if (!configured && env.NODE_ENV === "production") throw new Error("Invalid environment variables: WORKER_DIRECTORY_URL, DB_SHARD_ENDPOINT_REFS");
  const runner = configured ? createWorkerRunner(createJobWorkerStore(process.env), options, log) : undefined;
  const server = createWorkerServer(() => runner?.ready() ?? false);
  let stopping = false;

  server.once("error", () => {
    process.exitCode = 1;
    log("server_error");
    shutdown();
  });
  server.listen(env.WORKER_HEALTH_PORT, env.WORKER_HEALTH_HOST, () => {
    log("listening", { port: env.WORKER_HEALTH_PORT });
  });

  function shutdown() {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      log("shutdown_deadline");
      process.exit(1);
    }, options.WORKER_SHUTDOWN_MS + 1_000);
    deadline.unref();
    const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
    server.closeAllConnections();
    void Promise.all([runner?.stop(), closed]).then(() => {
      clearTimeout(deadline);
      log("stopped");
    }).catch(() => {
      process.exitCode = 1;
      log("shutdown_error");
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
  console.error(JSON.stringify({ service: "worker", event: "startup_error", message }));
  process.exitCode = 1;
}
