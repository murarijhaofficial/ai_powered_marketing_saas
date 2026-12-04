import { readWorkerEnv } from "@marketing/config";
import { createWorkerServer } from "./server.ts";

function start() {
  const env = readWorkerEnv(process.env);
  const server = createWorkerServer();

  server.once("error", () => {
    console.error(JSON.stringify({ service: "worker", event: "server_error" }));
    process.exitCode = 1;
  });
  server.listen(env.WORKER_HEALTH_PORT, "127.0.0.1", () => {
    console.info(JSON.stringify({ service: "worker", event: "listening", port: env.WORKER_HEALTH_PORT }));
  });

  function shutdown() {
    const deadline = setTimeout(() => server.closeAllConnections(), 5_000);
    deadline.unref();
    server.close(() => clearTimeout(deadline));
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
